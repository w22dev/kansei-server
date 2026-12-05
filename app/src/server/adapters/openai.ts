import { formatSize, isImage, isText } from '../attachments.ts';
import type { Adapter, RunAttachment } from './types.ts';
import { describeTool, notesText } from './util.ts';

const MAX_TOOL_ROUNDS = 30;

interface ToolCall { id: string; name: string; arguments: string }
type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type ApiMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string | ContentPart[]; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface StreamChunk {
  error?: { message?: string };
  choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
}

export function apiBase(baseUrl: string | undefined): string {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('This agent needs an API base URL, for example https://api.example.com/v1.');
  return base;
}

const authHeaders = (apiKey: string | undefined): Record<string, string> => (apiKey ? { authorization: `Bearer ${apiKey}` } : {});

/** Lists model ids from an OpenAI-compatible API. Used to check a connection before saving it. */
export async function listModels(baseUrl: string | undefined, apiKey: string | undefined): Promise<string[]> {
  const response = await fetch(`${apiBase(baseUrl)}/models`, { headers: authHeaders(apiKey), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`The API answered ${response.status}${response.status === 401 ? ' (check the API key)' : ''}.`);
  const body = await response.json() as { data?: { id?: string }[] };
  return (body.data ?? []).map((model) => model.id ?? '').filter(Boolean).sort();
}

/** Reads one streamed chat completion: forwards text as it arrives and collects any tool calls. */
async function streamCompletion(response: Response, onText: (delta: string) => void): Promise<{ text: string; calls: ToolCall[] }> {
  const calls: ToolCall[] = [];
  let text = '';
  const handle = (payload: string) => {
    if (payload === '[DONE]') return;
    let chunk: StreamChunk;
    try { chunk = JSON.parse(payload) as StreamChunk; } catch { return; }
    if (chunk.error) throw new Error(chunk.error.message ?? 'The API reported an error.');
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) { text += delta.content; onText(delta.content); }
    for (const part of delta?.tool_calls ?? []) {
      const index = part.index ?? calls.length;
      const call = (calls[index] ??= { id: '', name: '', arguments: '' });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
    }
  };
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of response.body as ReadableStream<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('data:')) handle(line.slice(5).trim());
  }
  if (buffer.startsWith('data:')) handle(buffer.slice(5).trim());
  return { text, calls: calls.filter((call) => call?.name) };
}

/** The most text taken from one attached file, and the largest image sent, so one message cannot swamp the model. */
const MAX_INLINE_TEXT = 200_000;
const MAX_INLINE_IMAGE = 10 * 1024 * 1024;

/**
 * This turn's message for the API. A chat API cannot open files, so attached images are sent as images and
 * text files as text. Anything else stays a path in the prompt, which only an agent with its own file access can use.
 */
async function userContent(prompt: string, attachments: RunAttachment[]): Promise<string | ContentPart[]> {
  const parts: ContentPart[] = [];
  for (const attachment of attachments) {
    const file = Bun.file(attachment.path);
    if (isImage(attachment) && attachment.size <= MAX_INLINE_IMAGE) {
      parts.push({ type: 'image_url', image_url: { url: `data:${attachment.type};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}` } });
    } else if (isText(attachment)) {
      const text = await file.text();
      const clipped = text.length > MAX_INLINE_TEXT ? `${text.slice(0, MAX_INLINE_TEXT)}\n… [cut off: the file is ${formatSize(attachment.size)}]` : text;
      parts.push({ type: 'text', text: `Content of the attached file ${attachment.name}:\n\n${clipped}` });
    }
  }
  return parts.length ? [{ type: 'text', text: prompt }, ...parts] : prompt;
}

/**
 * Any agent or model behind an OpenAI-compatible chat API: Hermes, OpenAI, xAI, Ollama and others.
 * Kansei's workspace tools are offered through function calling unless the agent turns them off.
 */
export const openaiAdapter: Adapter = async (input) => {
  const { agent } = input;
  const base = apiBase(agent.config.baseUrl);
  if (!agent.config.model) throw new Error('Choose a model for this agent in its settings.');
  const useTools = agent.config.tools !== false && input.tools.definitions.length > 0;
  const messages: ApiMessage[] = [
    { role: 'system', content: [input.system, notesText(input.notes)].filter(Boolean).join('\n\n') },
    ...input.history.map((turn) => ({ role: turn.role, content: turn.content })),
    { role: 'user', content: await userContent(input.prompt, input.attachments) },
  ];
  let produced = false;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: input.signal,
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders(agent.config.apiKey) },
      body: JSON.stringify({
        model: agent.config.model, messages, stream: true,
        ...(useTools ? {
          tools: input.tools.definitions.map((tool) => ({
            type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
        } : {}),
      }),
    });
    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => '')).slice(0, 400);
      throw new Error(`The API answered ${response.status}. ${detail}`.trim());
    }
    let first = true;
    const { text, calls } = await streamCompletion(response, (delta) => {
      input.onText((first && produced ? '\n\n' : '') + delta);
      first = false;
      produced = true;
    });
    if (!calls.length) return;

    messages.push({
      role: 'assistant', content: text,
      tool_calls: calls.map((call, index) => ({
        id: call.id || `call_${round}_${index}`, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' },
      })),
    });
    // A tool message is text only, so pictures a tool returned follow the tool messages as the next one.
    const pictures: ContentPart[] = [];
    for (const [index, call] of calls.entries()) {
      let args: Record<string, unknown> = {};
      let result: { text: string; isError: boolean; content?: unknown[] };
      try {
        args = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
        input.onActivity(describeTool(call.name, args, input.cwd));
        // Kansei's own file tools say which file they write.
        const writes = /^workspace_(write|edit|delete)_file$/.test(call.name) && typeof args.path === 'string';
        const id = `${round}:${index}`;
        if (writes) input.onTool?.(id, { paths: [String(args.path)] });
        result = await input.tools.call(call.name, args).finally(() => { if (writes) input.onTool?.(id, null); });
      } catch {
        result = { text: 'The tool arguments were not valid JSON.', isError: true };
      }
      messages.push({ role: 'tool', tool_call_id: call.id || `call_${round}_${index}`, content: result.text });
      for (const block of (result.content ?? []) as { type?: string; data?: string; mimeType?: string }[]) {
        if (block.type !== 'image' || !block.data || !block.mimeType) continue;
        pictures.push({ type: 'text', text: `The picture ${call.name} returned:` }, { type: 'image_url', image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
      }
    }
    if (pictures.length) messages.push({ role: 'user', content: pictures });
  }
  throw new Error('The agent kept calling tools without finishing. Stopped after 30 rounds.');
};
