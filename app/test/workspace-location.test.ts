import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { Admin } from '../src/server/admin.ts';
import { handleAppRequest } from '../src/server/app.ts';
import { machineName } from '../src/server/licence.ts';
import { BROKER_PASSED } from './fixtures/broker-ops.ts';
import { createTestApp, type TestApp } from './helpers.ts';

/**
 * Where the Workspace is kept: said only over the administration channel, which the Mac app's signed broker holds, and
 * never over HTTP, whatever a request looks like. Requests are made here in memory; nothing listens.
 */
describe('the Workspace folder', () => {
  let app: TestApp;
  let root: string;
  let launched: unknown[];
  beforeEach(async () => {
    app = await createTestApp();
    root = app.core.workspace.root;
    launched = [];
    app.core.fileLauncher = async (...call) => { launched.push(call); };
  });
  afterEach(() => app.close());

  const send = (path: string, init: RequestInit = {}, headers: Record<string, string> = {}) => {
    const port = app.core.config.port;
    return handleAppRequest(new Request(`http://127.0.0.1:${port}${path}`, { ...init, headers: { host: `127.0.0.1:${port}`, ...headers } }), app.core);
  };

  /** Requests that look as local as a request can, and ones that look remote or unclear. All are treated alike. */
  const LOOKS: Record<string, Record<string, string>> = {
    'the Mac itself': {},
    'a page of Kansei on the Mac itself': { 'sec-fetch-site': 'same-origin' },
    'another name for this machine': { host: 'localhost' },
    'a proxy on the Mac': { 'x-forwarded-for': '100.64.0.9', 'x-forwarded-host': 'mac.example.test' },
    'a proxy that claims to be the Mac': { 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1;host=127.0.0.1' },
    'another site': { 'sec-fetch-site': 'cross-site' },
    'a client that claims it all': { 'x-kansei-hosting': 'true', 'x-real-ip': '127.0.0.1', 'x-kansei-machine': 'atlas-mini' },
  };

  for (const [name, headers] of Object.entries(LOOKS)) {
    test(`HTTP never says it, nor shows it in Finder: ${name}`, async () => {
      const host: Record<string, string> = headers.host ? { host: `${headers.host}:${app.core.config.port}` } : {};
      const state = await send('/api/state', {}, { ...headers, ...host });
      const text = await state!.text();
      expect(text).not.toContain(root);
      if (state!.ok) {
        const value = JSON.parse(text);
        expect(value.workspace.folder).toBe('');
        expect(value).not.toHaveProperty('hosting');
      }
      for (const [method, path] of [['GET', '/api/workspace/location'], ['POST', '/api/workspace/reveal'], ['POST', '/api/workspace.location']] as const) {
        const answer = await send(path, { method, ...(method === 'POST' ? { body: JSON.stringify({ path: root, op: 'workspace.location' }) } : {}) }, { ...headers, ...host, 'content-type': 'application/json' });
        expect(answer?.ok ?? false).toBe(false);
        expect(await answer?.text() ?? '').not.toContain(root);
      }
      expect(launched).toEqual([]);
    });
  }

  test('a paired device is not told', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const publicKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    const device = app.core.auth.enroll({ publicKey, label: 'iPhone', platform: 'iOS' });
    const { token } = app.core.auth.issue(device.id, 'app');
    const state = await send('/api/state', {}, { authorization: `Bearer ${token}` });
    expect(state!.status).toBe(200);
    expect(await state!.text()).not.toContain(root);
  });

  test('the administration channel says it, from the server alone', async () => {
    const admin = new Admin(app.core);
    const answer = { instanceId: app.core.auth.instanceId, origin: `http://127.0.0.1:${app.core.config.port}`, folder: root, mac: machineName() };
    expect(await admin.handle({ op: 'workspace.location' })).toEqual(answer);
    // Nothing a request adds changes what it is about.
    expect(await admin.handle({ op: 'workspace.location', path: '/etc', folder: '/etc', origin: 'http://127.0.0.1:1' })).toEqual(answer);
    // It only says; it opens nothing.
    expect(launched).toEqual([]);
  });

  test('a server that does not listen on this Mac\'s own address has no origin to compare', async () => {
    const admin = new Admin(app.core);
    for (const host of ['0.0.0.0', '::', '100.64.0.7', 'localhost']) {
      (app.core.config as { host: string }).host = host;
      expect(await admin.handle({ op: 'workspace.location' })).toMatchObject({ origin: null });
    }
  });

  test('a folder that is gone is refused without its path', async () => {
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);
    const failed = await new Admin(app.core).handle({ op: 'workspace.location' }).catch((error: Error) => error.message);
    expect(failed).toBe('The Workspace folder was not found.');
  });

  test('the broker passes the request on, and the app offers it nowhere else', async () => {
    // The broker's list is checked against the native source in test-native/broker-protocol.test.ts.
    expect(BROKER_PASSED).toContain('workspace.location');
    for (const op of ['prepare', 'commit', 'abandon']) expect(BROKER_PASSED).not.toContain(op);
    const admin = new Admin(app.core);
    for (const op of BROKER_PASSED) {
      const failed = await admin.handle({ op }).then(() => null, (error: Error) => error.message);
      expect(failed).not.toBe('Unknown request.');
    }
  });
});
