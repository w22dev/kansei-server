import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../src/server/core.ts';
import { mergePaths, pathIn } from '../src/server/login-path.ts';
import { logToFile } from '../src/server/service-log.ts';
import type { NetworkInfo } from '../src/server/network.ts';
import type { PublicAgent } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

const PUBLIC = 'https://my-mac.example.ts.net:8800';
const PUBLIC_WORKSPACE = 'https://my-mac.example.ts.net:8801';
const publicHost = new URL(PUBLIC).host;

let app: TestApp | null = null;
afterEach(() => { app?.close(); app = null; });

describe('addresses for other devices, set in Settings', () => {
  test('take effect at once and can be taken away again', async () => {
    app = await createTestApp();
    const fromOutside = () => app!.api('GET', '/api/state', undefined, { host: publicHost, origin: PUBLIC });
    expect((await fromOutside()).status).toBe(403);

    const saved = await app.api('PUT', '/api/network', { publicUrl: `${PUBLIC}/`, workspacePublicUrl: PUBLIC_WORKSPACE });
    expect(await saved.json() as NetworkInfo).toMatchObject({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE, fixed: false });
    const state = await fromOutside();
    expect(state.status).toBe(200);
    expect((await state.json() as { workspace: { url: string } }).workspace.url).toBe(PUBLIC_WORKSPACE);
    expect((await app.page('/', { headers: { host: new URL(PUBLIC_WORKSPACE).host } })).status).toBe(200);

    expect((await app.api('PUT', '/api/network', { publicUrl: null, workspacePublicUrl: null })).status).toBe(200);
    expect((await fromOutside()).status).toBe(403);
  });

  test('are kept for the next start', async () => {
    const first = await createTestApp();
    const { home, port, workspacePort } = first.core.config;
    await first.api('PUT', '/api/network', { publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
    first.core.stop();
    const again = new Core({ home, host: '127.0.0.1', port, workspacePort, publicUrl: null, workspacePublicUrl: null, mcpPublicUrl: null, updateUrl: null });
    expect(again.config).toMatchObject({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
    again.store.close();
    rmSync(home, { recursive: true, force: true });
  });

  test('must fit together', async () => {
    app = await createTestApp();
    const put = async (body: unknown) => {
      const response = await app!.api('PUT', '/api/network', body);
      return { status: response.status, error: (await response.json() as { error?: string }).error };
    };
    expect(await put({ publicUrl: PUBLIC })).toMatchObject({ status: 400, error: expect.stringMatching(/both/) });
    expect(await put({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC })).toMatchObject({ status: 400, error: expect.stringMatching(/differ/) });
    expect(await put({ publicUrl: 'my-mac:8800', workspacePublicUrl: PUBLIC_WORKSPACE })).toMatchObject({ status: 400 });
    expect((await (await app.api('GET', '/api/network')).json() as NetworkInfo).publicUrl).toBeNull();
  });

  test('can only be changed on the machine Kansei runs on', async () => {
    app = await createTestApp();
    await app.api('PUT', '/api/network', { publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
    const remote = { host: publicHost, origin: PUBLIC };
    expect((await app.api('PUT', '/api/network', { publicUrl: null, workspacePublicUrl: null }, remote)).status).toBe(403);
    // Reading them from another device is fine.
    expect((await app.api('GET', '/api/network', undefined, remote)).status).toBe(200);
  });

  test('cannot replace the ones Kansei was started with', async () => {
    app = await createTestApp({ publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
    expect((await (await app.api('GET', '/api/network')).json() as NetworkInfo).fixed).toBe(true);
    expect((await app.api('PUT', '/api/network', { publicUrl: null, workspacePublicUrl: null })).status).toBe(400);
    expect(app.core.config.publicUrl).toBe(PUBLIC);
  });

  test('move the address external apps are given', async () => {
    app = await createTestApp();
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Muse', kind: 'mcp', config: {} })).json() as { agent: PublicAgent };
    expect(agent.mcpUrl).toStartWith(app.core.appUrl);
    app.events.length = 0;
    await app.api('PUT', '/api/network', { publicUrl: PUBLIC, workspacePublicUrl: PUBLIC_WORKSPACE });
    expect(app.events.some((event) => event.type === 'agent.upsert' && (event.data as PublicAgent).id === agent.id)).toBe(true);
    const { agents } = await (await app.api('GET', '/api/state')).json() as { agents: PublicAgent[] };
    expect(agents[0]?.mcpUrl).toStartWith(`${PUBLIC}/mcp/`);
  });
});

describe('the state', () => {
  test('says whether Kansei runs as the Mac app\'s background server', async () => {
    app = await createTestApp();
    const read = async () => await (await app!.api('GET', '/api/state')).json() as { build: string | null; service: boolean };
    expect(await read()).toMatchObject({ build: null, service: false });
    app.core.service = true;
    expect((await read()).service).toBe(true);
  });
});

describe('the PATH of a Kansei started in the background', () => {
  test('puts the shell\'s folders first and drops repeats', () => {
    expect(mergePaths('/opt/homebrew/bin:/usr/bin', '/usr/bin:/bin', null, '/opt/homebrew/bin')).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    expect(mergePaths(null, '/usr/bin::/bin')).toBe('/usr/bin:/bin');
  });

  test('is read from between the marks, whatever the shell prints around it', () => {
    expect(pathIn('Welcome back!\n__KANSEI_PATH__/a/bin:/b/bin__KANSEI_PATH__\n')).toBe('/a/bin:/b/bin');
    expect(pathIn('zsh: command not found: printf')).toBeNull();
    expect(pathIn('__KANSEI_PATH____KANSEI_PATH__')).toBeNull();
  });
});

describe('the log of a Kansei started in the background', () => {
  test('keeps only the end of a long log', () => {
    const folder = mkdtempSync(join(tmpdir(), 'kansei-log-'));
    const path = join(folder, 'server.log');
    writeFileSync(path, Array.from({ length: 30_000 }, (_, line) => `line ${line} ${'x'.repeat(40)}`).join('\n'));
    const { log, warn, error } = console;
    const listeners = { exception: process.listeners('uncaughtException'), rejection: process.listeners('unhandledRejection') };
    try {
      logToFile(path);
      console.log('started %s', 'again');
    } finally {
      Object.assign(console, { log, warn, error });
      for (const listener of process.listeners('uncaughtException')) if (!listeners.exception.includes(listener)) process.off('uncaughtException', listener);
      for (const listener of process.listeners('unhandledRejection')) if (!listeners.rejection.includes(listener)) process.off('unhandledRejection', listener);
    }
    const text = readFileSync(path, 'utf8');
    expect(text.length).toBeLessThan(210_000);
    expect(text).toStartWith('line ');
    expect(text).toEndWith('started again\n');
    rmSync(folder, { recursive: true, force: true });
  });
});
