// The whole of look_at_workspace, with the real server and the Mac app's own drawing (WorkspaceLookLiveTests). Run by
// apple/scripts/test-look.sh:
//   bun look-live.ts <port> <folder for the pictures> <command that runs the app's test…>
// Starts a Kansei with a data folder of its own on <port> and the next one (and, for looks, a free port it picks itself),
// lets one external app look as a paired device would, calls the tool as that app, and keeps the pictures. No agent program is run and no model is called. KANSEI_LOOK_WORKSPACE names a folder
// to use as the Workspace instead of the small one made here.
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Auth } from '../src/server/auth.ts';
import { Store } from '../src/server/db.ts';

const [portText, outText, ...command] = process.argv.slice(2);
const port = Number(portText);
if (!port || [8800, 8801, 8809, 8810, 8811].includes(port) || [8800, 8801, 8810, 8811].includes(port + 1)) throw new Error('Pass a free test port.');
if (!outText || !command.length) throw new Error('Pass a folder for the pictures and the command that runs the app.');
const out = resolve(outText);
mkdirSync(out, { recursive: true });
const home = mkdtempSync(join(tmpdir(), 'kansei-look-'));
const done = join(home, 'done');
const origin = `http://127.0.0.1:${port}`;

const root = join(home, 'workspaces', 'main');
const given = process.env.KANSEI_LOOK_WORKSPACE;
if (given) cpSync(given, root, { recursive: true });
else {
  for (const folder of ['widgets/health', 'canvas', 'data']) mkdirSync(join(root, folder), { recursive: true });
  const style = `<style>body { margin: 0; padding: 16px; font: 16px/1.5 system-ui; background: var(--kansei-bg); color: var(--kansei-ink); }
h1 { margin: 0 0 16px; } h2 { font-size: 15px; margin: 0 0 6px; } .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.card, section, iframe { background: var(--kansei-surface); border: 1px solid var(--kansei-line); border-radius: 12px; padding: 12px; box-sizing: border-box; }
iframe { width: 100%; height: 150px; padding: 0; } b { color: var(--kansei-accent); }</style>`;
  // A canvas with the same Health section mounted as itself, renamed, and under a name that says nothing. Every reading is made up.
  writeFileSync(join(root, 'data', 'canvas.json'), JSON.stringify({ frames: [
    { id: 'vitals', title: 'Feeling good', space: 'main', widgets: ['health'], sections: ['health-today-widget'] },
  ] }));
  writeFileSync(join(root, 'canvas', 'frame.html'), `<!doctype html><meta charset="utf-8">${style}<body><section id="health-today-widget"><h2>Mock pulse 67</h2></section></body>`);
  writeFileSync(join(root, 'classic.html'), `<!doctype html><meta charset="utf-8"><title>Classic</title>${style}<body><h1>Classic, all spaces</h1><div class="grid">
<section id="clock-widget" data-space="main">Noon</section><section class="health-widget" id="health-today-widget" data-space="health">Mock steps 4321</section>
<section id="notes-widget" data-space="main">A note</section><section id="health-heart-widget" data-space="main">Mock pulse 67</section></div></body>`);
  writeFileSync(join(root, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Workspace</title>${style}
<body><h1 id="title"></h1><div class="grid"><div class="card" id="data">Loading…</div><div class="card">Size <b id="size"></b>, look <b id="look"></b>, <span id="late">not drawn yet</span></div>
<iframe src="/widgets/health/index.html"></iframe><iframe src="/canvas/frame.html?f=vitals"></iframe>
<iframe src="/canvas/frame.html?f=wellness&widgets=wellness&sections=today-widget"></iframe><iframe src="/classic.html?space=all"></iframe>
<div class="card">Health data, asked for by a script: <b id="direct">…</b></div><div class="card">Another address: <b id="other">…</b>, sign-in: <b id="callback">…</b></div></div>
<script>
const space = new URLSearchParams(location.search).get('space') || 'main';
title.textContent = 'Space: ' + space;
size.textContent = innerWidth + '×' + innerHeight;
look.textContent = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
fetch('/api/write', { method: 'POST', body: 'a look must not do this' });
fetch('/api/data').then((r) => r.json()).then((d) => { data.textContent = 'From the backend: ' + d.text + '. Writes: ' + d.writes + '. Told it is a look: ' + d.look; });
const tried = (path, init) => fetch(path, init).then(async (r) => r.status + ' ' + (await r.text()).slice(0, 24), () => 'blocked');
Promise.all([tried('/api/health'), tried('/api/health/today', { credentials: 'omit' })]).then((all) => { direct.textContent = all.join(' / '); });
tried('http://127.0.0.1:${port + 1}/api/data', { mode: 'no-cors' }).then((said) => { other.textContent = said; });
tried('/api/socials/oauth/mastodon/callback?code=a&state=b').then((said) => { callback.textContent = said; });
requestAnimationFrame(() => setTimeout(() => { late.textContent = 'drawn late'; }, 500));
</script></body>`);
  writeFileSync(join(root, 'widgets', 'health', 'index.html'), '<!doctype html><body style="font:16px system-ui;padding:16px">Mock resting heart rate 51</body>');
  writeFileSync(join(root, 'server.ts'), `let writes = 0; const asked: Record<string, number> = {};
Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch(request) {
  const { pathname } = new URL(request.url);
  if (request.method !== 'GET') { writes += 1; return Response.json({ ok: true }); }
  if (pathname === '/api/counts') return Response.json({ writes, asked });
  asked[pathname] = (asked[pathname] ?? 0) + 1;
  if (pathname.startsWith('/api/health')) return Response.json({ pulse: 'Mock 67' });
  return Response.json({ text: 'hello', writes, look: request.headers.get('x-kansei-look') });
} });`);
}

// The owner's paired device, put in the database as pairing would. Its sessions are short, so each change gets a new one.
const store = new Store(home);
const auth = new Auth(store);
const device = auth.enroll({ publicKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }), label: 'Test device', platform: 'iOS' });

const server = Bun.spawn([process.execPath, 'src/server/index.ts'], {
  cwd: join(import.meta.dir, '..'), stdout: 'inherit', stderr: 'inherit',
  env: { ...process.env, KANSEI_PORT: String(port), KANSEI_WORKSPACE_PORT: String(port + 1), KANSEI_HOME: home, KANSEI_UPDATE_URL: 'off', KANSEI_PUBLIC_URL: '', KANSEI_WORKSPACE_PUBLIC_URL: '', KANSEI_MCP_PUBLIC_URL: '', NODE_ENV: 'production' },
});
let failed = false;
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };
const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${origin}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return await response.json() as any;
};
try {
  for (let tries = 0; ; tries += 1) {
    if (server.exitCode !== null) throw new Error('The throwaway Kansei did not start.');
    if (await fetch(`${origin}/api/state`).then((response) => response.ok, () => false)) break;
    if (tries > 100) throw new Error('The throwaway Kansei did not answer.');
    await Bun.sleep(100);
  }
  const { agent } = await send('POST', '/api/agents', { name: 'Looker', kind: 'mcp', config: {} });
  const mcp = new URL(agent.mcpUrl).pathname;
  const rpc = async (method: string, params?: unknown) => (await send('POST', mcp, { jsonrpc: '2.0', id: 1, method, params })).result;
  const listed = async () => (await rpc('tools/list')).tools.some((tool: { name: string }) => tool.name === 'look_at_workspace');
  const look = async (args: Record<string, unknown> = {}) => rpc('tools/call', { name: 'look_at_workspace', arguments: args });
  const save = (name: string, result: any) => {
    const picture = result.content.find((block: { type: string }) => block.type === 'image');
    check(!result.isError && Boolean(picture), `${name}: ${result.content[0].text}`);
    if (picture) { writeFileSync(join(out, `${name}.png`), Buffer.from(picture.data, 'base64')); console.log(`     ${join(out, `${name}.png`)}`); }
  };
  check(!await listed(), 'the tool is not listed while the setting is off');
  check((await look()).isError === true, 'a call is refused while the setting is off');
  const allow = (access: string) => send('PUT', `/api/agents/${agent.id}/look`, { access }, { authorization: `Bearer ${auth.issue(device.id, 'app').token}` });
  check(Boolean((await send('PATCH', `/api/agents/${agent.id}`, { config: { look: true } })).error) && !await listed(), 'a program on this Mac cannot turn it on');
  check(Boolean((await send('PUT', `/api/agents/${agent.id}/look`, { access: 'health' }, { authorization: `Bearer ${mcp.split('/').pop()}` })).error) && !await listed(), 'nor can the agent with its own credential');
  await allow('workspace');
  check(await listed(), 'the tool is listed once the setting is on');
  check((await look()).content[0].text.includes('Mac app is not open'), 'without the Mac app it says so');

  const app = Bun.spawn(command, { stdout: 'inherit', stderr: 'inherit', env: { ...process.env, TEST_RUNNER_KANSEI_LOOK_TEST_URL: origin, TEST_RUNNER_KANSEI_LOOK_TEST_DONE: done } });
  let first: any;
  for (;;) {
    first = await look();
    if (!first.isError || !first.content[0].text.includes('Mac app is not open')) break;
    if (app.exitCode !== null) throw new Error('The app ended before it drew anything.');
    await Bun.sleep(1000);
  }
  save('default', first);
  await send('PATCH', '/api/settings', { appearance: 'dark', theme: 'ocean' });
  await Bun.sleep(500);
  save('dark-main-1000x700', await look({ space: 'main', width: 1000, height: 700 }));
  save('canvas-all', await look({ space: 'all', width: 1000, height: 900 }));
  save('classic-all', await look({ path: '/classic.html', space: 'all', width: 900, height: 400 }));
  save('health-hidden', await look({ space: 'health', width: 700, height: 500 }));
  const counts = async () => await (await fetch(`http://127.0.0.1:${port + 1}/api/counts`)).json() as { writes: number; asked: Record<string, number> };
  if (!given) {
    const { asked } = await counts();
    check(!Object.keys(asked).some((path) => path.startsWith('/api/health')), 'Health data was never asked of the backend');
    check(!Object.keys(asked).some((path) => path.includes('callback')), 'the Mastodon callback never reached the backend');
    check((asked['/api/data'] ?? 0) > 0, 'what drawing needs did');
  }
  await allow('health');
  save('health-allowed', await look({ space: 'health', width: 900, height: 600 }));
  await allow('off');
  check((await look()).isError === true && !await listed(), 'turned off again, a call is refused and the tool is gone');
  if (!given) check((await counts()).writes === 0, 'the page\'s writes never reached its backend');
  const { messages } = await send('GET', `/api/agents/${agent.id}/messages`);
  console.log(`     its chat says: ${messages.flatMap((message: any) => message.activity).map((step: any) => `${step.label} (${step.detail})`).slice(-7).join('; ')}`);
  writeFileSync(done, '');
  check(await app.exited === 0, 'the app\'s test passed');
} finally {
  if (!existsSync(done)) writeFileSync(done, '');
  store.close();
  server.kill();
  await server.exited;
  rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
