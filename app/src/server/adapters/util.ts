import { relative, isAbsolute } from 'node:path';
import type { Activity } from '../types.ts';
import type { ChatTurn } from './types.ts';

export interface SpawnResult { code: number; stderr: string }

/** Runs a command, feeding `stdin` and handing each stdout line (or raw chunk) to the caller. Stops it when `signal` aborts. */
export async function runProcess(options: {
  cmd: string[]; cwd: string; env: Record<string, string>; stdin: string; signal: AbortSignal;
  onLine?: (line: string) => void; onChunk?: (chunk: string) => void;
  onInput?: (input: { write(text: string): boolean; close(): void }) => void;
}): Promise<SpawnResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(options.cmd, { cwd: options.cwd, env: options.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  } catch {
    throw new Error(`Could not start "${options.cmd[0]}". Is it installed and on your PATH?`);
  }
  let stopped: (() => void) | null = null;
  const stop = () => {
    // Stop the whole process tree: a shell command's children would otherwise keep running and hold the output open.
    void killTree(proc.pid, 'TERM');
    setTimeout(() => { void killTree(proc.pid, 'KILL'); stopped?.(); }, 2000).unref();
  };
  if (options.signal.aborted) stop();
  options.signal.addEventListener('abort', stop, { once: true });

  const stdin = proc.stdin as import('bun').FileSink;
  const write = (text: string) => {
    try {
      if (options.signal.aborted || proc.exitCode !== null) return false;
      stdin.write(text);
      stdin.flush();
      return true;
    } catch { return false; }
  };
  const close = () => { try { void stdin.end(); } catch { /* already closed */ } };
  write(options.stdin);
  if (options.onInput) options.onInput({ write, close });
  else close();

  const readStdout = async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      const text = decoder.decode(chunk, { stream: true });
      options.onChunk?.(text);
      if (!options.onLine) continue;
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.onLine(line);
    }
    if (options.onLine && buffer.trim()) options.onLine(buffer);
  };
  const finished = Promise.all([readStdout(), new Response(proc.stderr as ReadableStream<Uint8Array>).text(), proc.exited]);
  // After a stop, do not wait on output that a stray child may still hold open.
  const gaveUp = new Promise<null>((resolve) => { stopped = () => resolve(null); });
  const outcome = await Promise.race([finished, gaveUp]).finally(() => options.signal.removeEventListener('abort', stop));
  if (!outcome) return { code: -1, stderr: '' };
  return { code: outcome[2], stderr: outcome[1].trim().slice(-2000) };
}

/** Signals a process and everything it started, children first. */
export async function killTree(pid: number, signal: 'TERM' | 'KILL'): Promise<void> {
  try {
    const children = await new Response(Bun.spawn(['pgrep', '-P', String(pid)], { stdout: 'pipe', stderr: 'ignore' }).stdout).text();
    for (const child of children.split('\n').map(Number).filter(Boolean)) await killTree(child, signal);
  } catch { /* pgrep missing: fall back to the process itself */ }
  try { process.kill(pid, signal === 'KILL' ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
}

const short = (value: unknown, max = 80): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const displayPath = (value: unknown, cwd: string): string => {
  const path = String(value ?? '');
  if (!path) return '';
  // A file the owner attached: its name says more than the long path of where Kansei keeps it.
  const attached = path.match(/\/attachments\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/([^/]+)$/);
  if (attached) return attached[1]!;
  const local = isAbsolute(path) ? relative(cwd, path) : path;
  return local.startsWith('..') ? path : local;
};

/** A short, human line for a tool call, shown under the reply while the agent works. */
/** What a look at the Workspace shows as. Kansei adds that step itself (tools.ts), so runtimes' own reports of it are dropped. */
export const LOOK_STEP = 'Looked at the Workspace';

export function describeTool(name: string, input: Record<string, unknown>, cwd: string): Activity {
  const tool = name.replace(/^mcp__kansei__/, '').replace(/^kansei[._]/, '');
  switch (tool) {
    case 'Read': case 'workspace_read_file': return { label: 'Read', detail: displayPath(input.file_path ?? input.path, cwd) };
    case 'Write': case 'workspace_write_file': return { label: 'Wrote', detail: displayPath(input.file_path ?? input.path, cwd) };
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': case 'workspace_edit_file':
      return { label: 'Edited', detail: displayPath(input.file_path ?? input.notebook_path ?? input.path, cwd) };
    case 'workspace_delete_file': return { label: 'Deleted', detail: displayPath(input.path, cwd) };
    case 'Glob': case 'Grep': return { label: 'Searched files', detail: short(input.pattern) };
    case 'Bash': return { label: 'Ran', detail: short(input.command) };
    case 'WebSearch': return { label: 'Searched the web', detail: short(input.query) };
    case 'WebFetch': return { label: 'Fetched', detail: short(input.url) };
    case 'message_agent': return { label: 'Messaged', detail: short(input.agent) };
    case 'message_lead': return { label: 'Messaged the lead' };
    case 'read_agent_chat': return { label: 'Read chat with', detail: short(input.agent) };
    case 'list_agents': return { label: 'Checked the agent list' };
    case 'workspace_info': case 'workspace_list_files': return { label: 'Looked at the workspace' };
    case 'look_at_workspace': return { label: LOOK_STEP };
    case 'workspace_history': return { label: 'Checked version history' };
    case 'workspace_logs': return { label: 'Checked workspace logs' };
    case 'ask_user': return { label: 'Asked you', detail: short((input.title as string | undefined) ?? (input.questions as { question?: string }[] | undefined)?.[0]?.question) };
    case 'request_approval': return { label: 'Asked for approval', detail: short(input.action) };
    case 'request_secret': return { label: 'Asked you for a secret', detail: short(input.name) };
    case 'read_secret': return { label: 'Read a secret', detail: short(input.name) };
    // Only the name: the value in the call must not show under the reply.
    case 'share_secret': return { label: 'Shared a secret', detail: short(input.name) };
    case 'show': return { label: 'Showed', detail: short((input.items as { title?: string; type?: string }[] | undefined)?.map((item) => item.title ?? item.type).join(', ')) };
    default: return { label: 'Used', detail: tool };
  }
}

/** The previous session's handoff notes, as a new session is given them. */
export function notesText(notes: string): string {
  return notes.trim() ? `Your handoff notes from the previous session in this chat. You wrote them for yourself when the owner started this new session, and they are all you carry over from it:\n\n${notes.trim()}` : '';
}

/** What a new session is told of the chat so far, as plain text for runtimes that take a single prompt: the handoff notes, then the turns since. */
export function transcript(history: ChatTurn[], agentName: string, notes = ''): string {
  const lines = history.map((turn) => `${turn.role === 'user' ? 'Owner' : agentName}: ${turn.content}`);
  return [notesText(notes), lines.length ? `Earlier in this chat:\n${lines.join('\n\n')}` : ''].filter(Boolean).join('\n\n');
}

/**
 * This turn's prompt for a runtime that resumes a session and has no separate system prompt (Codex, ACP): the
 * session got the standing instructions when it began, so they are sent again only when they have changed since
 * (another agent connected or left, the lead changed, Kansei was updated).
 */
export function resumedPrompt(input: { system: string; prompt: string; systemChanged: boolean }): string {
  if (!input.systemChanged) return input.prompt;
  return `[Kansei: your standing instructions have changed since this session began. These replace the earlier ones.]\n\n${input.system}\n\n[End of the standing instructions. The message follows.]\n\n${input.prompt}`;
}
