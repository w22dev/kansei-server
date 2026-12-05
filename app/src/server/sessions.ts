import { closeSync, existsSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from './types.ts';

/**
 * What Kansei knows about the session files the CLI runtimes keep on this machine. A runtime writes a transcript of
 * each session (everything its model read and wrote) under its own folder. Kansei only ever touches the file of a
 * session it started itself, found by that session's exact id.
 */

/** Where each runtime keeps its files. They honour the same variables the runtimes do. */
export interface RuntimeHomes { claude: string; codex: string }
export const runtimeHomes = (): RuntimeHomes => ({
  claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  codex: process.env.CODEX_HOME || join(homedir(), '.codex'),
});

/** A session id as Claude Code and Codex write them: a UUID. Anything else is never used in a path. */
const isSessionId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

const list = (folder: string): string[] => { try { return readdirSync(folder); } catch { return []; } };

/** Codex files a session as `sessions/<year>/<month>/<day>/rollout-<time>-<thread id>.jsonl`. */
function codexRollout(home: string, threadId: string): string | null {
  const root = join(home, 'sessions');
  // Newest first: the session being looked for is usually a recent one.
  const newestFirst = (names: string[]) => names.filter((name) => /^\d+$/.test(name)).sort().reverse();
  for (const year of newestFirst(list(root))) {
    for (const month of newestFirst(list(join(root, year)))) {
      for (const day of newestFirst(list(join(root, year, month)))) {
        const file = list(join(root, year, month, day)).find((name) => name.startsWith('rollout-') && name.endsWith(`-${threadId}.jsonl`));
        if (file) return join(root, year, month, day, file);
      }
    }
  }
  return null;
}

/** The files of one session: Claude Code keeps `projects/<folder>/<session id>.jsonl`, and beside it a folder of the same name. */
function transcriptFiles(kind: AgentKind, sessionId: string, homes: RuntimeHomes): string[] {
  if (!isSessionId(sessionId)) return [];
  if (kind === 'claude-code') {
    const projects = join(homes.claude, 'projects');
    return list(projects).flatMap((project) => [join(projects, project, `${sessionId}.jsonl`), join(projects, project, sessionId)]).filter((path) => existsSync(path));
  }
  if (kind === 'codex') {
    const rollout = codexRollout(homes.codex, sessionId);
    return rollout ? [rollout] : [];
  }
  return [];
}

/**
 * Deletes the transcript a runtime kept of a session Kansei has dropped (the chat was cleared, a new session was
 * started, or the agent was removed), so what the session read does not stay on disk with nothing using it.
 * Returns how many files went. Other runtimes (ACP agents, external apps) keep their sessions where Kansei cannot see.
 */
export function forgetTranscript(kind: AgentKind, sessionId: string | null, homes: RuntimeHomes = runtimeHomes()): number {
  if (!sessionId) return 0;
  let removed = 0;
  for (const path of transcriptFiles(kind, sessionId, homes)) {
    try { rmSync(path, { recursive: true, force: true }); removed += 1; } catch { /* in use, or not ours to delete */ }
  }
  return removed;
}

/** The end of a file as text: enough to hold a session's last few records without reading a long transcript whole. */
function tail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const file = openSync(path, 'r');
  try { readSync(file, buffer, 0, length, size - length); } finally { closeSync(file); }
  return buffer.toString('utf8');
}

/**
 * How full a Codex session's context is. `codex exec` reports only a running total for the whole session, which
 * says nothing about how much the next request carries. The session's own file records it after every request: the
 * tokens that request used, and the model's context window.
 */
export function codexContext(threadId: string, homes: RuntimeHomes = runtimeHomes()): { used: number; window: number | null } | null {
  if (!isSessionId(threadId)) return null;
  try {
    const rollout = codexRollout(homes.codex, threadId);
    if (!rollout) return null;
    const lines = tail(rollout, 512 * 1024).split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      if (!line.includes('"token_count"')) continue;
      let record: { payload?: { type?: string; info?: { last_token_usage?: { total_tokens?: number }; model_context_window?: number } | null } };
      try { record = JSON.parse(line) as typeof record; } catch { continue; } // the first line of the tail may be cut
      const info = record.payload?.type === 'token_count' ? record.payload.info : null;
      const used = info?.last_token_usage?.total_tokens;
      if (typeof used === 'number' && used > 0) return { used, window: typeof info?.model_context_window === 'number' && info.model_context_window > 0 ? info.model_context_window : null };
    }
  } catch { /* the file moved or cannot be read: no reading this turn */ }
  return null;
}
