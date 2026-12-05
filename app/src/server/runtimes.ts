import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ACP_CLIENT_INFO, AcpConnection } from './adapters/acp-client.ts';
import { agentEnv, soleProgram } from './adapters/env.ts';
import { killTree } from './adapters/util.ts';
import { parseCommand } from './command-line.ts';
import type { Agent, RuntimeUpdate, RuntimeVersion } from './types.ts';

/**
 * Which version of its CLI an agent runs on, and whether a newer one is out.
 * Each runtime is asked in its own way: `--version` for the installed one, and the place its own
 * updater looks (npm, Cursor's install script, `hermes update --check`) for the newest. Updating runs
 * the runtime's own `update` command; Kansei never downloads or replaces a CLI itself.
 */

interface Latest { latest: string | null; available: boolean; detail?: string }
interface Runtime {
  name: string;
  program: string;
  update: string[];
  /** The installed version, from what `--version` prints. */
  parse(output: string): string | null;
  /** The newest version, or null when there is no feed Kansei can read. */
  latest?(installed: string | null): Promise<Latest>;
}

const VERSION_TIMEOUT = 15_000;
const CHECK_TIMEOUT = 60_000;
const UPDATE_TIMEOUT = 5 * 60_000;
/** How long a newest-version lookup is reused, so opening settings does not hit the network each time. */
const LATEST_TTL = 30 * 60_000;

const semverIn = (text: string) => text.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/)?.[1] ?? null;

/** Compares the leading dotted numbers ("2.1.332", "2026.11.22-e9042b2"). Positive when `a` is newer. */
export function compareRuntimeVersions(a: string, b: string): number {
  const numbers = (value: string) => (value.replace(/^v/i, '').match(/^[\d.]+/)?.[0] ?? '').split('.').filter(Boolean).map(Number);
  const left = numbers(a);
  const right = numbers(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** True when `latest` is a newer build than `installed`. Same numbers with another suffix (a Cursor build hash) count as newer. */
export function isNewer(latest: string, installed: string): boolean {
  const order = compareRuntimeVersions(latest, installed);
  return order > 0 || (order === 0 && latest.replace(/^v/i, '') !== installed.replace(/^v/i, '') && !/^\d+\.\d+\.\d+$/.test(latest));
}

const compared = (latest: string | null, installed: string | null): Latest =>
  ({ latest, available: Boolean(latest && installed && isNewer(latest, installed)) });

async function npmTag(pkg: string, tag: string): Promise<string | null> {
  const response = await fetch(`https://registry.npmjs.org/-/package/${pkg}/dist-tags`, { signal: AbortSignal.timeout(CHECK_TIMEOUT) });
  if (!response.ok) throw new Error(`npm answered ${response.status}.`);
  const tags = await response.json() as Record<string, unknown>;
  return typeof tags[tag] === 'string' ? tags[tag] : null;
}

/** Runs a short command and returns what it printed, stdout then stderr. Stops it at the timeout. */
async function output(cmd: string[], timeout: number): Promise<{ code: number; text: string }> {
  const proc = Bun.spawn(cmd, { cwd: homedir(), env: agentEnv(cmd[0]!, { NO_COLOR: '1', CI: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void killTree(proc.pid, 'KILL'); }, timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text(), proc.exited,
    ]);
    if (timedOut) throw new Error(`"${cmd.join(' ')}" did not finish within ${Math.round(timeout / 1000)} seconds.`);
    // Progress bars and colours are not useful in a settings sheet.
    const text = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n').trim();
    return { code, text };
  } finally {
    clearTimeout(timer);
  }
}

const RUNTIMES: Runtime[] = [
  {
    name: 'Claude Code', program: 'claude', update: ['claude', 'update'], parse: semverIn,
    // Claude Code follows the "latest" or "stable" channel set in its settings, published as npm tags.
    async latest(installed) {
      const folder = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
      const settings = await Bun.file(join(folder, 'settings.json')).json().catch(() => ({})) as { autoUpdatesChannel?: unknown };
      const channel = settings.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
      return { ...compared(await npmTag('@anthropic-ai/claude-code', channel), installed), ...(channel === 'stable' ? { detail: 'Stable channel' } : {}) };
    },
  },
  {
    name: 'Codex', program: 'codex', update: ['codex', 'update'], parse: semverIn,
    latest: async (installed) => compared(await npmTag('@openai/codex', 'latest'), installed),
  },
  {
    name: 'Cursor', program: 'cursor-agent', update: ['cursor-agent', 'update'],
    parse: (text) => text.match(/\b(\d{4}\.\d{1,2}\.\d{1,2}-[0-9a-f]+)\b/)?.[1] ?? semverIn(text),
    // Cursor's install script names the build it downloads.
    async latest(installed) {
      const response = await fetch('https://cursor.com/install', { signal: AbortSignal.timeout(CHECK_TIMEOUT) });
      if (!response.ok) throw new Error(`cursor.com answered ${response.status}.`);
      const build = (await response.text()).match(/downloads\.cursor\.com\/[\w-]+\/(\d{4}\.\d{1,2}\.\d{1,2}-[0-9a-f]+)\//)?.[1] ?? null;
      return compared(build, installed);
    },
  },
  {
    // Antigravity updates itself and publishes no feed Kansei can read, so only its own updater can tell.
    name: 'Antigravity', program: 'agy', update: ['agy', 'update'], parse: semverIn,
  },
  {
    name: 'Hermes', program: 'hermes', update: ['hermes', 'update', '--yes'], parse: semverIn,
    // Hermes is a git checkout; its own check fetches the release channel and says what it would do.
    async latest(installed) {
      const { text } = await output(['hermes', 'update', '--check'], CHECK_TIMEOUT);
      const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
      const release = lines.find((line) => /release available:/i.test(line));
      if (release) return { latest: semverIn(release.split(/available:/i)[1] ?? ''), available: true };
      const behind = lines.find((line) => /update available/i.test(line));
      if (behind) return { latest: null, available: true, detail: behind.replace(/^\W+/, '') };
      if (lines.some((line) => /up to date|no newer release|newer than the selected|holding at this build/i.test(line))) return { latest: installed, available: false };
      const failed = lines.find((line) => line.startsWith('✗'));
      throw new Error(failed ? failed.replace(/^✗\s*/, '') : 'Hermes did not say whether an update is available.');
    },
  },
];

/** The program an agent starts, without its folder. */
function programOf(agent: Pick<Agent, 'kind' | 'config'>): string | null {
  if (agent.kind === 'claude-code') return 'claude';
  if (agent.kind === 'codex') return 'codex';
  if (agent.kind !== 'acp' && agent.kind !== 'command') return null;
  return basename(parseCommand(agent.config.command ?? '').program ?? '') || null;
}

/** An ACP agent Kansei has no recipe for still names its version when it starts. */
async function acpVersion(command: string): Promise<{ name: string; version: string | null }> {
  const connection = new AcpConnection(command, homedir(), agentEnv(soleProgram(command)));
  let timer: Timer | undefined;
  try {
    const init = await Promise.race([
      connection.request<{ agentInfo?: { name?: string; title?: string; version?: string } }>('initialize', {
        protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: ACP_CLIENT_INFO,
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The agent did not answer.')), VERSION_TIMEOUT); }),
    ]);
    return { name: init.agentInfo?.title ?? init.agentInfo?.name ?? '', version: init.agentInfo?.version ?? null };
  } finally {
    clearTimeout(timer);
    connection.close();
  }
}

export class Runtimes {
  readonly #latest = new Map<string, { at: number; value: Promise<Latest> }>();
  readonly #updating = new Map<string, Promise<Omit<RuntimeUpdate, 'runtime'>>>();

  /** The runtime an agent runs on, or null for kinds that have none (API, external app, an unknown command). */
  async version(agent: Pick<Agent, 'kind' | 'config'>, refresh = false): Promise<RuntimeVersion | null> {
    const program = programOf(agent);
    if (!program) return null;
    const runtime = RUNTIMES.find((entry) => entry.program === program);
    const checkedAt = new Date().toISOString();
    if (!runtime) {
      if (agent.kind !== 'acp') return null;
      const found = await acpVersion((agent.config.command ?? '').trim()).catch(() => null);
      return { name: found?.name || program, program, installed: found?.version ?? null, latest: null, available: false, updateCommand: null, checkedAt };
    }
    const base = { name: runtime.name, program, updateCommand: runtime.update.join(' '), checkedAt };
    if (!Bun.which(program)) return { ...base, installed: null, latest: null, available: false, detail: `${program} is not installed or not on your PATH.` };
    const installed = await output([program, '--version'], VERSION_TIMEOUT).then(({ text }) => runtime.parse(text)).catch(() => null);
    if (!runtime.latest) return { ...base, installed, latest: null, available: false, detail: `${runtime.name} updates itself; Kansei cannot see its newest version.` };
    const cached = this.#latest.get(program);
    let lookup = cached && !refresh && Date.now() - cached.at < LATEST_TTL ? cached.value : null;
    if (!lookup) {
      lookup = runtime.latest(installed);
      this.#latest.set(program, { at: Date.now(), value: lookup });
      // A failed lookup is not kept, so the next look tries again.
      lookup.catch(() => this.#latest.delete(program));
    }
    try {
      const found = await lookup;
      // The cached answer was compared against the version installed then.
      return { ...base, installed, ...found, available: found.latest && installed ? isNewer(found.latest, installed) : found.available && found.latest === null };
    } catch (error) {
      return { ...base, installed, latest: null, available: false, detail: `Could not check for updates: ${error instanceof Error ? error.message : 'unknown error'}` };
    }
  }

  /** Runs the runtime's own updater, then reads the version again. One update per program at a time. */
  async update(agent: Pick<Agent, 'kind' | 'config'>): Promise<RuntimeUpdate> {
    const program = programOf(agent);
    const runtime = RUNTIMES.find((entry) => entry.program === program);
    if (!program || !runtime) throw new Error('Kansei does not know how to update this agent.');
    if (!Bun.which(program)) throw new Error(`${program} is not installed or not on your PATH.`);
    let running = this.#updating.get(program);
    if (!running) {
      running = output(runtime.update, UPDATE_TIMEOUT)
        .then(({ code, text }) => ({ ok: code === 0, output: text.split('\n').filter((line) => line.trim()).slice(-12).join('\n') }))
        .catch((error: unknown) => ({ ok: false, output: error instanceof Error ? error.message : 'The update failed.' }))
        .finally(() => { this.#updating.delete(program); this.#latest.delete(program); });
      this.#updating.set(program, running);
    }
    const result = await running;
    return { ...result, runtime: await this.version(agent) };
  }
}
