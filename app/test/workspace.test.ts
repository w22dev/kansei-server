import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleWorkspaceOrigin } from '../src/server/app.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

describe('workspace files', () => {
  test('starts with a page, a guide for agents and a first version', async () => {
    const paths = app.core.workspace.tree().map((file) => file.path);
    expect(paths).toContain('index.html');
    expect(paths).toContain('AGENTS.md');
    const log = await app.core.workspace.versions.log();
    expect(log).toHaveLength(1);
    expect(log[0]!.subject).toBe('Start workspace');
  });

  test('refuses paths that leave the workspace or touch version data', () => {
    const { workspace } = app.core;
    expect(() => workspace.read('../kansei.db')).toThrow();
    expect(() => workspace.write('/etc/hosts', 'x')).not.toThrow(); // leading slash is treated as workspace-relative
    expect(existsSync(join(workspace.root, 'etc/hosts'))).toBe(true);
    workspace.remove('etc');
    expect(() => workspace.write('.git/config', 'x')).toThrow();
    expect(() => workspace.write('a/../../escape.txt', 'x')).toThrow();
    symlinkSync('/tmp', join(workspace.root, 'outside'));
    expect(() => workspace.write('outside/escape.txt', 'x')).toThrow();
    expect(existsSync('/tmp/escape.txt')).toBe(false);
    unlinkSync(join(workspace.root, 'outside'));
  });

  test('edits by exact text and rejects ambiguous matches', () => {
    const { workspace } = app.core;
    workspace.write('notes.txt', 'one two one');
    expect(() => workspace.edit('notes.txt', 'one', 'three')).toThrow(/matches 2 places/);
    expect(() => workspace.edit('notes.txt', 'four', 'three')).toThrow(/not found/);
    workspace.edit('notes.txt', 'two', '$& 2');
    expect(workspace.read('notes.txt')).toBe('one $& 2 one');
    workspace.edit('notes.txt', 'one', 'uno', true);
    expect(workspace.read('notes.txt')).toBe('uno $& 2 uno');
    workspace.remove('notes.txt');
  });
});

describe('version history', () => {
  test('commits changes with the author, shows the diff and restores an old version as a new one', async () => {
    const { workspace } = app.core;
    workspace.write('widgets/clock/clock.js', 'export const now = () => new Date();\n');
    const first = await workspace.commit('Claude', 'Add a clock widget');
    expect(first?.author).toBe('Claude');
    expect(first?.files).toEqual([{ status: 'A', path: 'widgets/clock/clock.js' }]);
    expect(await workspace.commit('Claude', 'Nothing changed')).toBeNull();

    workspace.write('widgets/clock/clock.js', 'broken');
    workspace.write('extra.txt', 'added later');
    const second = await workspace.commit('Dots', 'Break the clock');
    expect(await workspace.versions.diff(second!.hash)).toContain('+broken');

    const restored = await workspace.restore(first!.hash);
    expect(restored?.subject).toStartWith(`Restore version ${first!.hash.slice(0, 7)}`);
    expect(workspace.read('widgets/clock/clock.js')).toContain('new Date()');
    expect(existsSync(join(workspace.root, 'extra.txt'))).toBe(false);
    // History only grows: the broken version is still there to go back to.
    const subjects = (await workspace.versions.log()).map((commit) => commit.subject);
    expect(subjects).toContain('Break the clock');
    await expect(workspace.restore('zzzzzzz')).rejects.toThrow();
  });

  test('saves an edit made outside any agent turn as a manual version', async () => {
    const { workspace } = app.core;
    writeFileSync(join(workspace.root, 'manual.txt'), 'typed by hand');
    const commit = await until(async () => {
      const latest = (await workspace.versions.log(1))[0];
      return latest?.subject === 'Manual edit' ? latest : null;
    }, 9000);
    expect(commit.author).toBe('You');
    expect(app.events.some((event) => event.type === 'workspace.changed')).toBe(true);
  }, 12_000);
});

describe('workspace page server', () => {
  test('serves the page with the live-reload helper and hides private files', async () => {
    const index = await app.page('/');
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('/__kansei/live.js');
    expect((await app.page('/styles.css')).headers.get('content-type')).toContain('text/css');
    for (const hidden of ['/.git/config', '/.gitignore', '/data/anything.json', '/server.ts', '/../kansei.db']) {
      expect((await app.page(hidden)).status).toBe(404);
    }
    expect((await app.page('/some/client/route')).status).toBe(200); // falls back to the entry page
    expect((await app.page('/missing.png')).status).toBe(404);
  });

  test('records script errors reported by the page', async () => {
    await app.page('/__kansei/error', { method: 'POST', body: JSON.stringify({ message: 'x is not defined', source: 'app.js:3' }) });
    expect(app.core.workspace.pageErrors.at(-1)).toMatchObject({ message: 'x is not defined', source: 'app.js:3' });
  });

  test('runs server.ts and proxies /api to it', async () => {
    expect((await app.page('/api/hello')).status).toBe(404); // no backend yet
    app.core.workspace.write('server.ts', `
      Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1', fetch: async (request) => {
        const url = new URL(request.url);
        return Response.json({ path: url.pathname, method: request.method, body: request.method === 'POST' ? await request.json() : null, data: process.env.KANSEI_DATA_DIR });
      } });
      console.log('backend ready');
    `);
    await app.core.backend.sync();
    await until(async () => (await app.core.backend.status()).state === 'running');
    const get = await (await app.page('/api/hello?x=1')).json() as { path: string; data: string };
    expect(get.path).toBe('/api/hello');
    expect(get.data).toBe(join(app.core.workspace.root, 'data'));
    const post = await (await app.page('/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'milk' }) })).json() as { body: unknown };
    expect(post.body).toEqual({ title: 'milk' });
    await until(() => app.core.backend.logs.some((line) => line.includes('backend ready')));
    app.core.workspace.remove('server.ts');
    await app.core.backend.sync();
    expect((await app.core.backend.status()).state).toBe('none');
  }, 15_000);
});

describe('workspace writes from other origins', () => {
  // An inert stand-in for the page's backend and the bookkeeping around it, to count what a request reached.
  const reached = { proxy: 0, error: 0 };
  const reset = () => { reached.proxy = reached.error = 0; };
  let restore = () => {};
  beforeAll(() => {
    const { backend, workspace } = app.core;
    const saved = { proxy: backend.proxy, addPageError: workspace.addPageError };
    backend.proxy = async () => { reached.proxy += 1; return new Response('ok'); };
    workspace.addPageError = (error) => { reached.error += 1; saved.addPageError.call(workspace, error); };
    restore = () => {
      backend.proxy = saved.proxy;
      Object.assign(workspace, { addPageError: saved.addPageError });
    };
  });
  afterAll(() => restore());

  const port = () => app.core.config.workspacePort;
  const own = () => `http://127.0.0.1:${port()}`;
  /** A request to the Workspace entry point, as a Request so the test can see whether its body was read. */
  const send = async (path: string, method: string, headers: HeadersInit, body: string | null = '{"title":"x"}') => {
    const request = new Request(`http://127.0.0.1:${port()}${path}`, { method, headers, body });
    const response = await handleWorkspaceOrigin(request, app.core);
    return { status: response.status, bodyUsed: request.bodyUsed };
  };
  const foreign = () => [
    'https://evil.example',
    `http://127.0.0.1:${app.core.config.port}`, // Kansei itself, on the app port
    `http://127.0.0.1:${port() + 7}`, // the same host on another port
    `https://127.0.0.1:${port()}`, // another scheme
    `http://localhost:${port()}`, // another of the Workspace's own addresses, not the one the request came to
    `${own()}/`, // an origin has no path
    `${own()}.evil.example`, // nor does a prefix match count
    'null', '', 'not a url',
  ];

  test('are refused before they reach the page backend', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const origin of foreign()) {
        for (const extra of [{}, { 'sec-fetch-mode': 'cors' }, { 'sec-fetch-mode': 'no-cors', 'content-type': 'application/x-www-form-urlencoded' }, { 'content-type': 'text/plain' }] as Record<string, string>[]) {
          reset();
          const result = await send('/api/items', method, { host: `127.0.0.1:${port()}`, origin, ...extra });
          expect({ method, origin, ...result }).toEqual({ method, origin, status: 403, bodyUsed: false });
          expect(reached).toEqual({ proxy: 0, error: 0 });
        }
      }
    }
  });

  test('a multi-valued Origin is refused, even when one of the values is ours', async () => {
    const headers = new Headers({ host: `127.0.0.1:${port()}` });
    headers.append('origin', own());
    headers.append('origin', 'https://evil.example');
    reset();
    expect(await send('/api/items', 'POST', headers)).toEqual({ status: 403, bodyUsed: false });
    expect(reached.proxy).toBe(0);
  });

  test('error reports from other origins are refused before the body is read', async () => {
    const before = app.core.workspace.pageErrors.length;
    for (const origin of ['null', '', 'not a url', 'https://evil.example', `http://127.0.0.1:${app.core.config.port}`]) {
      reset();
      const result = await send('/__kansei/error', 'POST', { host: `127.0.0.1:${port()}`, origin, 'content-type': 'text/plain;charset=UTF-8' }, JSON.stringify({ message: 'planted' }));
      expect({ origin, ...result }).toEqual({ origin, status: 403, bodyUsed: false });
    }
    expect(app.core.workspace.pageErrors.length).toBe(before);
    expect(reached.error).toBe(0);
  });

  test('an unknown Host is refused, whatever the Origin', async () => {
    for (const origin of [own(), `http://localhost:${port()}`]) {
      expect((await send('/api/items', 'POST', { host: 'evil.example', origin })).status).toBe(403);
    }
    expect(reached.proxy).toBe(0);
  });

  test('forwarded headers do not make another origin trusted', async () => {
    reset();
    const result = await send('/api/items', 'POST', { host: `127.0.0.1:${port()}`, origin: 'https://evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', forwarded: 'host=evil.example;proto=https' });
    expect(result.status).toBe(403);
    expect(reached.proxy).toBe(0);
  });

  test('the page itself, the native app and scripts keep writing', async () => {
    // The page's own fetch: same origin, marked by the browser.
    reset();
    expect((await send('/api/items', 'POST', { host: `127.0.0.1:${port()}`, origin: own(), 'sec-fetch-mode': 'cors', 'content-type': 'application/json' })).status).toBe(200);
    expect(reached.proxy).toBe(1);
    // The page under its other local name, on that name's Host.
    reset();
    expect((await send('/api/items', 'PUT', { host: `localhost:${port()}`, origin: `http://localhost:${port()}`, 'sec-fetch-mode': 'cors' })).status).toBe(200);
    expect(reached.proxy).toBe(1);
    // No Origin at all: an agent's curl or the native app.
    reset();
    expect((await send('/api/items', 'DELETE', { host: `127.0.0.1:${port()}` })).status).toBe(200);
    expect(reached.proxy).toBe(1);
    // The page's real error beacon: same origin, text/plain.
    reset();
    expect((await send('/__kansei/error', 'POST', { host: `127.0.0.1:${port()}`, origin: own(), 'content-type': 'text/plain;charset=UTF-8', 'sec-fetch-mode': 'no-cors' }, JSON.stringify({ message: 'from the page' }))).status).toBe(204);
    expect(app.core.workspace.pageErrors.at(-1)).toMatchObject({ message: 'from the page' });
    // A script's error report without an Origin.
    expect((await send('/__kansei/error', 'POST', { host: `127.0.0.1:${port()}` }, JSON.stringify({ message: 'from a script' }))).status).toBe(204);
    expect(app.core.workspace.pageErrors.at(-1)).toMatchObject({ message: 'from a script' });
  });

  test('reads, preflights, live updates and change catch-up work from any origin, as before', async () => {
    const host = `127.0.0.1:${port()}`;
    const origin = 'https://evil.example';
    reset();
    expect((await send('/api/items', 'GET', { host, origin }, null)).status).toBe(200);
    expect((await send('/api/items', 'HEAD', { host, origin }, null)).status).toBe(200);
    expect((await send('/api/items', 'OPTIONS', { host, origin, 'access-control-request-method': 'POST' }, null)).status).toBe(200);
    expect(reached.proxy).toBe(3); // the widget's backend still decides CORS
    expect((await send('/', 'GET', { host, origin }, null)).status).toBe(200);
    expect((await send('/__kansei/changes', 'GET', { host, origin }, null)).status).toBe(200);
    const events = new AbortController();
    const sse = await handleWorkspaceOrigin(new Request(`http://${host}/__kansei/events`, { headers: { host, origin }, signal: events.signal }), app.core);
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    events.abort();
  });
});
