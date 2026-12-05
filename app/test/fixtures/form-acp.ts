/**
 * A synthetic ACP agent that asks exactly what it is told and says exactly what it got back. A message holding
 * ASK<json>ASK makes it send that request ({ method, params }, or { method, raw } with the params' own JSON text); its reply is the result as JSON. It calls no model.
 * Every message it is sent goes into $FORM_ACP_LOG, one per line.
 */
const log = process.env.FORM_ACP_LOG;
const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
let nextId = 1000;

async function prompt(id: number, params: { sessionId: string; prompt: { text?: string }[] }) {
  const asked = /ASK(\{[^]*\})ASK/.exec(params.prompt.map((block) => block.text ?? '').join('\n'))?.[1];
  let said = 'nothing asked';
  if (asked) {
    const request = JSON.parse(asked) as { method: string; params: object; raw?: string };
    const answer = await new Promise<{ result?: unknown; error?: unknown }>((resolve) => {
      waiting.set(nextId, resolve);
      if (request.raw) process.stdout.write(`{"jsonrpc":"2.0","id":${nextId++},"method":${JSON.stringify(request.method)},"params":${request.raw}}\n`);
      else write({ jsonrpc: '2.0', id: nextId++, method: request.method, params: { sessionId: params.sessionId, ...request.params } });
    });
    said = JSON.stringify(answer.error ? { error: answer.error } : answer.result);
  }
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } } } });
  write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
}

const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines.filter((each) => each.trim())) {
    const { id, method, params, ...message } = JSON.parse(line);
    if (log) await Bun.write(log, `${await Bun.file(log).text().catch(() => '')}${line}\n`);
    if (method === undefined) { waiting.get(id)?.(message); waiting.delete(id); continue; }
    if (method === 'initialize') write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'form-acp', version: '1.0' }, agentCapabilities: { loadSession: true } } });
    else if (method === 'session/new') write({ jsonrpc: '2.0', id, result: { sessionId: 's1' } });
    else if (method === 'session/prompt') void prompt(id, params);
    else if (id !== undefined) write({ jsonrpc: '2.0', id, result: {} });
  }
}
export {};
