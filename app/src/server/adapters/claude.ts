import { PROMPT_TIMEOUT_MS } from '../runs.ts';
import { leavesRunning, type ToolWrites } from '../writers.ts';
import type { Adapter, RunInput } from './types.ts';
import { agentEnv } from './env.ts';
import { describeTool, runProcess, transcript } from './util.ts';

/** How long Claude Code waits for one of Kansei's tools, in ms: past Kansei's longest wait, a prompt for the owner. */
const toolTimeout = () => PROMPT_TIMEOUT_MS + 5 * 60_000;

interface StreamLine {
  type?: string; subtype?: string; session_id?: string; parent_tool_use_id?: string | null;
  is_error?: boolean; result?: string;
  user_message_uuids?: string[];
  /** On a `command_lifecycle` line: an input sent on stdin, and where it stands ("queued", then "started" once the model has it). */
  command_uuid?: string; state?: string;
  event?: { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string } };
  message?: {
    model?: string;
    content?: string | { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown }[];
    usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  };
  /** On the result: each model the turn used, with its context window. */
  modelUsage?: Record<string, { contextWindow?: number }>;
}

/** What a Claude Code tool may write in the Workspace. Null for one that only reads, and for Kansei's own tools. */
export function claudeWrites(name: string, input: Record<string, unknown>): ToolWrites | null {
  if (/^(Read|Glob|Grep|WebSearch|WebFetch)$|^mcp__kansei__/.test(name)) return null;
  const path = input.file_path ?? input.notebook_path;
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name) && typeof path === 'string') return { paths: [path] };
  return { any: true, background: leavesRunning(input) };
}

async function attempt(input: RunInput, resume: string | null): Promise<{ ok: boolean; produced: boolean; error: string }> {
  const { agent } = input;
  const fullAccess = agent.config.shell === true;
  // In the default mode Claude reads and edits inside the workspace freely: reads there need no approval and
  // "acceptEdits" covers edits there. Anything else (a shell command, a file outside the workspace) is put to the owner
  // in the chat through Kansei's permission_prompt tool. Full access allows it all without asking.
  // AskUserQuestion is left out: Kansei's ask_user tool asks in the chat instead.
  const builtIn = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash'];
  const allowed = ['WebSearch', 'WebFetch', 'mcp__kansei', ...(fullAccess ? ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep'] : [])];
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    // The server's own `timeout` also raises Claude Code's second limit, which MCP_TOOL_TIMEOUT does not: it drops a
    // call to an HTTP server that has said nothing for 5 minutes.
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { kansei: { type: 'http', url: input.mcpUrl, timeout: toolTimeout() } } }),
    '--tools', builtIn.join(','), '--allowedTools', allowed.join(','), '--permission-mode', 'acceptEdits',
    '--permission-prompt-tool', 'mcp__kansei__permission_prompt',
    '--append-system-prompt', input.system,
    // Files the owner attached live outside the workspace; this lets Claude open them (Read shows images and PDFs too).
    '--add-dir', input.attachmentsFolder,
  ];
  if (agent.config.model) args.push('--model', agent.config.model);
  if (agent.config.effort) args.push('--effort', agent.config.effort);
  if (resume) args.push('--resume', resume);

  // A fresh session has no memory of this chat, so hand it the earlier turns.
  const earlier = resume ? '' : transcript(input.history, agent.name, input.notes);
  const prompt = earlier ? `${earlier}\n\n${input.prompt}` : input.prompt;

  let produced = false;
  /** What the session's last request to the model carried, and the model that answered it. */
  let context: { used: number; model: string | undefined } | null = null;
  let needsBreak = false;
  let error = '';
  let finished = false;
  let acceptedSteer = false;
  let closeInput: (() => void) | undefined;
  const pending = new Set<string>();
  /** Follow-ups the model has not read yet, by their ID, each with what to call once it has. */
  const unread = new Map<string, () => void>();
  const read = (id: string) => {
    unread.get(id)?.();
    unread.delete(id);
  };
  const message = (content: string, uuid: string) => JSON.stringify({
    type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, priority: 'next',
  }) + '\n';
  const onLine = (raw: string) => {
    let line: StreamLine;
    try { line = JSON.parse(raw) as StreamLine; } catch { return; }
    if (line.type === 'system' && line.subtype === 'init' && line.session_id) input.onSession(line.session_id);
    // Claude Code takes a follow-up in between the model's steps, when it says the input has started.
    if (line.type === 'command_lifecycle' && line.command_uuid && line.state !== 'queued') read(line.command_uuid);
    const main = !line.parent_tool_use_id; // text from sub-agents stays out of the reply
    if (line.type === 'stream_event' && main) {
      const event = line.event;
      if (event?.type === 'content_block_start' && event.content_block?.type === 'text' && produced) needsBreak = true;
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
        input.onText((needsBreak ? '\n\n' : '') + event.delta.text);
        needsBreak = false;
        produced = true;
      }
    }
    const blocks = Array.isArray(line.message?.content) ? line.message.content : [];
    // Sub-agents' tools write files too.
    for (const block of blocks) {
      if (block.type === 'tool_use' && block.id && block.name) {
        const writes = claudeWrites(block.name, block.input ?? {});
        if (writes) input.onTool?.(block.id, writes);
      }
      // A command moved to the background is still running though its call has ended.
      if (block.type === 'tool_result' && block.tool_use_id) {
        if (/running in (the )?background/i.test(JSON.stringify(block.content ?? ''))) input.onTool?.(block.tool_use_id, { any: true, background: true });
        else input.onTool?.(block.tool_use_id, null);
      }
    }
    if (line.type === 'assistant' && main) {
      // Everything sent and everything it wrote back is what the next request starts from.
      const usage = line.message?.usage;
      const used = (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.output_tokens ?? 0);
      if (used > 0) context = { used, model: line.message?.model };
      for (const block of blocks) {
        if (block.type === 'tool_use' && block.name) input.onActivity(describeTool(block.name, block.input ?? {}, input.cwd));
      }
    }
    if (line.type === 'result') {
      for (const id of line.user_message_uuids ?? []) {
        pending.delete(id);
        read(id);
      }
      // Older CLIs omit the IDs. Close stdin so they can drain their input and exit.
      finished = pending.size === 0 || !line.user_message_uuids;
      if (finished || line.is_error) {
        input.setSteer?.(null);
        closeInput?.();
        closeInput = undefined;
      }
      if (context) {
        const models = line.modelUsage ?? {};
        const window = models[context.model ?? '']?.contextWindow ?? Math.max(0, ...Object.values(models).map((model) => model.contextWindow ?? 0));
        input.onUsage({ used: context.used, window: window > 0 ? window : null });
      }
      if (line.is_error) error = line.result || 'Claude Code reported an error.';
      else if (!produced && line.result) { input.onText(line.result); produced = true; }
    }
  };

  const result = await runProcess({
    cmd: ['claude', ...args], cwd: input.cwd, stdin: message(prompt, crypto.randomUUID()), signal: input.signal, onLine,
    onInput: ({ write, close }) => {
      closeInput = close;
      // Stay open until every accepted follow-up has a result. Claude may start a second
      // response if the first was already finishing when the follow-up arrived.
      input.setSteer?.((text, _attachments, onRead) => {
        const id = crypto.randomUUID();
        unread.set(id, onRead);
        if (!write(message(text, id))) {
          unread.delete(id);
          return false;
        }
        pending.add(id);
        acceptedSteer = true;
        return true;
      });
    },
    // For a CLI too old to know a server's `timeout`.
    env: agentEnv('claude', { MCP_TOOL_TIMEOUT: String(toolTimeout()) }),
  }).finally(() => input.setSteer?.(null));
  if (input.signal.aborted) return { ok: true, produced, error: '' };
  // Once we deliver a correction, restarting from just the original prompt would drop it.
  const canRetry = !produced && !acceptedSteer;
  if (error) return { ok: false, produced: !canRetry, error };
  if (result.code !== 0 || !finished) return { ok: false, produced: !canRetry, error: result.stderr || `Claude Code exited with code ${result.code}.` };
  return { ok: true, produced, error: '' };
}

/** Claude through the Claude Code CLI, on the owner's own Claude subscription. */
export const claudeAdapter: Adapter = async (input) => {
  let outcome = await attempt(input, input.agent.sessionId);
  if (!outcome.ok && !outcome.produced && input.agent.sessionId && !input.signal.aborted) {
    // The saved session could not be resumed (for example it was cleaned up). Start a new one.
    input.onSession(null);
    outcome = await attempt(input, null);
  }
  if (!outcome.ok) throw new Error(outcome.error);
};
