import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { Agent, PublicAgent } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

// An external app's MCP address holds its token: whoever has it can act as that agent, and look at the Workspace if it may.

const PUBLIC = 'https://my-mac.example.ts.net:8800', PUBLIC_WORKSPACE = 'https://my-mac.example.ts.net:8801';
const MCP_PUBLIC = 'https://my-mac.example.ts.net';
const remote = { host: new URL(PUBLIC).host, origin: PUBLIC };

let app: TestApp, muse: Agent, claude: Agent;
async function start(overrides: Parameters<typeof createTestApp>[0] = {}) {
  app?.close();
  app = await createTestApp({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE, mcpPublicUrl: MCP_PUBLIC, ...overrides });
  muse = app.core.store.createAgent({ name: 'Muse', kind: 'mcp', config: { look: true } });
  claude = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
  app.core.store.setSetting('leadAgentId', claude.id);
  app.core.store.addMessage({ agentId: muse.id, role: 'agent', text: 'Hello' });
}
beforeEach(() => start());
afterEach(() => app.close());

function phone() {
  const { id } = app.core.auth.enroll({ publicKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }), label: 'iPhone', platform: 'iOS' });
  return { id, headers: { ...remote, authorization: `Bearer ${app.core.auth.issue(id, 'app').token}` } };
}
type Headers = Record<string, string>;
const callers = (): [string, Headers, boolean][] => {
  const port = app.core.config.port, local = { host: `127.0.0.1:${port}` };
  return [
    ['an unpaired caller at the public address', remote, false],
    ['the same without an Origin', { host: remote.host }, false],
    ['with an agent\'s own token', { ...remote, authorization: `Bearer ${claude.token}` }, false],
    // A proxy that keeps the caller's Host says that it passed the request on.
    ['a Host made up behind Tailscale Serve', { ...local, 'x-forwarded-for': '100.64.0.9', 'x-forwarded-host': `127.0.0.1:${port}`, 'x-forwarded-proto': 'https' }, false],
    ['with its sign-in headers', { ...local, 'tailscale-user-login': 'owner@example.com' }, false],
    ['a Host made up behind another proxy', { host: `localhost:${port}`, forwarded: 'for=100.64.0.9' }, false],
    ['and another', { ...local, via: '2.0 Caddy' }, false],
    ['a paired device', phone().headers, true],
    ['the Mac app on this Mac', local, true],
    ['the web UI on this Mac', { ...local, origin: app.core.appUrl, 'sec-fetch-site': 'same-origin' }, true],
    ['the web UI under localhost', { host: `localhost:${port}` }, true],
  ];
};
const address = () => `${MCP_PUBLIC}/mcp/${muse.token}`;
const agentsOf = async (headers: Headers) => ((await (await app.api('GET', '/api/state', undefined, headers)).json()) as { agents: PublicAgent[] }).agents;

/** What a stream sends while `during` runs. */
async function stream(headers: Headers, during: () => unknown): Promise<string> {
  const response = await app.api('GET', '/api/events', undefined, headers);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  await reader.read();
  await during();
  app.core.bus.emit('end-of-test', {});
  let text = '';
  while (!text.includes('end-of-test')) { const { value, done } = await reader.read(); if (done) break; text += decoder.decode(value); }
  await reader.cancel();
  return text;
}

describe('an external app\'s MCP address', () => {
  test('is in the state for the owner only', async () => {
    for (const [who, headers, owner] of callers()) {
      const shown = (await agentsOf(headers)).find((agent) => agent.id === muse.id)!;
      expect([who, shown.name, shown.mcpUrl]).toEqual([who, 'Muse', owner ? address() : undefined] as never);
    }
  });

  test('is in the event stream for the owner only', async () => {
    for (const [who, headers, owner] of callers()) {
      const told = await stream(headers, () => app.core.announceAgent(muse.id));
      expect([who, told.includes('event: agent.upsert'), told.includes(address())]).toEqual([who, true, owner]);
      expect([who, told.includes(muse.token)]).toEqual([who, owner]);
    }
  });

  test('is not handed to the Workspace page\'s stream, or kept in any event', async () => {
    app.events.length = 0;
    app.core.announceAgent(muse.id);
    expect(app.events.some((event) => event.type === 'agent.upsert')).toBe(true);
    expect(JSON.stringify(app.events)).not.toContain(muse.token);
  });

  test('is in the answer to adding or changing an agent for the owner only', async () => {
    let made = 0;
    for (const [who, headers, owner] of callers()) {
      const added = await (await app.api('POST', '/api/agents', { name: `App ${(made += 1)}`, kind: 'mcp', config: {} }, headers)).json() as { agent: PublicAgent };
      const { token } = app.core.store.agent(added.agent.id)!;
      expect([who, added.agent.mcpUrl]).toEqual([who, owner ? `${MCP_PUBLIC}/mcp/${token}` : undefined] as never);
      const changed = await (await app.api('PATCH', `/api/agents/${muse.id}`, { name: `Muse ${made}` }, headers)).json() as PublicAgent;
      expect([who, changed.mcpUrl]).toEqual([who, owner ? address() : undefined] as never);
    }
  });

  test('a removed device no longer gets it, and its stream ends', async () => {
    const device = phone();
    const response = await app.api('GET', '/api/events', undefined, device.headers);
    const reader = response.body!.getReader();
    await reader.read();
    app.core.auth.revoke(device.id);
    app.core.announceAgent(muse.id);
    expect((await reader.read()).done).toBe(true);
    expect((await app.api('GET', '/api/state', undefined, device.headers)).status).toBe(401);
  });

  test('a Kansei that other devices reach directly gives it to paired devices only', async () => {
    await start({ host: '0.0.0.0' });
    expect((await agentsOf({})).find((agent) => agent.id === muse.id)!.mcpUrl).toBeUndefined();
    expect((await agentsOf(phone().headers)).find((agent) => agent.id === muse.id)!.mcpUrl).toBe(address());
  });
});

test('no other read gives an unpaired caller any agent\'s token', async () => {
  const message = app.core.store.messages(muse.id, 1)[0]!;
  const paths = [
    '/state', '/updates', '/usage', '/network', '/health', '/push', '/licence', '/storage', '/secrets', '/settings', '/agents', '/pairing', '/devices', '/skills',
    '/workspace/history', '/workspace/files', '/workspace/backend', '/workspace/file?path=index.html', '/agents/test',
    ...[muse, claude].flatMap((agent) => ['', '/messages', '/messages?since=0', '/search?q=Hello', '/models', '/runtime', '/look'].map((rest) => `/agents/${agent.id}${rest}`)),
    `/messages/${message.id}`,
  ];
  // Nothing here may run a program, or wait for one.
  const skip = /\/(models|runtime|usage)$/;
  let read = 0;
  for (const path of paths.filter((each) => !skip.test(each))) {
    const response = await app.api('GET', `/api${path}`, undefined, remote);
    const text = await response.text();
    if (response.ok) read += 1;
    for (const { token } of [muse, claude]) expect([path, text.includes(token)]).toEqual([path, false]);
  }
  expect(read).toBeGreaterThan(8);
});
