/**
 * Adds an ACP agent for each command it is given (JSON, name to command), checks its connection and sends it its first
 * prompt, for agent-env.test.ts. Prints how both went. It runs on its own because its environment is the test.
 */
import type { Message, PublicAgent } from '../../src/server/types.ts';
import { createTestApp, until } from '../helpers.ts';

globalThis.fetch = (async () => { throw new Error('No network in this test.'); }) as unknown as typeof fetch;

const app = await createTestApp();
const results: Record<string, unknown> = {};
for (const [name, command] of Object.entries(JSON.parse(process.argv[2]!) as Record<string, string>)) {
  const { agent } = await (await app.api('POST', '/api/agents', { name, kind: 'acp', config: { command } })).json() as { agent: PublicAgent };
  const { ok, detail } = await (await app.api('GET', `/api/agents/${agent.id}/models`)).json() as { ok: boolean; detail: string };
  await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Hello' });
  const reply = await until(async () => {
    const { messages } = await (await app.api('GET', `/api/agents/${agent.id}/messages`)).json() as { messages: Message[] };
    const last = messages.filter((message) => message.role === 'agent').at(-1);
    return last && last.status !== 'streaming' && !app.core.runs.isBusy(agent.id) ? last : null;
  }, 15_000);
  results[name] = { check: { ok, detail }, status: reply.status, text: reply.text || reply.error };
}
app.close();
console.log(JSON.stringify(results));
process.exit(0);
