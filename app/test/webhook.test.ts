import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message, PublicAgent } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/** Calls the fake app's webhook received, newest last. */
const calls: { authorization: string | null; body: any }[] = [];
let answer = 200;
const hook = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(request) {
    calls.push({ authorization: request.headers.get('authorization'), body: await request.json() });
    return new Response(null, { status: answer });
  },
});
const hookUrl = `http://127.0.0.1:${hook.port}/wake`;
const MCP_PUBLIC = 'https://my-mac.example.ts.net:8443';

let app: TestApp;
beforeAll(async () => { app = await createTestApp({ mcpPublicUrl: MCP_PUBLIC }); });
afterAll(() => { app.close(); hook.stop(true); });

const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;

describe('waking an external app', () => {
  let agent: PublicAgent;

  test('the webhook and its key are saved, and the key never reaches the browser', async () => {
    const response = await app.api('POST', '/api/agents', { name: 'Grokbot', kind: 'mcp', config: { webhookUrl: hookUrl, webhookKey: 'hook-secret' } });
    agent = ((await response.json()) as { agent: PublicAgent }).agent;
    expect(agent.config).toMatchObject({ webhookUrl: hookUrl, webhookKeySet: true });
    expect(JSON.stringify(await (await app.api('GET', '/api/state')).json())).not.toContain('hook-secret');
    // Editing without retyping the key keeps it.
    await app.api('PATCH', `/api/agents/${agent.id}`, { config: { webhookUrl: hookUrl } });
    expect(app.core.store.agent(agent.id)!.config.webhookKey).toBe('hook-secret');
  });

  test('a new message calls the webhook with the key, and the chat shows it worked', async () => {
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Hey you there?' });
    const [message] = await until(async () => {
      const messages = await messagesOf(agent.id);
      return messages[0]?.activity.length ? messages : null;
    });
    expect(calls.at(-1)).toMatchObject({
      authorization: 'Bearer hook-secret',
      body: { type: 'kansei.message', agent: 'Grokbot', message: { from: 'owner', text: 'Hey you there?' }, waiting: 1 },
    });
    expect(message!.status).toBe('waiting');
    expect(message!.activity[0]!.label).toBe('Woke Grokbot');
  });

  test('a refused call is shown under the message', async () => {
    answer = 401;
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Second try' });
    const latest = await until(async () => (await messagesOf(agent.id)).find((message) => message.text === 'Second try' && message.error));
    expect(latest.error).toMatch(/401 \(check the key\)/);
    answer = 200;
  });

  test('only https webhooks are accepted, except on this machine', async () => {
    const response = await app.api('POST', '/api/agents', { name: 'Plain', kind: 'mcp', config: { webhookUrl: 'http://example.com/hook' } });
    expect(((await response.json()) as { error: string }).error).toMatch(/https/);
  });
});

describe('the internet-facing MCP address', () => {
  test('external apps are given it, and it serves MCP only', async () => {
    const agent = app.core.store.findAgent('Grokbot')!;
    expect(app.core.ownersAgent(agent).mcpUrl).toBe(`${MCP_PUBLIC}/mcp/${agent.token}`);
    const host = new URL(MCP_PUBLIC).host;
    const mcp = await app.api('POST', `/mcp/${agent.token}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { host });
    expect(mcp.status).toBe(200);
    expect((await app.api('GET', '/api/state', undefined, { host })).status).toBe(404);
    expect((await app.api('POST', `/mcp/${agent.token}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { host, origin: 'https://evil.example' })).status).toBe(404);
  });
});
