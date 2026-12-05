import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleAppRequest, handleWorkspaceOrigin } from '../src/server/app.ts';
import type { Config } from '../src/server/config.ts';
import { Core } from '../src/server/core.ts';
import type { BusEvent } from '../src/server/events.ts';

export interface TestApp {
  core: Core;
  events: BusEvent[];
  /** Calls the Kansei origin the way the browser UI would. */
  api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Calls the workspace origin. */
  page(path: string, init?: RequestInit): Promise<Response>;
  /** Uploads a file to an agent's chat, as the composer does. */
  upload(agentId: string, name: string, content: string | Uint8Array<ArrayBuffer>, type?: string): Promise<Response>;
  mcp(token: string, method: string, params?: unknown): Promise<{ result?: any; error?: any }>;
  close(): void;
}

let nextPort = 39_100 + Math.floor(Math.random() * 500) * 2;

/**
 * A Kansei with its own data folder. It has Kansei Pro, so tests can add as many agents as they need; `free: true`
 * gives the free version instead. Polar is never called: tests of the licence stand in for it. `home` starts it on a
 * data folder made beforehand (an older build's, say), which is removed when it closes.
 */
export async function createTestApp(overrides: Partial<Config> = {}, options: { free?: boolean; home?: string } = {}): Promise<TestApp> {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'kansei-test-'));
  const port = (nextPort += 2);
  const core = new Core({ home, host: '127.0.0.1', port, workspacePort: port + 1, publicUrl: null, workspacePublicUrl: null, mcpPublicUrl: null, updateUrl: null, ...overrides });
  core.licence.transport = async () => { throw new Error('Tests do not call Polar.'); };
  if (!options.free) core.store.setSetting('licence', JSON.stringify({ key: 'TEST-PRO-KEY', activationId: null, email: null, validatedAt: new Date().toISOString() }));
  await core.start();
  const events: BusEvent[] = [];
  core.bus.subscribe((event) => { events.push(event); });

  const api: TestApp['api'] = async (method, path, body, headers = {}) => {
    const request = new Request(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { host: `127.0.0.1:${port}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return (await handleAppRequest(request, core)) ?? new Response('Not found', { status: 404 });
  };
  return {
    core, events, api,
    page: async (path, init) => handleWorkspaceOrigin(
      new Request(`http://127.0.0.1:${port + 1}${path}`, { ...init, headers: { host: `127.0.0.1:${port + 1}`, ...(init?.headers as Record<string, string> | undefined) } }),
      core,
    ),
    upload: async (agentId, name, content, type = '') => {
      const form = new FormData();
      form.append('file', new File([content], name, { type }));
      const request = new Request(`http://127.0.0.1:${port}/api/agents/${agentId}/attachments`, { method: 'POST', headers: { host: `127.0.0.1:${port}` }, body: form });
      return (await handleAppRequest(request, core)) ?? new Response('Not found', { status: 404 });
    },
    mcp: async (token, method, params) => {
      const response = await api('POST', `/mcp/${token}`, { jsonrpc: '2.0', id: 1, method, params });
      return await response.json() as { result?: any; error?: any };
    },
    close: () => { core.stop(); rmSync(home, { recursive: true, force: true }); },
  };
}

/** Waits until `check` returns something truthy. */
export async function until<T>(check: () => T | Promise<T>, timeoutMs = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition.');
    await Bun.sleep(25);
  }
}
