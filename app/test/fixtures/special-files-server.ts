/**
 * A throwaway Kansei in a process of its own, served over HTTP, for the test that opening a special file in the
 * Workspace never stalls it: a stalled event loop would stall the test too. Prints its port and Workspace folder.
 */
import { handleAppRequest } from '../../src/server/app.ts';
import { createTestApp } from '../helpers.ts';

const app = await createTestApp();
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (request) => {
    const { pathname, search } = new URL(request.url);
    if (pathname === '/changes') return Response.json(app.core.workspace.lastChange(0));
    const headers = { host: `127.0.0.1:${app.core.config.port}`, 'content-type': 'application/json' };
    const body = request.method === 'POST' ? await request.text() : undefined;
    return (await handleAppRequest(new Request(`http://127.0.0.1:${app.core.config.port}${pathname}${search}`, { method: request.method, headers, body }), app.core))
      ?? new Response('Not found', { status: 404 });
  },
});
console.log(JSON.stringify({ port: server.port, root: app.core.workspace.root, home: app.core.config.home }));
