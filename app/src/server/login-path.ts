import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';

const MARK = '__KANSEI_PATH__';

/** Joins two PATHs, keeping the order and dropping repeats and empty entries. */
export function mergePaths(...paths: (string | null | undefined)[]): string {
  const entries = paths.flatMap((path) => (path ?? '').split(delimiter)).filter(Boolean);
  return [...new Set(entries)].join(delimiter);
}

/** Picks the PATH out of what the shell printed, which may have a greeting or warnings around it. */
export function pathIn(output: string): string | null {
  const [, path] = output.split(MARK);
  return path?.trim() || null;
}

/** The PATH the owner's shell sets up when they open a terminal, or null when the shell did not say. */
export async function loginShellPath(env: Record<string, string | undefined> = process.env): Promise<string | null> {
  let shell = env.SHELL;
  try { shell = userInfo().shell || shell; } catch { /* no entry for this user: use $SHELL */ }
  if (!shell) return null;
  try {
    // Interactive as well as login, because many people set their PATH in the file only interactive shells read.
    const proc = Bun.spawn([shell, '-ilc', `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env, timeout: 5000 });
    const [output] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return pathIn(output);
  } catch {
    return null;
  }
}

/** Folders that agents' programs are often installed in, used when the shell cannot be asked. */
const usualFolders = () => [join(homedir(), '.local', 'bin'), join(homedir(), '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter((folder) => existsSync(folder));

const ADOPTED = 'KANSEI_PATH_ADOPTED';

/**
 * Gives Kansei the PATH of the owner's shell. A program started in the background (by launchd, say) gets only the
 * system's folders, so `claude`, `codex`, `agy`, `hermes` and `git` installed anywhere else would not be found.
 *
 * Bun reads its environment once, when it starts: a PATH changed later is not the one it looks programs up in. So
 * Kansei starts itself again in place (the same process, as launchd expects) with the PATH it should have had.
 */
export async function adoptLoginPath(): Promise<void> {
  if (process.platform === 'win32' || process.env[ADOPTED]) return;
  const path = mergePaths(await loginShellPath(), process.env.PATH, ...usualFolders());
  if (path === process.env.PATH) return;
  // Packed into one program, Kansei is its own interpreter and the second argument is a made-up path inside it.
  const packed = Bun.main.startsWith('/$bunfs/');
  const args = [process.execPath, ...process.argv.slice(packed ? 2 : 1)];
  const execve = (process as { execve?: (file: string, args: string[], env: Record<string, string | undefined>) => never }).execve;
  execve?.call(process, process.execPath, args, { ...process.env, PATH: path, [ADOPTED]: '1' });
}
