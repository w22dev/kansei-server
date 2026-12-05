import { editsFilesDirectly } from './context.ts';
import type { Core } from './core.ts';
import { toolsFor } from './tools.ts';
import type { Agent } from './types.ts';
import { VERSION } from '../version.ts';

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const LATEST_PROTOCOL = '2025-06-18';
const INSTRUCTIONS = [
  'Kansei is the owner\'s personal agent hub. These tools let you see and change the shared Workspace (a live web app shown beside the chat) and see the other connected agents.',
  'If you are connected as an external app, call read_inbox to get messages waiting for you and post_reply to answer in your Kansei chat (a reply to the lead agent\'s message goes back to the lead). Messages can carry attached files; open one with read_attachment.',
  'Agents other than the lead can write to the lead at any time with message_lead.',
  'To change how Kansei looks (theme, light or dark, font, pane tints and effects), use set_appearance; for the background image behind the whole window, set_background.',
  'To ask the owner something, use ask_user (with options to pick from when there are a few choices); before anything hard to undo, request_approval; to show a card, a picture, video, sound, file or code in the chat, show.',
].join(' ');

const result = (id: RpcRequest['id'], value: unknown) => ({ jsonrpc: '2.0', id, result: value });
const failure = (id: RpcRequest['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handleRpc(core: Core, agent: Agent, rpc: RpcRequest): Promise<unknown | null> {
  const isNotification = rpc.id === undefined || rpc.id === null;
  switch (rpc.method) {
    case 'initialize': {
      if (agent.kind === 'mcp') core.noteMcpClient(agent, rpc.params?.clientInfo);
      const requested = rpc.params?.protocolVersion;
      return result(rpc.id, {
        protocolVersion: typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : LATEST_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'kansei', version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return result(rpc.id, {});
    case 'tools/list': {
      const tools = toolsFor(core, agent, { fileTools: !editsFilesDirectly(agent) });
      return result(rpc.id, { tools: tools.definitions });
    }
    case 'tools/call': {
      const name = rpc.params?.name;
      if (typeof name !== 'string') return failure(rpc.id, -32602, 'Tool name is required.');
      const tools = toolsFor(core, agent, { fileTools: !editsFilesDirectly(agent) });
      const outcome = await tools.call(name, (rpc.params?.arguments ?? {}) as Record<string, unknown>);
      return result(rpc.id, { content: outcome.content ?? [{ type: 'text', text: outcome.text }], isError: outcome.isError });
    }
    default:
      return isNotification ? null : failure(rpc.id, -32601, `Method not found: ${rpc.method ?? ''}`);
  }
}

/**
 * A small MCP server over HTTP. Each agent has its own URL (`/mcp/<token>`), and the token decides
 * which tools it gets: every agent sees the Workspace, and only the lead can read and message other chats.
 */
export async function handleMcp(request: Request, core: Core, token: string): Promise<Response> {
  const agent = core.store.agentByToken(token);
  if (!agent) return Response.json(failure(null, -32001, 'Unknown agent token.'), { status: 401 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });

  let body: unknown;
  try { body = await request.json(); } catch { return Response.json(failure(null, -32700, 'Invalid JSON.'), { status: 400 }); }
  const batch = Array.isArray(body) ? body as RpcRequest[] : [body as RpcRequest];
  const responses: unknown[] = [];
  for (const rpc of batch) {
    if (!rpc || typeof rpc !== 'object' || typeof rpc.method !== 'string') { responses.push(failure(null, -32600, 'Invalid request.')); continue; }
    const response = await handleRpc(core, agent, rpc);
    if (response) responses.push(response);
  }
  if (!responses.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? responses : responses[0]);
}
