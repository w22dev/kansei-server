// A Kansei for the Apple app's pairing tests (PairingLiveTests), with a second port where the test plays the owner.
// Its data is a folder of its own, removed when it stops. Run by apple/scripts/test-pairing.sh:
//   bun pairing-server.ts <port>
import { Admin } from '../src/server/admin.ts';
import { handleAppRequest } from '../src/server/app.ts';
import { createTestApp } from './helpers.ts';

const port = Number(process.argv[2]);
if (!port || [8800, 8801, 8810, 8811].includes(port)) throw new Error('Pass a free test port.');
const app = await createTestApp({ publicUrl: `http://localhost:${port}`, workspacePublicUrl: null });
const { core } = app;
const admin = new Admin(core);
let ahead = 0;
core.auth.now = () => Date.now() + ahead;
let redirect = false;
/** The Authorization headers that reached the second port, which must never get one. */
const caught: (string | null)[] = [];

Bun.serve({ hostname: 'localhost', port, idleTimeout: 0, fetch: async (request) => {
  if (redirect && new URL(request.url).pathname === '/api/state') return Response.redirect(`http://localhost:${port + 1}/caught`, 302);
  return await handleAppRequest(request, core) ?? new Response('Not found', { status: 404 });
} });
Bun.serve({ hostname: 'localhost', port: port + 1, fetch: async (request) => {
  if (new URL(request.url).pathname === '/caught') { caught.push(request.headers.get('authorization')); return Response.json({}); }
  const body = await request.json() as Record<string, unknown>;
  try {
    switch (body.op) {
      // What the broker does once the owner confirmed.
      case 'confirm': {
        const prepared = await admin.handle({ op: 'prepare', action: body.action }) as { id: string; digest: string; boot: string };
        return Response.json(await admin.handle({ op: 'commit', authorization: prepared.id, digest: prepared.digest, boot: prepared.boot }));
      }
      case 'advance': ahead += Number(body.ms); return Response.json({});
      case 'redirect': redirect = body.on === true; return Response.json({ caught });
      case 'stop': setTimeout(stop, 50); return Response.json({});
      default: return Response.json(await admin.handle(body));
    }
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'error' }, { status: 400 }); }
} });
const stop = () => { app.close(); process.exit(0); };
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, stop);
console.log(`Pairing test server on ${port} and ${port + 1}`);
