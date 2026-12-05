import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, type Socket } from 'node:net';
import { handleWorkspaceOrigin } from '../src/server/app.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/**
 * The Workspace's `/api` proxy, served for real so clients can go away mid-request the way a closed tab or frame does.
 * Kansei runs in this test's process, so its proxy shares Bun's 256 fetch connections exactly as in the app. The
 * clients use plain sockets, which do not.
 */
let app: TestApp;
let server: ReturnType<typeof Bun.serve>;
let port: number;

/** A backend with an event stream, a slow reply and a short one, and a count of the requests it is working on. */
const BACKEND = `
  let streams = 0;
  const server = Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1', idleTimeout: 0, fetch: async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/live') {
      streams += 1;
      let timer;
      let open = true;
      const close = () => { if (open) { open = false; streams -= 1; clearInterval(timer); } };
      request.signal.addEventListener('abort', close);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('retry: 1000\\n\\n'));
          timer = setInterval(() => { try { controller.enqueue(new TextEncoder().encode(': ping\\n\\n')); } catch { close(); } }, 200);
        },
        cancel: close,
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/api/slow') {
      await new Promise((done) => { setTimeout(done, 30_000); request.signal.addEventListener('abort', done); });
      return Response.json({ slow: true });
    }
    // Not counting this request itself.
    if (url.pathname === '/api/stats') return Response.json({ streams, pending: server.pendingRequests - 1 });
    return Response.json({ hello: url.pathname });
  } });
  console.log('backend ready');
`;

/** Sends a GET on its own socket and resolves once the response has started (or after `waitMs`). */
function open(path: string, waitMs = 2000): Promise<Socket> {
  return new Promise((resolveSocket) => {
    const socket = connect({ port, host: '127.0.0.1' }, () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    socket.on('error', () => {});
    const timer = setTimeout(() => resolveSocket(socket), waitMs);
    socket.once('data', () => { clearTimeout(timer); resolveSocket(socket); });
  });
}

/** Opens `count` requests, 50 at a time, and drops each once it has started: a page load whose frame is closed. */
async function openAndDrop(path: string, count: number, waitMs?: number): Promise<void> {
  for (let start = 0; start < count; start += 50) {
    const sockets = await Promise.all(Array.from({ length: Math.min(50, count - start) }, () => open(path, waitMs)));
    for (const socket of sockets) socket.destroy();
  }
}

const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(8000) });
const stats = async () => await (await get('/api/stats')).json() as { streams: number; pending: number };

beforeAll(async () => {
  app = await createTestApp();
  port = app.core.config.workspacePort;
  server = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 0, fetch: (request) => handleWorkspaceOrigin(request, app.core) });
  app.core.workspace.write('server.ts', BACKEND);
  await app.core.backend.sync();
  await until(async () => (await app.core.backend.status()).state === 'running');
});
afterAll(async () => {
  await server.stop(true);
  app.close();
});

describe('workspace backend proxy', () => {
  test('frees the backend connection when the client goes away, for streams and plain requests alike', async () => {
    expect(await stats()).toEqual({ streams: 0, pending: 0 });
    // More than the 256 connections Bun's fetch has: before the fix, the proxy kept one per dropped request and the
    // last ones (and every /api request after them) waited for good.
    await openAndDrop('/api/live', 300);
    await openAndDrop('/api/slow', 300, 100); // dropped before the backend has answered
    await openAndDrop('/api/hello', 100);
    await until(async () => JSON.stringify(await stats()) === '{"streams":0,"pending":0}' && app.core.backend.connections === 0);
    expect(await (await get('/api/hello')).json()).toEqual({ hello: '/api/hello' });
  }, 60_000);

  test('a stream the client keeps open still streams', async () => {
    const client = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/live`, { signal: client.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(': ping')) text += decoder.decode((await reader.read()).value);
    expect(app.core.backend.connections).toBe(1);
    client.abort();
    await until(async () => app.core.backend.connections === 0 && (await stats()).streams === 0);
  });

  test('a full pool answers 503 after the bounded wait, logs the count, and recovers', async () => {
    const backend = app.core.backend;
    const saved = { max: backend.maxConnections, wait: backend.maxWaitMs };
    backend.maxConnections = 4;
    backend.maxWaitMs = 300; // 5 s in the app; shortened here so the test is quick
    try {
      const held = await Promise.all(Array.from({ length: 4 }, () => open('/api/live')));
      expect(backend.connections).toBe(4);
      const started = Date.now();
      const busy = await get('/api/hello');
      expect(busy.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(2000); // the 300 ms wait set above, not the app's 5 s
      expect((await busy.json() as { error: string }).error).toContain('all 4 of its connections');
      expect(backend.logs.some((line) => line.includes('backend busy: all 4 of 4 connections in use'))).toBe(true);
      // One waiting request gets the connection a leaving client frees.
      const waiting = get('/api/hello');
      await Bun.sleep(50);
      held[0]!.destroy();
      expect((await waiting).status).toBe(200);
      for (const socket of held) socket.destroy();
      await until(async () => backend.connections === 0 && (await stats()).streams === 0);
      expect((await get('/api/hello')).status).toBe(200);
    } finally {
      backend.maxConnections = saved.max;
      backend.maxWaitMs = saved.wait;
    }
  });
});
