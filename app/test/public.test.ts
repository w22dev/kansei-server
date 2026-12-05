import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/server/config.ts';
import type { PublicAgent } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

// A private address such as Tailscale's, in front of both Kansei servers.
const PUBLIC = 'https://my-mac.example.ts.net:8800';
const PUBLIC_WORKSPACE = 'https://my-mac.example.ts.net:8801';
const publicHost = new URL(PUBLIC).host;

let app: TestApp;
beforeAll(async () => { app = await createTestApp({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE }); });
afterAll(() => app.close());

const stateFrom = async (headers: Record<string, string>) => {
  const response = await app.api('GET', '/api/state', undefined, headers);
  return { status: response.status, body: response.status === 200 ? await response.json() as { workspace: { url: string } } : null };
};

describe('a public address', () => {
  test('is accepted, and gets the public Workspace address', async () => {
    const remote = await stateFrom({ host: publicHost, origin: PUBLIC });
    expect(remote.status).toBe(200);
    expect(remote.body!.workspace.url).toBe(PUBLIC_WORKSPACE);
    // Local use keeps the local Workspace address.
    expect((await stateFrom({})).body!.workspace.url).toBe(app.core.workspaceUrl);
  });

  test('does not open Kansei to other sites or to Workspace pages', async () => {
    expect((await stateFrom({ host: 'evil.example' })).status).toBe(403);
    expect((await stateFrom({ host: publicHost, origin: 'https://evil.example' })).status).toBe(403);
    expect((await stateFrom({ host: publicHost, origin: PUBLIC_WORKSPACE })).status).toBe(403);
    // The plain-http form of the public host is a different origin.
    expect((await stateFrom({ host: publicHost, origin: `http://${publicHost}` })).status).toBe(403);
  });

  test('serves the Workspace under its public address', async () => {
    expect((await app.page('/', { headers: { host: new URL(PUBLIC_WORKSPACE).host } })).status).toBe(200);
    expect((await app.page('/', { headers: { host: publicHost } })).status).toBe(403);
  });

  test('external apps are given the public MCP address; local agents keep the local one', async () => {
    const response = await app.api('POST', '/api/agents', { name: 'Muse', kind: 'mcp', config: {} });
    const { agent } = await response.json() as { agent: PublicAgent };
    expect(agent.mcpUrl).toStartWith(`${PUBLIC}/mcp/`);
    expect(app.core.mcpUrl(app.core.store.agent(agent.id)!)).toStartWith(`${app.core.appUrl}/mcp/`);
  });
});

describe('public address settings', () => {
  test('need both addresses, on different origins', () => {
    expect(() => loadConfig({ KANSEI_PUBLIC_URL: PUBLIC })).toThrow(/both/);
    expect(() => loadConfig({ KANSEI_PUBLIC_URL: PUBLIC, KANSEI_WORKSPACE_PUBLIC_URL: `${PUBLIC}/` })).toThrow(/differ/);
    expect(() => loadConfig({ KANSEI_PUBLIC_URL: 'my-mac:8800', KANSEI_WORKSPACE_PUBLIC_URL: PUBLIC_WORKSPACE })).toThrow();
    expect(loadConfig({ KANSEI_PUBLIC_URL: `${PUBLIC}/`, KANSEI_WORKSPACE_PUBLIC_URL: PUBLIC_WORKSPACE })).toMatchObject({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
  });
});

describe('Workspace writes under the public address', () => {
  const workspaceHost = new URL(PUBLIC_WORKSPACE).host;
  const localWorkspace = () => `http://127.0.0.1:${app.core.config.workspacePort}`;
  const post = (headers: Record<string, string>) => app.page('/__kansei/error', { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: JSON.stringify({ message: 'remote' }) });

  test('are accepted from the exact public Workspace origin, though Serve forwards them over plain http', async () => {
    const before = app.core.workspace.pageErrors.length;
    expect((await post({ host: workspaceHost, origin: PUBLIC_WORKSPACE })).status).toBe(204);
    expect(app.core.workspace.pageErrors.length).toBe(before + 1);
  });

  test('are refused from any other origin, including Kansei and the Workspace under another address', async () => {
    const before = app.core.workspace.pageErrors.length;
    for (const origin of [PUBLIC, `http://${workspaceHost}`, `${PUBLIC_WORKSPACE}/`, 'https://my-mac.example.ts.net', localWorkspace(), 'https://evil.example', 'null']) {
      expect({ origin, status: (await post({ host: workspaceHost, origin })).status }).toEqual({ origin, status: 403 });
    }
    // The public origin does not count on the local Host, and vice versa.
    expect((await post({ origin: PUBLIC_WORKSPACE })).status).toBe(403);
    expect((await post({ host: workspaceHost, origin: localWorkspace() })).status).toBe(403);
    // Kansei's own host is not a Workspace host at all.
    expect((await post({ host: publicHost, origin: PUBLIC_WORKSPACE })).status).toBe(403);
    expect(app.core.workspace.pageErrors.length).toBe(before);
  });
});
