import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Commit } from './types.ts';

const HASH = /^[0-9a-f]{7,40}$/;
const MAX_PATCH = 400_000;

/**
 * Version history for one workspace folder, kept with git.
 * The owner never has to run git: every agent turn and manual edit becomes a commit,
 * and restoring an old version adds a new commit rather than rewriting history.
 */
export class Versions {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(readonly root: string) {}

  async #git(args: string[], allowFail = false): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn(['git', ...args], {
      cwd: this.root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      // Ignore the owner's git config so signing, hooks and templates never interfere.
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Kansei', GIT_AUTHOR_EMAIL: 'kansei@localhost',
        GIT_COMMITTER_NAME: 'Kansei', GIT_COMMITTER_EMAIL: 'kansei@localhost',
      },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0 && !allowFail) throw new Error(`git ${args[0]} failed: ${err.trim() || out.trim()}`);
    return { code, out, err };
  }

  /** Runs one git task at a time so commits never interleave. */
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  init(): Promise<void> {
    return this.#serial(async () => {
      if (!existsSync(join(this.root, '.git'))) await this.#git(['init', '-q', '-b', 'main']);
    });
  }

  /** Commits everything that changed. Returns the new commit, or null when nothing changed. */
  commit(author: string, message: string): Promise<Commit | null> {
    return this.#serial(async () => {
      await this.#git(['add', '-A']);
      const staged = await this.#git(['diff', '--cached', '--quiet'], true);
      if (staged.code === 0) return null;
      const name = author.replace(/[<>\n\r]/g, '').trim() || 'Kansei';
      const email = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent'}@kansei.local`;
      const subject = message.replace(/\s+/g, ' ').trim().slice(0, 100) || 'Update workspace';
      await this.#git(['commit', '-q', '--no-verify', '-m', subject, `--author=${name} <${email}>`]);
      return (await this.#log(1))[0] ?? null;
    });
  }

  async #log(limit: number): Promise<Commit[]> {
    const result = await this.#git(['log', `-n${limit}`, '--name-status', '--pretty=format:%x1e%H%x1f%an%x1f%aI%x1f%s'], true);
    if (result.code !== 0) return []; // no commits yet
    return result.out.split('\x1e').filter((record) => record.trim()).map((record) => {
      const [head = '', ...rest] = record.split('\n');
      const [hash = '', author = '', date = '', subject = ''] = head.split('\x1f');
      const files = rest.filter((line) => line.trim()).map((line) => {
        const parts = line.split('\t');
        return { status: (parts[0] ?? '?').charAt(0), path: parts[parts.length - 1] ?? '' };
      });
      return { hash, author, date, subject, files };
    });
  }

  log(limit = 100): Promise<Commit[]> {
    return this.#serial(() => this.#log(Math.max(1, Math.min(limit, 500))));
  }

  async head(): Promise<string | null> {
    return (await this.log(1))[0]?.hash ?? null;
  }

  /** The diff a commit introduced, as unified patch text. */
  diff(hash: string): Promise<string> {
    return this.#serial(async () => {
      if (!HASH.test(hash)) throw new Error('Unknown version.');
      const result = await this.#git(['show', '--format=', '--patch', '--stat', '--no-color', hash], true);
      if (result.code !== 0) throw new Error('Unknown version.');
      return result.out.length > MAX_PATCH ? `${result.out.slice(0, MAX_PATCH)}\n… diff truncated` : result.out;
    });
  }

  /** Brings every versioned file back to how it was at `hash`, as a new commit. */
  restore(hash: string): Promise<Commit | null> {
    return this.#serial(async () => {
      if (!HASH.test(hash)) throw new Error('Unknown version.');
      const verified = await this.#git(['rev-parse', '--verify', '--quiet', `${hash}^{commit}`], true);
      if (verified.code !== 0) throw new Error('Unknown version.');
      const full = verified.out.trim();
      const subject = (await this.#git(['log', '-n1', '--pretty=format:%s', full])).out.trim();
      // Save anything uncommitted first so a restore never loses work.
      await this.#git(['add', '-A']);
      if ((await this.#git(['diff', '--cached', '--quiet'], true)).code !== 0) {
        await this.#git(['commit', '-q', '--no-verify', '-m', 'Save changes before restore', '--author=You <you@kansei.local>']);
      }
      await this.#git(['restore', `--source=${full}`, '--staged', '--worktree', '--', '.']);
      if ((await this.#git(['diff', '--cached', '--quiet'], true)).code === 0) return null;
      await this.#git(['commit', '-q', '--no-verify', '-m', `Restore version ${full.slice(0, 7)}: ${subject}`.slice(0, 100), '--author=You <you@kansei.local>']);
      return (await this.#log(1))[0] ?? null;
    });
  }
}
