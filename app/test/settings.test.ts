import { afterAll, beforeAll, expect, test } from 'bun:test';
import { handleAppRequest } from '../src/server/app.ts';
import { Store } from '../src/server/db.ts';
import { Bus } from '../src/server/events.ts';
import { AppSettings } from '../src/server/settings.ts';
import { PALETTES } from '../src/server/themes.ts';
import { DEFAULT_PANE_EFFECTS, type Settings } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const state = async () => (await (await app.api('GET', '/api/state')).json()) as { settings: Settings; version: string };
const theme = async () => (await state()).settings.theme;

test('the theme defaults to Monotone, can be changed, and open windows are told', async () => {
  expect(await theme()).toBe('mono');
  const response = await app.api('PATCH', '/api/settings', { theme: 'ocean' });
  expect(await response.json()).toMatchObject({ theme: 'ocean', appearance: 'system', shortcuts: {} });
  expect(await theme()).toBe('ocean');
  expect(app.events.findLast((event) => event.type === 'settings')?.data).toMatchObject({ theme: 'ocean', appearance: 'system', shortcuts: {} });
});

test('only listed themes are accepted', async () => {
  expect((await app.api('PATCH', '/api/settings', { theme: 'neon' })).status).toBe(400);
  expect(await theme()).toBe('ocean');
});

test('Workspace pages get the chosen theme as --kansei-* colours, linked first in <head>', async () => {
  const page = await (await app.page('/')).text();
  expect(page).toMatch(/<head[^>]*><link rel="stylesheet" id="kansei-theme" href="\/__kansei\/theme.css">/i);
  await app.api('PATCH', '/api/settings', { theme: 'ember' });
  const css = await (await app.page('/__kansei/theme.css')).text();
  expect(css).toContain('--kansei-accent: light-dark(#b4532a, #f0a77f);'); // light and dark values
  expect(css).toContain('color-scheme: light dark;'); // the system picks
  expect(css).not.toContain('--kansei-rail'); // sidebar colours stay in Kansei
  await app.api('PATCH', '/api/settings', { theme: 'mono' });
  expect(await (await app.page('/__kansei/theme.css')).text()).toContain('--kansei-accent: light-dark(#1f1f1f, #ececec);');
});

test('the appearance follows the system until set to light or dark, for the app and the Workspace', async () => {
  expect((await state()).settings.appearance).toBe('system');
  expect(await (await app.api('PATCH', '/api/settings', { appearance: 'dark' })).json()).toMatchObject({ theme: 'mono', appearance: 'dark', shortcuts: {} });
  expect((await state()).settings.appearance).toBe('dark');
  expect(await (await app.page('/__kansei/theme.css')).text()).toContain(':root { color-scheme: dark; }');
  expect((await app.api('PATCH', '/api/settings', { appearance: 'dim' })).status).toBe(400);
  expect((await state()).settings.appearance).toBe('dark');
  await app.api('PATCH', '/api/settings', { appearance: 'system' });
});

test('the state carries the version', async () => {
  expect((await state()).version).toMatch(/^\d+\.\d+\.\d+$/);
});

test('keyboard shortcuts keep only the owner’s changes, and refuse ⌘⇧ (the Workspace’s) and clashes', async () => {
  const patch = (shortcuts: unknown) => app.api('PATCH', '/api/settings', { shortcuts });
  const saved = await patch({ palette: 'cmd+p', agent1: null, settings: 'Mod+,' });
  expect(saved.status).toBe(200);
  // Written the one stored way; repeating a default is not a change.
  expect((await saved.json()).shortcuts).toEqual({ palette: 'Mod+P', agent1: null });
  expect((await state()).settings.shortcuts).toEqual({ palette: 'Mod+P', agent1: null });
  expect(app.events.findLast((event) => event.type === 'settings')?.data).toMatchObject({ shortcuts: { palette: 'Mod+P', agent1: null } });

  const refused = async (shortcuts: unknown, message: RegExp) => {
    const response = await patch(shortcuts);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(message);
  };
  await refused({ palette: 'Mod+Shift+K' }, /kept for the Workspace/);
  await refused({ palette: 'Mod+2' }, /used twice/);
  await refused({ palette: 'K' }, /not a shortcut/);
  await refused({ launchRockets: 'Mod+L' }, /no shortcut called/);
  expect((await (await patch({})).json()).shortcuts).toEqual({});
});

test('Workspace pages load the shortcut helper first, and it only listens to Kansei', async () => {
  const page = await (await app.page('/')).text();
  expect(page).toMatch(/<head[^>]*>[^]*<script src="\/__kansei\/keys.js"><\/script>[^]*<\/head>/i);
  const script = await (await app.page('/__kansei/keys.js')).text();
  expect(script).toContain('kansei:hello');
  expect(script).toContain('kanseiHaptics');
  expect(script).toContain(JSON.stringify(app.core.appUrl));
  expect(() => new Function(script)).not.toThrow();
});

test('custom colors and font persist separately from built-in themes, and invalid patches change nothing', async () => {
  expect((await state()).settings.uiFont).toBe('system');
  const events = await app.page('/__kansei/events');
  const reader = events.body!.getReader();
  const readEvent = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    expect(await readEvent()).toBe(': connected\n\n');
    expect((await app.api('PATCH', '/api/settings', { uiFont: 'serif' })).status).toBe(200);
    const response = await app.api('PATCH', '/api/settings', { theme: 'custom', customTheme: { base: 'forest', accent: '#99BBFF', tint: '#876843' } });
    const saved = await response.json() as Settings;
    expect(saved).toMatchObject({ theme: 'custom', uiFont: 'serif', customTheme: { base: 'forest', accent: '#99bbff', tint: '#876843' } });
    expect(await readEvent()).toBe('event: workspace.theme\ndata: {}\n\n');
    expect(saved.customPalette.light.bg).not.toBe(PALETTES.forest.light.bg);
    expect(saved.customPalette.dark.accent).not.toBe(PALETTES.forest.dark.accent);
    expect(saved.customPalette.light.ink).toBe(PALETTES.forest.light.ink);
    const css = await (await app.page('/__kansei/theme.css')).text();
    expect(css).toContain(`--kansei-accent: light-dark(${saved.customPalette.light.accent}, ${saved.customPalette.dark.accent});`);
    expect((await app.api('PATCH', '/api/settings', { theme: 'plum', uiFont: 'made-up' })).status).toBe(400);
    expect((await app.api('PATCH', '/api/settings', { customTheme: { accent: 'url(other)' } })).status).toBe(400);
    expect((await state()).settings).toEqual(saved);
    await app.api('PATCH', '/api/settings', { theme: 'forest' });
    expect(await (await app.page('/__kansei/theme.css')).text()).toContain(`--kansei-accent: light-dark(${PALETTES.forest.light.accent}, ${PALETTES.forest.dark.accent});`);
    expect((await state()).settings.customTheme).toEqual(saved.customTheme);
    const reopened = new Store(app.core.config.home);
    try {
      expect(new AppSettings(app.core.config.home, reopened, new Bus()).value).toMatchObject({ customTheme: saved.customTheme, uiFont: 'serif' });
    } finally { reopened.close(); }
    expect(await (await app.api('PATCH', '/api/settings', { customTheme: { accent: null } })).json()).toMatchObject({
      customTheme: { base: 'forest', accent: null, tint: '#876843' },
    });
  } finally { await reader.cancel(); }
});

test('code wrapping is on by default, persists, and accepts only on or off', async () => {
  expect((await state()).settings.wrapCode).toBe(true);
  expect(await (await app.api('PATCH', '/api/settings', { wrapCode: false })).json()).toMatchObject({ wrapCode: false });
  for (const wrapCode of ['true', 1, null]) expect((await app.api('PATCH', '/api/settings', { wrapCode })).status).toBe(400);
  const reopened = new Store(app.core.config.home);
  try {
    expect(new AppSettings(app.core.config.home, reopened, new Bus()).value.wrapCode).toBe(false);
  } finally { reopened.close(); }
  await app.api('PATCH', '/api/settings', { wrapCode: true });
});

test('the agent list shows the provider and model by default; the choice persists, reaches open clients, and is on or off', async () => {
  expect((await state()).settings.showRunsOn).toBe(true);
  expect(await (await app.api('PATCH', '/api/settings', { showRunsOn: false })).json()).toMatchObject({ showRunsOn: false });
  expect(app.events.findLast((event) => event.type === 'settings')?.data).toMatchObject({ showRunsOn: false });
  for (const showRunsOn of ['true', 1, null]) expect((await app.api('PATCH', '/api/settings', { showRunsOn })).status).toBe(400);
  const reopened = new Store(app.core.config.home);
  try {
    expect(new AppSettings(app.core.config.home, reopened, new Bus()).value.showRunsOn).toBe(false);
  } finally { reopened.close(); }
  // Another setting leaves it alone.
  expect(await (await app.api('PATCH', '/api/settings', { wrapCode: true })).json()).toMatchObject({ showRunsOn: false });
  expect(await (await app.api('PATCH', '/api/settings', { showRunsOn: true })).json()).toMatchObject({ showRunsOn: true });
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+fmZkAAAAASUVORK5CYII=', 'base64');
test('agent list and chat font sizes persist independently and notify clients without reloading the Workspace', async () => {
  expect((await state()).settings.fontSizes).toEqual({ agents: 100, chat: 100 });
  const workspaceEvents = app.events.filter((event) => event.type === 'workspace.theme').length;
  const patch = (fontSizes: unknown) => app.api('PATCH', '/api/settings', { fontSizes });
  expect((await patch({ agents: 80 })).status).toBe(200);
  expect(await (await patch({ chat: 160 })).json()).toMatchObject({ fontSizes: { agents: 80, chat: 160 } });
  expect(app.events.findLast((event) => event.type === 'settings')?.data).toMatchObject({ fontSizes: { agents: 80, chat: 160 } });
  expect(app.events.filter((event) => event.type === 'workspace.theme')).toHaveLength(workspaceEvents);

  const saved = (await state()).settings;
  for (const fontSizes of [null, [], { agents: 79 }, { chat: 161 }, { chat: 100.5 }, { chat: '120' }, { agents: null }, { workspace: 120 }, { agents: 110, chat: 200 }]) {
    expect((await patch(fontSizes)).status).toBe(400);
    expect((await state()).settings).toEqual(saved);
  }
  // Font sizes participate in the same all-or-nothing validation as other appearance settings.
  expect((await app.api('PATCH', '/api/settings', { uiFont: 'monospaced', fontSizes: { chat: 0 } })).status).toBe(400);
  expect((await state()).settings).toEqual(saved);
  const reopened = new Store(app.core.config.home);
  try {
    expect(new AppSettings(app.core.config.home, reopened, new Bus()).value.fontSizes).toEqual(saved.fontSizes);
  } finally { reopened.close(); }
  expect(await (await patch({ agents: 100, chat: 100 })).json()).toMatchObject({ fontSizes: { agents: 100, chat: 100 } });
});

const background = '/api/settings/background';
const seeThrough = async () => (await (await app.page('/__kansei/theme.css')).text()).includes('background-color: transparent !important');

test('one uploaded image sits behind every pane, separate from each pane\'s effects, and the owner can replace or remove it', async () => {
  const upload = (image: BodyInit) => handleAppRequest(new Request(`${app.core.appUrl}${background}`, {
    method: 'PUT', headers: { host: new URL(app.core.appUrl).host, 'content-type': 'image/png' }, body: image,
  }), app.core);
  const initial = (await state()).settings;
  expect(initial.background).toBeNull();
  expect(initial.panes).toEqual({ agents: DEFAULT_PANE_EFFECTS, chat: DEFAULT_PANE_EFFECTS, workspace: DEFAULT_PANE_EFFECTS });
  expect(await seeThrough()).toBe(false);
  expect((await upload('<svg onload="alert(1)"></svg>'))?.status).toBe(400);
  expect((await state()).settings.background).toBeNull();
  const first = (await (await upload(png))!.json() as Settings).background;
  expect(first).toMatch(/\.png$/);
  // The Workspace page goes see-through, so the image shows behind it too.
  expect(await seeThrough()).toBe(true);
  const path = `${background}/${first}`;
  const fetched = await app.api('GET', path);
  expect(fetched.headers.get('content-type')).toContain('image/png');
  expect(fetched.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(new Uint8Array(png));
  expect((await app.api('PATCH', '/api/settings', { panes: { chat: { opacity: 71, blur: 6, glass: true, tint: '#7454A6' } } })).status).toBe(200);
  expect((await app.api('PATCH', '/api/settings', { panes: { chat: { opacity: 70, blur: -1 } } })).status).toBe(400);
  expect((await app.api('PATCH', '/api/settings', { panes: { chat: { tint: 'purple' } } })).status).toBe(400);
  expect((await app.api('PATCH', '/api/settings', { panes: { sidebar: { opacity: 10 } } })).status).toBe(400);
  const replaced = await (await upload(png))!.json() as Settings;
  expect(replaced.background).not.toBe(first);
  expect(replaced.panes.chat).toEqual({ opacity: 71, blur: 6, glass: true, tint: '#7454a6' });
  expect(replaced.panes.agents).toEqual(DEFAULT_PANE_EFFECTS);
  expect((await app.api('GET', path)).status).toBe(404);
  const removed = await (await app.api('DELETE', background)).json() as Settings;
  expect(removed.background).toBeNull();
  expect(removed.panes.chat.tint).toBe('#7454a6');
  expect((await app.api('GET', `${background}/${replaced.background}`)).status).toBe(404);
  // Without an image, a pane's own tint still shows; for the Workspace that needs the page to be see-through.
  expect(await seeThrough()).toBe(false);
  await app.api('PATCH', '/api/settings', { panes: { workspace: { tint: '#203040' } } });
  expect(await seeThrough()).toBe(true);
  await app.api('PATCH', '/api/settings', { panes: { workspace: { tint: null }, chat: DEFAULT_PANE_EFFECTS } });
  expect(await seeThrough()).toBe(false);
});

test('agents can set the background from Workspace images and their sent attachments, and design the look', async () => {
  const agent = app.core.store.createAgent({ name: 'Wallpaper agent', kind: 'mcp', config: {} });
  const other = app.core.store.createAgent({ name: 'Other agent', kind: 'mcp', config: {} });
  const call = async (name: string, args: unknown, token = agent.token) => (await app.mcp(token, 'tools/call', { name, arguments: args })).result;
  const change = (args: unknown, token?: string) => call('set_background', args, token);
  await Bun.write(app.core.workspace.resolve('wallpaper.png'), png);
  expect((await change({ path: '../kansei.db' })).isError).toBe(true);
  expect((await change({ path: 'wallpaper.png', clear: true })).isError).toBe(true);
  expect((await change({ path: 'wallpaper.png' })).isError).toBe(false);
  const image = (await state()).settings.background;
  expect(image).toMatch(/\.png$/);
  expect(app.events.findLast((event) => event.type === 'settings')?.data).toMatchObject({ background: image });
  app.core.workspace.remove('wallpaper.png');
  expect((await app.api('GET', `${background}/${image}`)).status).toBe(200);

  const look = async (args: unknown) => {
    const result = await call('set_appearance', args);
    return result.isError ? result : JSON.parse(result.content[0].text);
  };
  // With no arguments it reports the current look.
  expect(await look({})).toMatchObject({ background_image: 'set', panes: { workspace: DEFAULT_PANE_EFFECTS } });
  const designed = await look({
    theme: 'custom', appearance: 'dark', ui_font: 'rounded',
    custom_theme: { base: 'plum', accent: '#E0A030', tint: '#203040' },
    panes: { workspace: { opacity: 40, glass: true, tint: '#112233' }, agents: { blur: 20 } },
  });
  expect(designed).toMatchObject({
    theme: 'custom', appearance: 'dark', ui_font: 'rounded', custom_theme: { base: 'plum', accent: '#e0a030', tint: '#203040' },
    panes: { workspace: { ...DEFAULT_PANE_EFFECTS, opacity: 40, glass: true, tint: '#112233' }, agents: { ...DEFAULT_PANE_EFFECTS, blur: 20 } },
  });
  const settings = (await state()).settings;
  expect(settings).toMatchObject({ theme: 'custom', appearance: 'dark', uiFont: 'rounded' });
  expect(settings.customPalette.dark.bg).not.toBe(PALETTES.plum.dark.bg);
  expect(app.events.some((event) => event.type === 'workspace.theme')).toBe(true);
  // A bad value changes nothing.
  expect((await look({ theme: 'neon' })).isError).toBe(true);
  expect((await look({ ui_font: 'serif', panes: { workspace: { blur: 99 } } })).isError).toBe(true);
  expect((await state()).settings.uiFont).toBe('rounded');
  expect((await look({ panes: { workspace: { tint: null } }, theme: 'mono', appearance: 'system', ui_font: 'system' })).panes.workspace.tint).toBeNull();

  const uploaded = await (await app.upload(agent.id, 'image.png', png, 'image/png')).json();
  expect((await change({ attachment_id: uploaded.attachment.id })).isError).toBe(true);
  await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Use this background', attachments: [uploaded.attachment.id] });
  expect((await change({ attachment_id: uploaded.attachment.id }, other.token)).isError).toBe(true);
  expect((await change({ attachment_id: uploaded.attachment.id })).isError).toBe(false);
  expect((await state()).settings.background).not.toBe(image);
  expect((await change({ clear: true })).isError).toBe(false);
  expect((await state()).settings.background).toBeNull();
});
