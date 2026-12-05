import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openaiAdapter } from '../src/server/adapters/openai.ts';
import { describeTool, LOOK_STEP } from '../src/server/adapters/util.ts';
import type { RunInput } from '../src/server/adapters/types.ts';
import { systemPrompt } from '../src/server/context.ts';
import type { BusEvent } from '../src/server/events.ts';
import { Admin } from '../src/server/admin.ts';
import { handleAppRequest, handleLookOrigin } from '../src/server/app.ts';
import { LOOKS_PER_MINUTE, namesHealth, signsIn, withoutHealth } from '../src/server/looks.ts';
import { toolsFor } from '../src/server/tools.ts';
import type { LookAccess, PublicAgent } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
const LOOKS = 'http://127.0.0.1:50123';
beforeAll(async () => { app = await createTestApp(); app.core.looks.origin = LOOKS; });
/** Calls the looks' own address. */
const lookPage = (path: string, init: RequestInit = {}) => handleLookOrigin(new Request(`${LOOKS}${path}`, { ...init, headers: { host: new URL(LOOKS).host, ...(init.headers as Record<string, string> | undefined) } }), app.core);
afterAll(() => { app.close(); });

interface LookEvent { renderer: string; id: string; start: string; path?: string; space?: string; width?: number; height?: number }

/** A PNG's header, as much of one as the server reads. */
function png(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}

/** External apps, so Kansei runs no program and calls no model. */
let made = 0;
async function agent(config: { look?: boolean; lookHealth?: boolean } = {}): Promise<{ id: string; token: string; config: PublicAgent['config'] }> {
  const response = await app.api('POST', '/api/agents', { name: `Agent ${(made += 1)}`, kind: 'mcp', config: {} });
  const body = await response.json() as { agent: PublicAgent };
  if (config.look) set(body.agent.id, config);
  return { id: body.agent.id, token: app.core.store.agent(body.agent.id)!.token, config: body.agent.config };
}
/** As the owner's own change does, once it is known to be theirs. */
const set = (id: string, config: { look?: boolean; lookHealth?: boolean }) => app.core.setLook(id, !config.look ? 'off' : config.lookHealth ? 'health' : 'workspace');
/** A paired device, and its session. */
function device(audience: 'app' | 'workspace' = 'app') {
  const publicKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const { id } = app.core.auth.enroll({ publicKey, label: 'iPhone', platform: 'iOS' });
  return { id, headers: { authorization: `Bearer ${app.core.auth.issue(id, audience).token}` } };
}
const configOf = (id: string) => app.core.store.agent(id)!.config;
const toolNames = async (token: string) => ((await app.mcp(token, 'tools/list')).result.tools as { name: string }[]).map((tool) => tool.name);
async function look(token: string, args: Record<string, unknown> = {}) {
  const { result } = await app.mcp(token, 'tools/call', { name: 'look_at_workspace', arguments: args });
  return result as { isError: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] };
}
const textOf = (result: { content: { text?: string }[] }) => result.content[0]!.text!;

/** Opens the look's page as the Mac app's web view does, and returns the cookie and where it was sent. */
async function open(event: LookEvent, query = '') {
  const response = await lookPage(`${event.start.slice(LOOKS.length)}${query}`);
  return { status: response.status, to: response.headers.get('location') ?? '', cookie: (response.headers.get('set-cookie') ?? '').split(';')[0]! };
}

/** Stands in for the Mac app: draws each look with `draw` until stopped. */
function macApp(draw: (event: LookEvent) => Promise<Record<string, unknown> | null>): { seen: LookEvent[]; stop(): void } {
  const seen: LookEvent[] = [];
  const renderer = app.core.looks.connect();
  const unsubscribe = app.core.bus.subscribe((event: BusEvent) => {
    const data = event.data as LookEvent;
    if (event.type !== 'workspace.look' || data.renderer !== renderer.id) return;
    seen.push(data);
    void draw(data).then((body) => (body ? app.api('POST', `/api/workspace/looks/${data.id}`, body) : null));
  });
  return { seen, stop: () => { unsubscribe(); renderer.close(); } };
}
/** Opens the page, as an honest Mac app does, then sends a picture of the size asked for. */
const drawn = async (event: LookEvent) => {
  const query = new URLSearchParams();
  if (event.path) query.set('path', event.path);
  if (event.space) query.set('space', event.space);
  const { to, cookie } = await open(event, `?${query}`);
  await lookPage(to, { headers: { cookie, accept: 'text/html' } });
  return { png: png(event.width ?? 1280, event.height ?? 800), appearance: 'dark' };
};

describe('the setting', () => {
  test('is off for a new agent, and kept when other settings are saved', async () => {
    const one = await agent();
    expect(one.config.look).toBeUndefined();
    set(one.id, { look: true, lookHealth: true });
    const saved = await (await app.api('PATCH', `/api/agents/${one.id}`, { name: 'Renamed', config: { webhookUrl: 'https://example.com/hook' } })).json() as PublicAgent;
    expect(saved.config).toMatchObject({ look: true, lookHealth: true });
    // As it is now is not a change.
    expect((await app.api('PATCH', `/api/agents/${one.id}`, { config: { look: true, lookHealth: true } })).status).toBe(200);
    set(one.id, {});
    expect(configOf(one.id)).not.toHaveProperty('look');
    expect(configOf(one.id)).not.toHaveProperty('lookHealth');
  });

  test('decides whether the tool is listed and the instructions mention it', async () => {
    const one = await agent();
    expect(await toolNames(one.token)).not.toContain('look_at_workspace');
    expect(systemPrompt(app.core, app.core.store.agent(one.id)!)).not.toContain('look_at_workspace');
    set(one.id, { look: true });
    expect(await toolNames(one.token)).toContain('look_at_workspace');
    expect(systemPrompt(app.core, app.core.store.agent(one.id)!)).toContain('Health is hidden in it.');
    set(one.id, {});
    expect(await toolNames(one.token)).not.toContain('look_at_workspace');
  });

  test('is read afresh for each call, also by tools made while it was on', async () => {
    const one = await agent({ look: true });
    const tools = toolsFor(app.core, app.core.store.agent(one.id)!, { fileTools: false });
    const mac = macApp(drawn);
    expect((await tools.call('look_at_workspace', {})).isError).toBe(false);
    set(one.id, {});
    expect(await tools.call('look_at_workspace', {})).toMatchObject({ isError: true, text: expect.stringContaining('has not let you see the Workspace') });
    expect(mac.seen).toHaveLength(1);
    mac.stop();
    expect(textOf(await look(one.token))).toContain('has not let you see the Workspace');
  });

  test('turned off while the picture is drawn, the picture is not given', async () => {
    const one = await agent({ look: true });
    const mac = macApp(async (event) => { const answer = await drawn(event); set(one.id, {}); return answer; });
    const result = await look(one.token);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    mac.stop();

    const two = await agent({ look: true, lookHealth: true });
    const other = macApp(async (event) => { const answer = await drawn(event); set(two.id, { look: true }); return answer; });
    expect((await look(two.token)).isError).toBe(true);
    other.stop();
  });
});

describe('who may change it', () => {
  const put = (id: string, access: unknown, headers: Record<string, string> = {}) => app.api('PUT', `/api/agents/${id}/look`, { access }, headers);

  test('not a program on this Mac, nor a browser, that is not signed in', async () => {
    const one = await agent();
    for (const headers of [{}, { origin: app.core.appUrl, 'sec-fetch-site': 'same-origin' }] as Record<string, string>[]) {
      for (const config of [{ look: true }, { look: 'yes' }, { look: null }, { lookHealth: true }, { look: true, lookHealth: true }]) {
        expect([config, (await app.api('PATCH', `/api/agents/${one.id}`, { config }, headers)).status]).toEqual([config, 403]);
      }
      expect((await app.api('POST', '/api/agents', { name: `No ${(made += 1)}`, kind: 'mcp', config: { look: true } }, headers)).status).toBe(403);
      expect((await app.api('POST', '/api/agents/test', { kind: 'mcp', config: { look: true } }, headers)).status).toBe(403);
      for (const access of ['workspace', 'health', 'off']) expect((await put(one.id, access, headers)).status).toBe(403);
    }
    expect(configOf(one.id).look).toBeUndefined();
    // Nor turn it off, or take Health away.
    set(one.id, { look: true, lookHealth: true });
    for (const config of [{ look: false }, { lookHealth: false }]) expect((await app.api('PATCH', `/api/agents/${one.id}`, { config })).status).toBe(403);
    expect(configOf(one.id)).toMatchObject({ look: true, lookHealth: true });
  });

  test('not an agent with its own credential, in any place', async () => {
    const one = await agent();
    for (const headers of [{ authorization: `Bearer ${one.token}` }, { authorization: one.token }, { 'x-kansei-agent': one.token }] as Record<string, string>[]) {
      for (const access of ['workspace', 'health']) expect((await put(one.id, access, headers)).status).toBe(403);
      expect((await app.api('PATCH', `/api/agents/${one.id}`, { config: { look: true } }, headers)).status).toBe(403);
    }
    const forged = await put(one.id, 'workspace', { authorization: `Bearer kss_${one.token}` });
    expect(forged.status).toBe(401);
    for (const tool of await toolNames(one.token)) expect(tool).not.toMatch(/agent_settings|update_agent|allow_look/);
    await app.mcp(one.token, 'tools/call', { name: 'set_appearance', arguments: { look: true, lookHealth: true } });
    expect(configOf(one.id).look).toBeUndefined();
  });

  test('a paired device, while it is paired', async () => {
    const one = await agent();
    const phone = device();
    const steps: [LookAccess, object][] = [['workspace', { look: true }], ['health', { look: true, lookHealth: true }], ['off', {}]];
    for (const [access, expected] of steps) {
      expect((await put(one.id, access, phone.headers)).status).toBe(200);
      expect(configOf(one.id)).toEqual(expected);
    }
    for (const access of ['everything', true, null]) expect((await put(one.id, access, phone.headers)).status).toBe(400);
    expect((await put('nobody', 'workspace', phone.headers)).status).toBe(404);
    // Its session for Workspace pages is not one for this.
    expect((await put(one.id, 'workspace', device('workspace').headers)).status).toBe(401);
    app.core.auth.revoke(phone.id);
    expect((await put(one.id, 'workspace', phone.headers)).status).toBe(401);
    expect(configOf(one.id).look).toBeUndefined();
  });

  test('a device removed, or a setting changed, while a request is on its way gets nothing through', async () => {
    const one = await agent({ look: true });
    const phone = device();
    const port = new URL(app.core.appUrl).port;
    /** A request whose body comes only after `meanwhile`. */
    const slow = async (method: string, path: string, body: object, headers: Record<string, string>, meanwhile: () => void) => {
      const stream = new ReadableStream({ async pull(controller) { await Bun.sleep(30); meanwhile(); controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close(); } }, { highWaterMark: 0 });
      return (await handleAppRequest(new Request(`${app.core.appUrl}${path}`, { method, body: stream, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }), app.core))!;
    };
    expect((await slow('PUT', `/api/agents/${one.id}/look`, { access: 'health' }, phone.headers, () => { app.core.auth.revoke(phone.id); })).status).toBe(403);
    expect(configOf(one.id).lookHealth).toBeUndefined();
    await slow('PATCH', `/api/agents/${one.id}`, { config: {} }, {}, () => { set(one.id, {}); });
    expect(configOf(one.id).look).toBeUndefined();
  });

  test('the owner at the Mac, who confirms exactly that', async () => {
    const one = await agent();
    const admin = new Admin(app.core);
    const name = app.core.store.agent(one.id)!.name;
    const prepare = (access: string) => admin.handle({ op: 'prepare', action: { type: 'agent.look', agentId: one.id, access } }) as Promise<{ id: string; digest: string; boot: string; summary: string }>;
    const commit = (given: { id: string; digest: string; boot: string }) => admin.handle({ op: 'commit', authorization: given.id, digest: given.digest, boot: given.boot });
    const first = await prepare('workspace');
    expect(first.summary).toBe(`let “${name}” see your Workspace, without Health`);
    expect(configOf(one.id).look).toBeUndefined();
    await commit(first);
    expect(configOf(one.id)).toEqual({ look: true });
    await expect(commit(first)).rejects.toThrow(/already used/);
    expect((await prepare('off')).summary).toBe(`stop “${name}” from seeing your Workspace`);
    const health = await prepare('health');
    expect(health.summary).toBe(`let “${name}” see your Workspace, including Health`);
    // Another name, or another setting, than the one that was confirmed.
    app.core.store.updateAgent(one.id, { name: `Other ${made}` });
    await expect(commit(health)).rejects.toThrow(/changed while you were confirming/);
    await expect(prepare('everything')).rejects.toThrow('Unknown action');
    // There is no way to it without being asked.
    await expect(admin.handle({ op: 'agent.look', agentId: one.id, access: 'health' })).rejects.toThrow('Unknown request');
    expect(configOf(one.id)).toEqual({ look: true });
  });
});

describe('a look', () => {
  test('returns the picture and one line about it, and shows in the chat', async () => {
    const one = await agent({ look: true });
    const mac = macApp(drawn);
    const result = await look(one.token, { space: 'plans', width: 900, height: 700 });
    expect(result.isError).toBe(false);
    expect(result.content[1]).toEqual({ type: 'image', data: png(900, 700), mimeType: 'image/png' });
    expect(textOf(result)).toBe(`${app.core.workspaceUrl}/?space=plans&stub=1, 900×700, mono theme, dark.`);
    expect(textOf(result)).not.toContain('\n');
    expect(mac.seen[0]).toMatchObject({ space: 'plans', width: 900, height: 700 });
    await look(one.token, { path: '/classic.html' });
    mac.stop();
    await look(one.token);

    // One reply of its own holds the steps of an external app, which has no turn running.
    const messages = app.core.store.messages(one.id, 10);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.activity).toEqual([
      { label: LOOK_STEP, detail: 'plans space, 900×700' },
      { label: LOOK_STEP, detail: '/classic.html, 1280×800' },
      { label: 'Tried to look at the Workspace', detail: expect.stringContaining('the Kansei Mac app is not open') },
    ]);
  });

  test('says so when the Mac app is not open, draws nothing in time, closes, or fails', async () => {
    const one = await agent({ look: true });
    expect(textOf(await look(one.token))).toContain('the Kansei Mac app is not open on the Mac Kansei runs on');

    app.core.looks.timeoutMs = 60;
    const slow = macApp(async () => null);
    expect(textOf(await look(one.token))).toContain('did not draw the Workspace in time');
    app.core.looks.timeoutMs = 45_000;
    // The app hears that it can drop it, and an answer that comes after is refused.
    expect(app.events.some((event) => event.type === 'workspace.look.end' && (event.data as LookEvent).id === slow.seen[0]!.id)).toBe(true);
    expect((await app.api('POST', `/api/workspace/looks/${slow.seen[0]!.id}`, { png: png(1, 1) })).status).toBe(404);
    const pending = look(one.token);
    await until(() => slow.seen.length === 2);
    slow.stop();
    expect(textOf(await pending)).toContain('closed before it could draw');

    const failing = macApp(async () => ({ error: 'The page took too long to load.' }));
    expect(textOf(await look(one.token))).toBe('The Workspace could not be drawn: The page took too long to load.');
    failing.stop();
    const broken = macApp(async (event) => { await drawn(event); return { png: 'bm90IGEgcGljdHVyZQ==' }; });
    expect(textOf(await look(one.token))).toContain('did not send a picture');
    broken.stop();
    // A page that did not go through the guard is not trusted.
    const unguarded = macApp(async () => ({ png: png(1280, 800) }));
    expect(textOf(await look(one.token))).toBe('The Workspace page did not load.');
    unguarded.stop();
  });

  test('checks its arguments before anything is drawn', async () => {
    const one = await agent({ look: true });
    const mac = macApp(drawn);
    const bad: [Record<string, unknown>, string][] = [
      [{ space: 'a b' }, '"space"'], [{ space: 7 }, '"space"'], [{ space: '../x' }, '"space"'],
      [{ path: 'classic.html' }, '"path"'], [{ path: '//evil.example/x' }, '"path"'], [{ path: '/\\evil.example' }, '"path"'],
      [{ path: '/api/board' }, '"path"'], [{ path: '/x/../api/board' }, '"path"'], [{ path: '/%61pi/board' }, '"path"'], [{ path: '/__kansei/live.js' }, '"path"'],
      [{ path: `/${'x'.repeat(600)}` }, '"path"'], [{ path: 3 }, '"path"'],
      [{ width: 100 }, '"width"'], [{ width: 5000 }, '"width"'], [{ width: 800.5 }, '"width"'], [{ width: '800' }, '"width"'],
      [{ height: 10 }, '"height"'], [{ height: 99_999 }, '"height"'],
    ];
    for (const [args, named] of bad) {
      const result = await look(one.token, args);
      expect([args, result.isError, textOf(result).includes(named)]).toEqual([args, true, true]);
    }
    expect(mac.seen).toHaveLength(0);
    // None of those counted towards the limit.
    expect((await look(one.token, { path: '/classic.html?x=1', width: 320, height: 2000 })).isError).toBe(false);
    mac.stop();
  });

  test('is limited to six a minute for each agent', async () => {
    const one = await agent({ look: true });
    const two = await agent({ look: true });
    const mac = macApp(drawn);
    let now = 1_000_000;
    app.core.looks.now = () => now;
    for (let count = 0; count < LOOKS_PER_MINUTE; count += 1) { expect((await look(one.token)).isError).toBe(false); now += 1000; }
    const refused = await look(one.token);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toBe('You can look at the Workspace 6 times a minute. Try again in 54 seconds.');
    expect(mac.seen).toHaveLength(LOOKS_PER_MINUTE);
    expect((await look(two.token)).isError).toBe(false);
    now += 54_001;
    expect((await look(one.token)).isError).toBe(false);
    app.core.looks.now = Date.now;
    mac.stop();
  });
});

describe('the page that is drawn', () => {
  /** Starts a look and gives its event and cookie to `check` while it waits. */
  async function during(config: { lookHealth?: boolean }, check: (get: (path: string, init?: RequestInit) => Promise<Response>, event: LookEvent, opened: Awaited<ReturnType<typeof open>>) => Promise<void>, query = '') {
    const one = await agent({ look: true, ...config });
    const mac = macApp(async (event) => {
      const opened = await open(event, query);
      const get = (path: string, init: RequestInit = {}) => lookPage(path, { ...init, headers: { cookie: opened.cookie, ...(init.headers as Record<string, string> | undefined) } });
      try { await check(get, event, opened); } catch (error) { failure = error; }
      await get('/');
      return { png: png(1280, 800), appearance: 'light' };
    });
    let failure: unknown = null;
    const result = await look(one.token);
    mac.stop();
    if (failure) throw failure;
    return result;
  }
  const html = { accept: 'text/html,application/xhtml+xml' };

  test('opens with ?stub=1 and a cookie that only this page has', async () => {
    let cookie = '';
    await during({}, async (get, event, opened) => {
      expect(opened.status).toBe(303);
      expect(opened.to).toBe('/classic.html?x=1&space=plans&stub=1#top');
      cookie = opened.cookie;
      expect((await get('/')).status).toBe(200);
      expect((await open({ ...event, start: `${LOOKS}/__kansei/look/abc123` })).status).toBe(403);
      // An address the app should not have sent falls back to the start page.
      expect((await open(event, `?path=${encodeURIComponent('/api/board')}&space=${encodeURIComponent('a b')}`)).to).toBe('/?stub=1');
    }, `?path=${encodeURIComponent('/classic.html?x=1#top')}&space=plans`);
    // Over: the page can read nothing more, guarded or not.
    expect((await lookPage('/', { headers: { cookie } })).status).toBe(403);
    expect((await app.page('/')).status).toBe(200);
    // Nothing but a look is answered there, also when the page leaves its cookie out (`credentials: 'omit'`).
    for (const path of ['/', '/api/board', '/api/health', '/__kansei/live.js']) expect((await lookPage(path)).status).toBe(403);
    expect((await lookPage('/', { headers: { host: 'evil.example' } })).status).toBe(403);
    // And the Workspace's own address has no way in to a look.
    expect((await app.page('/__kansei/look/abc123')).headers.get('set-cookie')).toBeNull();
  });

  test('changes nothing: writes and error reports are answered and dropped', async () => {
    const errors = app.core.workspace.pageErrors.length;
    await during({}, async (get) => {
      for (const [method, path] of [['POST', '/api/board'], ['PUT', '/api/canvas/layouts/main'], ['DELETE', '/api/todos/1'], ['PATCH', '/api/x'], ['POST', '/__kansei/error']] as const) {
        const response = await get(path, { method, body: JSON.stringify({ message: 'from the look' }) });
        expect(await response.json()).toEqual({ ok: true, stubbed: true });
      }
    });
    expect(app.core.workspace.pageErrors).toHaveLength(errors);
  });

  test('sends the page\'s backend reads, without the cookie', async () => {
    const backend = app.core.backend;
    const real = backend.proxy.bind(backend);
    const reached: { method: string; path: string; cookie: string | null; look: string | null }[] = [];
    backend.proxy = async (request) => {
      reached.push({ method: request.method, path: new URL(request.url).pathname, cookie: request.headers.get('cookie'), look: request.headers.get('x-kansei-look') });
      return Response.json({ ok: 1 }, { headers: { 'set-cookie': 'kansei_look=; Max-Age=0' } });
    };
    await during({}, async (get) => {
      expect(await (await get('/api/board', { headers: { 'x-kansei-look': 'spoofed' } })).json()).toEqual({ ok: 1 });
      await get('/api/board', { method: 'POST', body: '{}' });
      expect((await get('/api/health')).status).toBe(403);
    });
    await during({ lookHealth: true }, async (get) => { expect(await (await get('/api/health')).json()).toEqual({ ok: 1 }); });
    backend.proxy = real;
    expect(reached).toEqual([{ method: 'GET', path: '/api/board', cookie: null, look: '1' }, { method: 'GET', path: '/api/health', cookie: null, look: '1' }]);
  });

  test('hides Health behind a placeholder unless the agent may see it', async () => {
    writeFileSync(join(app.core.workspace.root, 'index.html'), '<!doctype html><title>Start</title><body>Resting heart rate 51</body>');
    const addresses = ['/?space=health&stub=1', '/canvas/frame.html?f=x&widgets=health&sections=health-today-widget', '/widgets/health/index.html', '/?space=%68ealth', '/WIDGETS/Health/', '/x?to=%252Fwidgets%252Fhealth'];
    const hidden = await during({}, async (get) => {
      for (const address of addresses) {
        const page = await (await get(address, { headers: html })).text();
        expect([address, page.includes('Health is private'), page.includes('Resting heart rate')]).toEqual([address, true, false]);
      }
      const data = await get('/widgets/health/health.js');
      expect(data.status).toBe(403);
      expect(await (await get('/?space=main', { headers: html })).text()).toContain('Resting heart rate');
    });
    expect(textOf(hidden)).toContain('Health is hidden: the owner has not let you see it.');
    const shown = await during({ lookHealth: true }, async (get) => {
      expect(await (await get('/?space=health&stub=1', { headers: html })).text()).toContain('Resting heart rate 51');
    });
    expect(textOf(shown)).not.toContain('hidden');
    expect(namesHealth(new URL('http://x/healthy-recipes'))).toBe(false);
    expect(namesHealth(new URL('http://x/?space=main'))).toBe(false);
  });

  /** A Workspace like the owner's: a classic page with every section, and a canvas that mounts them in frames. All readings are made up. */
  function composed() {
    const root = app.core.workspace.root;
    for (const folder of ['canvas', 'data', 'widgets/health', 'wellness']) mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, 'classic.html'), `<!doctype html><head><link id="health-css" rel="stylesheet" href="widgets/health/health.css"></head><main id="widgets">
      <section class="widget" id="clock-widget" data-space="main">Noon</section>
      <section class="widget health-widget" id="health-today-widget" data-space="health"><h2>Steps</h2><b>READING 4321</b></section>
      <section class="widget" id="wellness-widget" data-space="main">READING 67</section>
      <section class="widget" id="other" data-space="main Health">READING 68</section>
      <script type="application/json" id="health-data">{"pulse":"READING 69"}</script></main>`);
    writeFileSync(join(root, 'canvas', 'frame.html'), '<!doctype html><section id="health-today-widget"><h1>READING 4321</h1></section><p>Frame</p>');
    writeFileSync(join(root, 'wellness', 'page.html'), '<!doctype html><p>READING 70</p>');
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Start</title><body>Canvas</body>');
    writeFileSync(join(root, 'data', 'canvas.json'), JSON.stringify({ frames: [
      { id: 'clock', title: 'Clock', space: 'main', widgets: ['clock'], sections: ['clock-widget'] },
      // Renamed, and moved to another space.
      { id: 'vitals', title: 'Feeling good', space: 'main', widgets: ['notes', 'health'], sections: ['wellness-widget'] },
      { id: 'own', title: 'Own page', space: 'board', widgets: ['health'], page: '/wellness/page.html' },
      null, 'odd', { id: 7, widgets: 'health' },
    ] }));
  }

  test('finds Health by its widget and sections, whatever it is called and wherever it is', async () => {
    composed();
    const hidden = await during({}, async (get) => {
      for (const address of [
        // A frame of the canvas, in any space: renamed, with a page of its own, or asked for by its sections.
        '/canvas/frame.html?f=vitals', '/canvas/frame.html?f=own', '/canvas/frame.html?f=x&widgets=clock,health&sections=clock-widget',
        '/canvas/frame.html?f=x&widgets=widgets%2FHealth%2F', '/canvas/frame.html?f=x&widgets=notes&sections=wellness-widget', '/wellness/page.html?f=own',
        '/canvas/frame.html?f=x&widgets=notes&sections=health_today',
      ]) {
        const text = await (await get(address, { headers: html })).text();
        expect([address, text.includes('Health is private'), text.includes('READING')]).toEqual([address, true, false]);
      }
      // QA's alternate mount: nothing in the address says Health, but the section in the page does.
      const mount = await (await get('/canvas/frame.html?f=wellness&widgets=wellness&sections=today-widget', { headers: html })).text();
      expect([mount.includes('Health is private'), mount.includes('READING'), mount.includes('Frame')]).toEqual([true, false, true]);
      // The classic page in All, opened or fetched by a script (as a frame does).
      for (const headers of [html, {} as Record<string, string>]) {
        const classic = await (await get('/classic.html?space=all&stub=1', { headers })).text();
        expect([classic.includes('Health is private'), classic.includes('READING'), classic.includes('Noon')]).toEqual([true, false, true]);
      }
      // The canvas itself in All is drawn.
      expect(await (await get('/?space=all&stub=1', { headers: html })).text()).toContain('Canvas');
      expect((await get('/widgets/health/health.js')).status).toBe(403);
    });
    expect(textOf(hidden)).toContain('Health is hidden');
    const shown = await during({ lookHealth: true }, async (get) => {
      for (const address of ['/canvas/frame.html?f=vitals', '/wellness/page.html?f=own', '/classic.html?space=all']) expect(await (await get(address, { headers: html })).text()).toContain('READING');
    });
    expect(textOf(shown)).not.toContain('hidden');
  });

  test('leaves the rest of a page as it was', () => {
    const marks = { frames: new Set<string>(), pages: new Set<string>(), sections: new Set<string>() };
    const page = '<!doctype html><link id="health" href="x"><section id="healthy" class="a">Soup</section><input id="q">';
    expect(withoutHealth(page, marks)).toEqual({ html: page, hid: false });
    expect(withoutHealth('<img id="health-chart" src="data:,x"><p>Rest</p>', marks)).toEqual({ html: '<p>Rest</p>', hid: true });
  });

  test('refuses the Health data itself to any page and any kind of request', async () => {
    const backend = app.core.backend;
    const real = backend.proxy.bind(backend);
    const reached: string[] = [];
    backend.proxy = async (request) => { reached.push(new URL(request.url).pathname); return Response.json({ pulse: 67 }); };
    await during({}, async (get) => {
      for (const path of ['/api/health', '/api/health/', '/api/health/today', '/api/health?range=week', '/api//health', '/API/Health/x', '/api/%68ealth', '/api/%2568ealth', '/api/x/../health', '/api/health%2Ftoday']) {
        for (const headers of [{}, html, { accept: 'application/json', referer: `${LOOKS}/classic.html` }, { 'sec-fetch-dest': 'script' }] as Record<string, string>[]) {
          const response = await get(path, { headers });
          expect([path, response.status, (await response.text()).includes('67')]).toEqual([path, 403, false]);
        }
        expect((await get(path, { method: 'HEAD' })).status).toBe(403);
        // A page's own fetch that leaves the cookie out.
        expect((await lookPage(path)).status).toBe(403);
      }
    });
    backend.proxy = real;
    expect(reached).toEqual([]);
  });

  test('signs in nowhere: the Mastodon callback never reaches its backend', async () => {
    const backend = app.core.backend;
    const real = backend.proxy.bind(backend);
    const reached: string[] = [];
    backend.proxy = async (request) => { reached.push(new URL(request.url).pathname); return Response.json({ ok: 1 }); };
    await during({ lookHealth: true }, async (get) => {
      for (const path of ['/api/socials/oauth/mastodon/callback?code=abc&state=def', '/api/x/OAuth', '/api/x/callback', '/api/auth/start', '/api/login', '/api/signin', '/api/%6fauth/x', '/api/x/%256cogin']) {
        expect([path, (await get(path, { headers: html })).status]).toEqual([path, 403]);
      }
      // Only the path counts, and reads that drawing needs go on.
      expect((await get('/api/weather?from=login')).status).toBe(200);
    });
    backend.proxy = real;
    expect(reached).toEqual(['/api/weather']);
    expect(signsIn(new URL('http://x/api/board'))).toBe(false);
    const one = await agent({ look: true });
    expect(textOf(await look(one.token, { path: '/oauth/start' }))).toContain('"path"');
  });

  test('may load from its own address only, and cannot lose its cookie', async () => {
    const backend = app.core.backend;
    const real = backend.proxy.bind(backend);
    backend.proxy = async () => Response.json({ ok: 1 }, { headers: { 'set-cookie': 'kansei_look=; Max-Age=0', 'content-security-policy': "default-src 'none'" } });
    await during({}, async (get) => {
      const page = await get('/', { headers: html });
      expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");
      expect(page.headers.get('content-security-policy')).not.toMatch(/\*|https?:/);
      const data = await get('/api/board');
      expect(data.headers.get('set-cookie')).toBeNull();
      // A policy of the page's own stays, beside ours.
      expect(data.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect((await get('/api/live', { headers: { upgrade: 'websocket' } })).status).toBe(403);
    });
    backend.proxy = real;
  });

  test('has an address of its own, on this Mac only', async () => {
    const looks = app.core.looks;
    looks.listen((request) => handleLookOrigin(request, app.core));
    const origin = looks.origin!;
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${origin}/`)).status).toBe(403);
    expect((await fetch(`${origin}/api/health`)).status).toBe(403);
    looks.stop();
    const one = await agent({ look: true });
    const mac = macApp(drawn);
    expect(textOf(await look(one.token))).toContain('cannot be drawn now');
    mac.stop();
    looks.origin = LOOKS;
  });
});

describe('the Mac app', () => {
  const stream = async (path: string, headers: Record<string, string> = {}) => (await app.api('GET', path, undefined, headers)).body!.getReader();

  test('asks for looks on its event stream, and only that stream hears of them', async () => {
    const one = await agent({ look: true });
    const mac = await stream('/api/events?looks=1');
    const other = await stream('/api/events');
    await Promise.all([mac.read(), other.read()]);
    const pending = look(one.token);
    const decoder = new TextDecoder();
    const heard = decoder.decode((await mac.read()).value);
    expect(heard).toContain('event: workspace.look\n');
    const event = JSON.parse(heard.match(/data: (.*)/)![1]!) as LookEvent;
    app.core.bus.emit('probe', {});
    expect(decoder.decode((await other.read()).value)).not.toContain('workspace.look');
    const answer = await drawn(event);
    expect((await app.api('POST', `/api/workspace/looks/${event.id}`, answer)).status).toBe(200);
    expect((await pending).isError).toBe(false);
    // Closed (the app quit): nobody can draw any more.
    await mac.cancel();
    await other.cancel();
    expect(textOf(await look(one.token))).toContain('not open');
  });

  test('is a program on this Mac, not a web page or another device', async () => {
    const one = await agent({ look: true });
    const page = await stream('/api/events?looks=1', { 'sec-fetch-site': 'same-origin' });
    expect(textOf(await look(one.token))).toContain('not open');
    await page.cancel();
    const id = '00000000-0000-0000-0000-000000000000';
    expect((await app.api('POST', `/api/workspace/looks/${id}`, {}, { origin: app.core.appUrl })).status).toBe(403);
    expect((await app.api('POST', `/api/workspace/looks/${id}`, {})).status).toBe(404);
  });
});

describe('what runtimes get', () => {
  test('a runtime\'s own report of the tool is the step Kansei adds itself', () => {
    for (const name of ['look_at_workspace', 'mcp__kansei__look_at_workspace', 'kansei.look_at_workspace']) expect(describeTool(name, {}, '/')).toEqual({ label: LOOK_STEP });
  });

  test('during a turn the look is one step of the reply, however the runtime reports it', async () => {
    const response = await app.api('POST', '/api/agents', { name: 'Echo', kind: 'command', config: { command: 'cat' } });
    const { id } = (await response.json() as { agent: PublicAgent }).agent;
    set(id, { look: true });
    const mac = macApp(drawn);
    const real = app.core.runs.adapters.command;
    app.core.runs.adapters.command = async (input) => {
      input.onActivity(describeTool('mcp__kansei__look_at_workspace', {}, '/'));
      expect((await input.tools.call('look_at_workspace', { space: 'main' })).isError).toBe(false);
      input.onText('Looks right.');
    };
    await app.core.runs.send(id, 'Check it').reply;
    app.core.runs.adapters.command = real;
    mac.stop();
    expect(app.core.store.messages(id, 5).at(-1)).toMatchObject({ text: 'Looks right.', activity: [{ label: LOOK_STEP, detail: 'main space, 1280×800' }] });
  });

  test('an API agent is sent the picture after the tool messages', async () => {
    const requests: { messages: { role: string; content: unknown }[] }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requests.push(await request.json() as (typeof requests)[number]);
        const delta = requests.length === 1
          ? { tool_calls: [{ index: 0, id: 'a', function: { name: 'look_at_workspace', arguments: '{}' } }, { index: 1, id: 'b', function: { name: 'workspace_info', arguments: '{}' } }] }
          : { content: 'Looks right.' };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const result = { text: 'one line', isError: false, content: [{ type: 'text', text: 'one line' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] };
    await openaiAdapter({
      agent: { config: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: 'test' } }, system: '', prompt: 'look', history: [], notes: '', attachments: [], cwd: '/',
      tools: { definitions: [{ name: 'look_at_workspace', description: '', inputSchema: {} }], call: async (name: string) => (name === 'look_at_workspace' ? result : { text: 'info', isError: false }) },
      signal: new AbortController().signal, onText: () => {}, onActivity: () => {},
    } as unknown as RunInput);
    void server.stop(true);
    expect(requests[1]!.messages.slice(-3)).toEqual([
      { role: 'tool', tool_call_id: 'a', content: 'one line' }, { role: 'tool', tool_call_id: 'b', content: 'info' },
      { role: 'user', content: [{ type: 'text', text: 'The picture look_at_workspace returned:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
    ] as typeof requests[1]['messages']);
  });
});
