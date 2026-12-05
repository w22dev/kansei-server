import { isImage } from '../attachments.ts';
import { PROMPT_TIMEOUT_MS } from '../runs.ts';
import { codexContext } from '../sessions.ts';
import { AcpConnection } from './acp-client.ts';
import { leavesRunning, type ToolWrites } from '../writers.ts';
import type { Adapter, RunAttachment } from './types.ts';
import { agentEnv } from './env.ts';
import { describeTool, resumedPrompt, transcript } from './util.ts';

interface CodexItem {
  id: string;
  type: string;
  text?: string;
  command?: string;
  query?: string;
  tool?: string;
  server?: string;
  arguments?: Record<string, unknown>;
  changes?: { path: string; kind: { type: string } }[];
}
interface CodexTurn { id: string; status: string; error?: { message?: string } | null }

/** What a Codex item may write in the Workspace. Null for one that cannot write. */
export function codexWrites(item: CodexItem): ToolWrites | null {
  switch (item.type) {
    case 'userMessage': case 'agentMessage': case 'reasoning': case 'plan': case 'webSearch': case 'imageView': case 'contextCompaction': return null;
    case 'fileChange': return item.changes?.length ? { paths: item.changes.map((change) => change.path) } : { any: true };
    case 'mcpToolCall': return item.server === 'kansei' ? null : { any: true };
    case 'commandExecution': return { any: true, background: leavesRunning({ command: item.command }) };
    // Anything else, and an agent it starts (which works on after the call that started it).
    default: return { any: true, background: /collab|agent/i.test(item.type) };
  }
}

const userInput = (text: string, attachments: RunAttachment[]) => [
  { type: 'text', text },
  ...attachments.filter(isImage).map(({ path }) => ({ type: 'localImage', path })),
];

/** OpenAI agents through the local Codex App Server, using the owner's existing CLI sign-in. */
export const codexAdapter: Adapter = async (input) => {
  const { agent, signal } = input;
  const connection = new AcpConnection([
    'codex', 'app-server',
    '-c', `mcp_servers.kansei.url=${JSON.stringify(input.mcpUrl)}`,
    '-c', `mcp_servers.kansei.tool_timeout_sec=${PROMPT_TIMEOUT_MS / 1000 + 300}`,
    '-c', 'mcp_servers.kansei.default_tools_approval_mode="approve"',
    ...(agent.config.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(agent.config.effort)}`] : []),
  ], input.cwd, agentEnv('codex'));

  let threadId = '';
  let turnId = '';
  let produced = false;
  let finishedTurn = false;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const streamed = new Set<string>();
  const steering = new Set<Promise<boolean>>();
  /**
   * Steering Codex took, waiting for its model to read it. Codex records the input at once but hands it to the model
   * with its next request, so the input counts as read when the turn's next step (text, a command, a tool) starts.
   */
  const unread: (() => void)[] = [];
  const completed = Promise.withResolvers<CodexTurn>();
  const append = (id: string, text: string) => {
    if (!text) return;
    input.onText((produced && !streamed.has(id) ? '\n\n' : '') + text);
    produced = true;
    streamed.add(id);
  };
  connection.onNotification = (method, params) => {
    if (params.threadId !== threadId) return;
    if (method === 'turn/completed') {
      const turn = params.turn as CodexTurn;
      if (turnId && turn.id !== turnId) return;
      finishedTurn = true;
      input.setSteer?.(null);
      completed.resolve(turn);
      return;
    }
    if (turnId && params.turnId !== turnId) return;
    if (method === 'item/agentMessage/delta') {
      append(String(params.itemId), String(params.delta ?? ''));
      return;
    }
    const item = params.item as CodexItem | undefined;
    if (!item) return;
    if (method === 'item/started' && item.type !== 'userMessage') for (const read of unread.splice(0)) read();
    if (method === 'item/started') {
      const writes = codexWrites(item);
      if (writes) input.onTool?.(item.id, writes);
    }
    if (method === 'item/started' && item.type === 'commandExecution') {
      input.onActivity({ label: 'Ran', detail: (item.command ?? '').slice(0, 80) });
    }
    if (method === 'item/started' && item.type === 'mcpToolCall' && item.tool) {
      input.onActivity(describeTool(item.tool, item.arguments ?? {}, input.cwd));
    }
    if (method !== 'item/completed') return;
    input.onTool?.(item.id, null);
    if (item.type === 'agentMessage' && !streamed.has(item.id)) append(item.id, item.text ?? '');
    if (item.type === 'fileChange') {
      for (const change of item.changes ?? []) {
        const tool = change.kind.type === 'delete' ? 'workspace_delete_file' : change.kind.type === 'add' ? 'Write' : 'Edit';
        input.onActivity(describeTool(tool, { path: change.path }, input.cwd));
      }
    }
    if (item.type === 'webSearch') input.onActivity({ label: 'Searched the web', detail: (item.query ?? '').slice(0, 80) });
  };

  const stop = () => {
    input.setSteer?.(null);
    if (!turnId) {
      connection.close();
      return;
    }
    void connection.request('turn/interrupt', { threadId, turnId }).catch(() => connection.close());
    abortTimer = setTimeout(() => connection.close(), 2000).unref();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) return;
    await connection.request('initialize', { clientInfo: { name: 'kansei', title: 'Kansei', version: '0.1.0' } });
    connection.notify('initialized', {});
    const options = {
      cwd: input.cwd,
      model: agent.config.model || undefined,
      sandbox: agent.config.shell ? 'danger-full-access' : 'workspace-write',
      approvalPolicy: 'never',
    };
    type ThreadResponse = { thread: { id: string } };
    const resumed = agent.sessionId
      ? await connection.request<ThreadResponse>('thread/resume', { ...options, threadId: agent.sessionId, excludeTurns: true })
        .catch((error) => {
          if (signal.aborted || !/not found|no rollout|no saved rollout|no such thread/i.test(String(error))) throw error;
          input.onSession(null);
          return null;
        })
      : null;
    const session = resumed ?? await connection.request<ThreadResponse>('thread/start', options);
    threadId = session.thread.id;
    input.onSession(threadId);
    const prompt = resumed ? resumedPrompt(input)
      : [input.system, transcript(input.history, agent.name, input.notes), input.prompt].filter(Boolean).join('\n\n');
    if (signal.aborted) return;
    const { turn } = await connection.request<{ turn: CodexTurn }>('turn/start', { threadId, input: userInput(prompt, input.attachments) });
    turnId = turn.id;
    if (signal.aborted) return;
    if (!finishedTurn) {
      input.setSteer?.((text, attachments, read) => {
        const sent = connection.request('turn/steer', { threadId, expectedTurnId: turnId, input: userInput(text, attachments) })
          .then(() => {
            unread.push(read);
            return true;
          }, () => false);
        steering.add(sent);
        void sent.then(() => steering.delete(sent));
        return sent;
      });
    }
    const finished = await Promise.race([completed.promise, connection.exited.then(() => null)]);
    await Promise.all(steering);
    if (signal.aborted) return;
    if (!finished || finished.status !== 'completed') {
      throw new Error(finished?.error?.message || connection.stderrTail() || 'Codex stopped before completing the turn.');
    }
    const context = codexContext(threadId);
    if (context) input.onUsage(context);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(abortTimer);
    signal.removeEventListener('abort', stop);
    input.setSteer?.(null);
    connection.close();
  }
};
