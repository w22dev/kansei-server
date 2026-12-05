import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_CUSTOM_THEME, DEFAULT_FONT_SIZES, DEFAULT_PANE_EFFECTS } from '../src/server/types.ts';
import { GeneralSection } from '../src/web/GeneralSettings.tsx';
import { AppearanceSettings } from '../src/web/AppearanceSettings.tsx';
import { matchingTabs, SAVE_REFUSED, SettingsDialog, settingsHandlers, settingsSaver, ShortcutsSection, TABS, type SaverState, type SettingsSaver, type SettingsTab } from '../src/web/SettingsDialog.tsx';

let narrow = false;
const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
const hadMatchMedia = 'matchMedia' in globalThis;
beforeAll(() => {
  // Appearance reads the scheme for its colour pickers.
  if (!hadMatchMedia) Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { matchMedia: () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} }), location: { hostname: 'kansei.test', origin: 'http://kansei.test:8800' } } });
});
afterAll(() => { if (!hadMatchMedia) delete (globalThis as { matchMedia?: unknown }).matchMedia; });
afterAll(() => { if (before) Object.defineProperty(globalThis, 'window', before); else delete (globalThis as { window?: unknown }).window; });

const licence = { plan: 'pro' } as any;
const settingsOf = () => ({ theme: 'forest', appearance: 'system', uiFont: 'system', wrapCode: true, fontSizes: DEFAULT_FONT_SIZES, shortcuts: {}, panes: { agents: DEFAULT_PANE_EFFECTS, chat: DEFAULT_PANE_EFFECTS, workspace: DEFAULT_PANE_EFFECTS }, customTheme: DEFAULT_CUSTOM_THEME, cursorUsage: false, updateChannel: 'stable', workspaceUpdates: 'auto', showRunsOn: true, background: null } as any);
const dialog = (tab: SettingsTab | undefined, over: object = {}) => {
  const nothing = () => {};
  const settings = settingsOf();
  return renderToStaticMarkup(createElement(SettingsDialog, {
    settings, agents: [], tab, local: true, update: null, serverVersion: '0.5.2', serverService: false, serverBuild: null,
    serverMachine: 'atlas-mini', platform: 'darwin', licence, onLicence: nothing, onUpdate: nothing, onChange: nothing, onClose: nothing,
    saver: settingsSaver({ state() {}, saved() {} }), saves: { saving: null, errors: {} }, ...over,
  }));
};
const general = (over: object = {}) => renderToStaticMarkup(createElement(GeneralSection, {
  machine: 'atlas-mini', platform: 'darwin', address: 'http://127.0.0.1:8800', version: '0.5.2', licence, settings: settingsOf(), busy: false, save() {}, onOpen() {}, ...over,
}));

test('the tabs are in the order and groups every client has', () => {
  expect(TABS.map((tab) => `${tab.group ?? ''}/${tab.name}`)).toEqual([
    '/General', '/Appearance', '/Notifications', '/Shortcuts',
    'Data/Secrets', 'Data/Apple Health', 'Data/Usage limits', 'Data/Storage', 'System/Updates', 'System/Licence',
  ]);
  // The web's own Server page is for later: nothing may lead to it.
  expect(JSON.stringify(TABS).toLowerCase()).not.toContain('"server"');
});

test('the search finds General by what is on it', () => {
  for (const word of ['finder', 'reveal', 'workspace folder', 'path', 'version']) {
    expect(matchingTabs(word).map((tab) => tab.id)).toContain('general');
  }
  expect(matchingTabs('cursor').map((tab) => tab.id)).toEqual(['usage']);
  expect(matchingTabs('license').map((tab) => tab.id)).toEqual(['licence']);
  expect(matchingTabs('').length).toBe(TABS.length);
  expect(matchingTabs('nothing like it')).toEqual([]);
});

test('a wide window has the list beside the page, on General first, with headings the keys skip', () => {
  narrow = false;
  const html = dialog(undefined);
  expect(html).toContain('role="tablist"');
  expect(html.match(/role="tab"/g)?.length).toBe(TABS.length);
  expect(html).toContain('<div class="tab-group" role="presentation">Data</div>');
  expect(html).toContain('<div class="tab-group" role="presentation">System</div>');
  expect(html).toMatch(/id="settings-tab-general" aria-selected="true"/);
  expect(html).toContain('This Kansei');
  expect(html).not.toContain('Back to Settings');
  // One heading each, however many tabs a group has.
  expect(html.match(/tab-group/g)?.length).toBe(2);
});

test('a narrow window has the list first, and a page with Back when a tab is opened directly', () => {
  narrow = true;
  const list = dialog('general');
  expect(list.match(/class="settings-row"/g)?.length).toBe(TABS.length);
  expect(list).toContain('atlas-mini');
  expect(list).toContain('Forest');
  expect(list).toContain('v0.5.2');
  expect(list).toContain('Kansei Pro');
  expect(list).not.toContain('role="tab"');
  expect(list).not.toContain('This Kansei');
  for (const tab of ['storage', 'shortcuts', 'licence', 'updates'] as const) {
    const page = dialog(tab);
    expect(page).toContain('aria-label="Back to Settings"');
    expect(page).not.toContain('settings-row');
    expect(page).toContain(`${TABS.find((item) => item.id === tab)!.name}</h2>`);
  }
  narrow = false;
});

test('General names the Mac and never a folder, wherever the browser is', () => {
  // `local` is the server's guess that the browser is on its own Mac. It changes nothing here.
  for (const local of [true, false]) {
    narrow = false;
    const html = dialog('general', { local });
    expect(html).toContain('Kansei, its agents and its files are on atlas-mini.');
    expect(html).toContain('On atlas-mini');
    expect(html).toContain('The folder is shown, and can be revealed in Finder, in the Kansei app on atlas-mini itself.');
    for (const word of ['this Mac', 'Copy Path', 'Reveal in Finder</button>', 'path-box', '/Users/', 'workspaces/']) expect(html).not.toContain(word);
  }
  // Only a Mac has a Finder and the app.
  expect(general({ platform: 'linux' })).not.toContain('Finder');
});

test('the address is not a link: the web has no Server page yet', () => {
  const html = general();
  expect(html).toContain('<li><span class="name">Address</span>');
  expect(html.match(/class="goes"/g)?.length).toBe(2);
});

/** Renders function components down to plain elements, so a test can press a button without a browser. None of these use hooks. */
type Node = { type: unknown; props: { children?: unknown; [key: string]: unknown } };
function expand(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object' || !('type' in node)) return node;
  const element = node as Node;
  if (typeof element.type === 'function') return expand((element.type as (props: object) => unknown)(element.props));
  return { ...element, props: { ...element.props, children: expand(element.props.children) } };
}
function buttons(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Node;
  return [...(element.type === 'button' ? [element] : []), ...buttons(element.props.children)];
}

test('System, Light and Dark fill the Appearance row, and nothing else is stretched', () => {
  const html = dialog('appearance');
  expect(html).toContain('<div class="segmented fill" role="radiogroup" aria-label="Appearance">');
  const group = html.slice(html.indexOf('segmented fill'), html.indexOf('</div>', html.indexOf('segmented fill')));
  expect(group.match(/role="radio"/g)?.length).toBe(3);
  expect(group).toMatch(/aria-checked="true" class="selected">.*System</);
  expect(html.match(/segmented fill/g)?.length).toBe(1);
  const css = readFileSync(new URL('../src/web/styles.css', import.meta.url), 'utf8');
  // The plain control keeps its own width; only `.fill` stretches.
  expect(css).toMatch(/\.segmented \{[^}]*width: fit-content;/);
  expect(css).toMatch(/\.segmented\.fill \{[^}]*width: 100%;/);
  expect(css).toMatch(/\.segmented\.fill button \{[^}]*flex: 1 1 0;/);
});

test('how the Workspace reloads is under General → Workspace, above Files, and only there', () => {
  for (const workspaceUpdates of ['auto', 'manual'] as const) {
    const html = dialog('general', { settings: { ...settingsOf(), workspaceUpdates } });
    const workspace = html.slice(html.indexOf('<span class="field-label">Workspace</span>'));
    expect(workspace.indexOf('aria-labelledby="workspace-reload"')).toBeGreaterThan(0);
    expect(workspace.indexOf('aria-labelledby="workspace-reload"')).toBeLessThan(workspace.indexOf('<span class="name">Files</span>'));
    expect(html.match(/role="radiogroup"/g)?.length).toBe(1);
    expect(html).toMatch(new RegExp(`aria-checked="true"[^>]*>${workspaceUpdates === 'auto' ? 'Automatically' : 'When I click Reload'}<`));
    expect(html).toContain(workspaceUpdates === 'auto'
      ? 'When an agent’s turn ends, the Workspace reloads by itself, unless you are using it'
      : 'When an agent’s turn ends, the Workspace offers a reload and waits for you to click it.');
    // No second heading for it inside Workspace, and no path either.
    expect(html).not.toContain('Update the Workspace');
    expect(html).not.toContain('/Users/');
  }
  const appearance = dialog('appearance', { settings: { ...settingsOf(), workspaceUpdates: 'manual' } });
  for (const word of ['Update the Workspace', 'When I click Reload', 'Automatically']) expect(appearance).not.toContain(word);
});

test('the reload choice saves the same setting as before, and waits while a save is under way', () => {
  const saved: object[] = [];
  const tree = expand(createElement(GeneralSection, {
    machine: 'atlas-mini', platform: 'darwin', address: 'http://127.0.0.1:8800', version: '0.5.2', licence,
    settings: { ...settingsOf(), workspaceUpdates: 'auto' }, busy: false, save: (patch: object) => saved.push(patch), onOpen() {},
  }));
  const choices = buttons(tree).filter((button) => button.props.role === 'radio');
  expect(choices.map((button) => button.props.children)).toEqual(['Automatically', 'When I click Reload']);
  // Nothing is saved by showing the page.
  expect(saved).toEqual([]);
  for (const choice of choices) (choice.props.onClick as () => void)();
  expect(saved).toEqual([{ workspaceUpdates: 'auto' }, { workspaceUpdates: 'manual' }]);
  expect(general({ busy: true }).match(/role="radio"[^>]*disabled=""/g)?.length).toBe(2);
  expect(general({ busy: false })).not.toMatch(/role="radio"[^>]*disabled=""/);
});

test('the search finds the Workspace reload under General, not Appearance', () => {
  for (const words of ['reload', 'refresh', 'workspace reload', 'workspace refresh']) {
    expect(matchingTabs(words).map((tab) => tab.id)).toEqual(['general']);
  }
  // What Appearance is found by otherwise stays.
  for (const word of ['workspace', 'theme', 'dark', 'panes', 'provider']) expect(matchingTabs(word).map((tab) => tab.id)).toContain('appearance');
});

/**
 * The dialog's saver against a scripted server: each request waits until the test answers it, so every order is chosen.
 * `shown` is what the dialog shows: the saver's replies, and the panes' previews as the dialog makes them.
 */
function scripted() {
  const server = settingsOf();
  let shown = settingsOf();
  const states: SaverState[] = [];
  const sent: { name: string; answer(ok: boolean): void }[] = [];
  const saver = settingsSaver({ state: (state) => states.push(state), saved: (settings) => { shown = settings; } });
  /** A request for `change`, made at the server only if the test says yes. */
  const request = (name: string, change: (settings: any) => void) => () => new Promise<any>((resolve, reject) => {
    sent.push({ name, answer: (ok) => { if (ok) { change(server); resolve(structuredClone(server)); } else reject(new Error(`${name} refused`)); } });
  });
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
  return {
    saver, server, sent, settle, request,
    /** What the page shows: its settings, with the sliders' values not yet saved over them. */
    get shown() { return saver.shown(shown); },
    get state() { return states.at(-1) ?? { saving: null, errors: {} }; },
  };
}

test('a change made while another is with the server is refused at once, says so, and is never sent (Dark, then Manual)', async () => {
  const s = scripted();
  const dark = s.saver.start('appearance', s.request('dark', (x) => { x.appearance = 'dark'; }));
  expect(s.state.saving).toBe('appearance');
  expect(s.saver.start('workspaceUpdates', s.request('manual', (x) => { x.workspaceUpdates = 'manual'; }))).toBe(false);
  expect(s.state.errors).toEqual({ workspaceUpdates: SAVE_REFUSED });
  await s.settle();
  expect(s.sent.map((r) => r.name)).toEqual(['dark']);
  s.sent[0]!.answer(false);
  expect(await dark).toBe(false);
  expect(s.state).toEqual({ saving: null, errors: { workspaceUpdates: SAVE_REFUSED, appearance: 'dark refused' } });
  expect(s.shown.workspaceUpdates).toBe('auto');
  expect(s.server.workspaceUpdates).toBe('auto');
  // Chosen again, it is saved, and only its own notice gives way.
  const manual = s.saver.start('workspaceUpdates', s.request('manual', (x) => { x.workspaceUpdates = 'manual'; }));
  await s.settle();
  s.sent[1]!.answer(true);
  expect(await manual).toBe(true);
  expect(s.shown).toEqual(s.server);
  expect(s.state.errors).toEqual({ appearance: 'dark refused' });
});

test('two shortcuts changed quickly: the second is refused until the first is saved, never overwriting it', async () => {
  const s = scripted();
  // As the Shortcuts page builds each: the whole map from what is shown, with one changed.
  const edit = (id: string, keys: string) => { const map = { ...s.shown.shortcuts, [id]: keys }; return s.request(id, (x) => { x.shortcuts = map; }); };
  const first = s.saver.start('shortcuts', edit('palette', 'mod+p'));
  expect(s.saver.start('shortcuts', edit('search', 'mod+f'))).toBe(false);
  expect(s.state.errors.shortcuts).toBe(SAVE_REFUSED);
  await s.settle();
  s.sent[0]!.answer(true);
  await first;
  const again = s.saver.start('shortcuts', edit('search', 'mod+f'));
  await s.settle();
  s.sent[1]!.answer(true);
  await again;
  expect(s.server.shortcuts).toEqual({ palette: 'mod+p', search: 'mod+f' });
  expect(s.shown).toEqual(s.server);
  expect(s.state.errors).toEqual({});
});

test('a failure stays shown while, and after, another setting saves', async () => {
  const s = scripted();
  const theme = s.saver.start('theme', s.request('ocean', (x) => { x.theme = 'ocean'; }));
  await s.settle();
  s.sent[0]!.answer(false);
  await theme;
  const dark = s.saver.start('appearance', s.request('dark', (x) => { x.appearance = 'dark'; }));
  expect(s.state.errors).toEqual({ theme: 'ocean refused' });
  await s.settle();
  s.sent[1]!.answer(true);
  await dark;
  expect(s.state.errors).toEqual({ theme: 'ocean refused' });
});

test('a pane\'s slider saves once nothing else is with the server, its latest value only, and stays shown meanwhile', async () => {
  const s = scripted();
  const theme = s.saver.start('theme', s.request('ocean', (x) => { x.theme = 'ocean'; }));
  for (const opacity of [30, 40]) {
    s.saver.draft('panes.chat', (x) => ({ ...x, panes: { ...x.panes, chat: { ...x.panes.chat, opacity } } }));
    s.saver.whenFree('panes.chat', (x) => ({ ...x, panes: { ...x.panes, chat: { ...x.panes.chat, opacity } } }),
      s.request(`chat ${opacity}`, (x) => { x.panes.chat = { ...x.panes.chat, opacity }; }));
  }
  await s.settle();
  expect(s.sent.map((r) => r.name)).toEqual(['ocean']);
  s.sent[0]!.answer(true);
  await theme;
  // Ocean's reply is shown with the slider's value over it.
  expect(s.shown.theme).toBe('ocean');
  expect(s.shown.panes.chat.opacity).toBe(40);
  await s.settle();
  expect(s.sent.map((r) => r.name)).toEqual(['ocean', 'chat 40']);
  expect(s.state.saving).toBe('panes.chat');
  // While the pane saves, every other change waits to be made again.
  expect(s.saver.start('wrapCode', s.request('wrap', () => {}))).toBe(false);
  s.sent[1]!.answer(false);
  await s.settle();
  expect(s.state).toEqual({ saving: null, errors: { wrapCode: SAVE_REFUSED, 'panes.chat': 'chat 40 refused' } });
});

test('Shortcuts and everything on Appearance but the panes are disabled while a save is with the server', () => {
  const shortcuts = (busy: boolean) => renderToStaticMarkup(createElement(ShortcutsSection, { overrides: { palette: 'mod+p' }, busy, onSave: () => true }));
  expect(shortcuts(false)).not.toContain('disabled');
  const busy = shortcuts(true);
  expect(busy.match(/<button[^>]*class="keycap[^"]*"[^>]*>/g)!.every((tag) => tag.includes('disabled'))).toBe(true);
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>Reset all shortcuts/);
  expect(busy).toMatch(/<button[^>]*aria-label="Reset [^"]*"[^>]*disabled/);

  const look = renderToStaticMarkup(createElement(AppearanceSettings, {
    settings: settingsOf(), busy: true, save() {}, commit: () => false as const, preview() {}, persist() {},
  }));
  const fieldset = look.slice(look.indexOf('<fieldset'), look.indexOf('</fieldset>'));
  expect(fieldset).toContain('disabled');
  expect(fieldset).toContain('aria-label="Appearance"');
  expect(fieldset).not.toContain('Panes');
  expect(look.slice(look.indexOf('</fieldset>'))).toContain('Panes');
});

test('Settings opened again while a save is on its way shows it, keeps its controls disabled and its notices', () => {
  const page = dialog('shortcuts', { saves: { saving: 'shortcuts', errors: { theme: 'ocean refused' } } });
  expect(page).toContain('Saving…');
  expect(page).toContain('ocean refused');
  expect(page.match(/<button[^>]*class="keycap[^"]*"[^>]*>/g)!.every((tag) => tag.includes('disabled'))).toBe(true);
  const general = dialog('general', { saves: { saving: 'shortcuts', errors: {} } });
  expect(general.slice(general.indexOf('id="workspace-reload"'))).toMatch(/role="radio"[^>]*disabled/);
});

/**
 * Many orders, against a reference model. A run is a list of actions drawn from a seed: changes made through the open
 * dialog's handlers (`settingsHandlers`, built afresh each time Settings opens, from the page's saver), sliders, the
 * server's answers and events, and Settings closed and opened again. After each step the saver is compared with a small
 * model of the invariant, and with what must always hold. A failing run is shrunk to its shortest failing history.
 */
type WebAction =
  | { kind: 'change'; what: number; value: number } | { kind: 'slider'; opacity: number } | { kind: 'answer'; ok: boolean }
  | { kind: 'event' } | { kind: 'close' } | { kind: 'open' };

const describeWeb = (action: WebAction) => {
  switch (action.kind) {
    case 'change': return `change ${['theme', 'appearance', 'reload', 'shortcut', 'background'][action.what]} (${action.value})`;
    case 'slider': return `move the chat pane's slider to ${action.opacity}`;
    case 'answer': return action.ok ? 'server makes and answers the request' : 'server refuses the request';
    case 'event': return 'settings event';
    case 'close': return 'Settings closed';
    case 'open': return 'Settings opened';
  }
};

function webActions(seed: number, count: number): WebAction[] {
  let state = seed;
  const next = (bound: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % bound; };
  const list: WebAction[] = [];
  let opacity = 50;
  for (let index = 0; index < count; index += 1) {
    const roll = next(20);
    if (roll < 7) list.push({ kind: 'change', what: next(5), value: next(9) });
    else if (roll < 9) list.push({ kind: 'slider', opacity: ++opacity });
    else if (roll < 14) list.push({ kind: 'answer', ok: next(3) !== 0 });
    else if (roll < 16) list.push({ kind: 'event' });
    else if (roll < 18) list.push({ kind: 'close' });
    else list.push({ kind: 'open' });
  }
  return list;
}

/** The page Settings opens on: its saver, its requests, the hooks its saver reports to, and its settings now. */
type Page = {
  saver: SettingsSaver; requests: { updateSettings(patch: any): Promise<any> };
  hooks: Parameters<typeof settingsSaver>[0]; settings(): any;
};
/** Opens Settings: its handlers, from the saver `page` gives it. */
type Opener = (page: Page) => ReturnType<typeof settingsHandlers>;
const openAsTheAppDoes: Opener = (page) => settingsHandlers(page.saver, page.requests);

async function playWeb(list: WebAction[], open: Opener): Promise<{ step: number; what: string } | null> {
  const server = settingsOf();
  let shown = settingsOf();
  let state: SaverState = { saving: null, errors: {} };
  // `reread` as the App's: the page shows the server's settings once read.
  // `shown` is the page's settings (replies and events); the page shows `saver.shown(shown)`, the sliders' values over them.
  const hooks = { state: (next: SaverState) => { state = next; }, saved: (settings: any) => { shown = settings; } };
  const saver = settingsSaver(hooks);
  type Sent = { name: string; seq: number; key: string; opacity?: number; answer(ok: boolean): void; ended: boolean };
  const sent: Sent[] = [];
  let seq = 0;
  let lastMade = 0;
  const outOfOrder: string[] = [];
  const requests = {
    updateSettings: (patch: any) => new Promise<any>((resolve, reject) => {
      const request: Sent = {
        name: Object.keys(patch).join(','), seq: ++seq, key: Object.keys(patch).sort().join(','), ended: false,
        answer: (ok) => {
          request.ended = true;
          if (!ok) return reject(new Error(`${request.name} refused`));
          if (request.seq < lastMade) outOfOrder.push(`#${request.seq} after #${lastMade}`);
          lastMade = Math.max(lastMade, request.seq);
          for (const [key, value] of Object.entries(patch)) (server as any)[key] = key === 'panes' ? { ...server.panes, ...(value as object) } : value;
          resolve(structuredClone(server));
        },
      };
      if (patch.panes) { request.key = `panes.${Object.keys(patch.panes)[0]}`; request.opacity = patch.panes.chat?.opacity; }
      sent.push(request);
    }),
  };
  const page: Page = { saver, requests, hooks, settings: () => shown };
  let handlers: ReturnType<typeof settingsHandlers> | null = open(page);
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
  // The reference model.
  let lastOpacity = 0;
  const model = { saving: null as string | null, request: null as Sent | null, problems: {} as Record<string, string>, waitingPane: false };

  for (const [step, action] of list.entries()) {
    const fail = (what: string) => ({ step, what });
    switch (action.kind) {
      case 'open': handlers ??= open(page); break;
      case 'close': handlers = null; break;
      case 'event': shown = structuredClone(server); break;
      case 'change': {
        if (!handlers) continue;
        const keys = ['theme', 'appearance', 'workspaceUpdates', 'shortcuts', 'background'];
        const key = keys[action.what]!;
        const onScreen = saver.shown(shown);
        const value = [
          ['ocean', 'plum', 'forest'][action.value % 3], ['dark', 'light', 'system'][action.value % 3], action.value % 2 ? 'manual' : 'auto',
          { ...onScreen.shortcuts, [`action${action.value % 3}`]: `mod+${action.value}` }, action.value % 2 ? null : 'picture.png',
        ][action.what];
        const base = structuredClone(onScreen.shortcuts);
        const before = sent.length;
        const busy = model.saving !== null;
        const ok = key === 'background'
          ? handlers.commit('background', () => requests.updateSettings({ background: value })) !== false
          : handlers.save({ [key]: value } as any);
        if (busy) {
          if (ok) return fail(`a change was admitted while ${model.saving} was being saved`);
          if (sent.length !== before) return fail('a refused change was sent');
          model.problems[key] = SAVE_REFUSED;
        } else {
          if (!ok) return fail('a change was refused while nothing was being saved');
          if (sent.length !== before + 1) return fail('an admitted change was not sent once');
          if (key === 'shortcuts' && JSON.stringify(base) !== JSON.stringify(server.shortcuts)) return fail('a shortcut map was built from shortcuts the server no longer has');
          model.saving = key;
          model.request = sent.at(-1)!;
          delete model.problems[key];
        }
        break;
      }
      case 'slider': {
        if (!handlers) continue;
        // As PaneFields does: shown at once, saved after the slider stops.
        const effects = { ...saver.shown(shown).panes.chat, opacity: action.opacity };
        handlers.preview('chat', effects);
        if (saver.shown(shown).panes.chat.opacity !== action.opacity) return fail('the slider\'s value is not shown');
        handlers.persist('chat', effects);
        lastOpacity = action.opacity;
        model.waitingPane = true;
        break;
      }
      case 'answer': {
        const request = sent.find((item) => !item.ended);
        if (!request) continue;
        if (request !== model.request) return fail('the request on its way is not the one Settings is saving');
        request.answer(action.ok);
        await settle();
        if (!action.ok) model.problems[request.key] = `${request.name} refused`;
        model.saving = null;
        model.request = null;
        break;
      }
    }
    await settle();
    if (model.saving === null && model.waitingPane) {
      const request = sent.at(-1);
      if (!request || request.ended || request.key !== 'panes.chat') return fail('the slider\'s value was not sent once nothing else was');
      model.saving = 'panes.chat';
      model.request = request;
      model.waitingPane = false;
      delete model.problems['panes.chat'];
    }
    if (sent.filter((item) => !item.ended).length > 1) return fail('two requests are on their way at once');
    if (outOfOrder.length) return fail(`an older change was made after a newer one: ${outOfOrder[0]}`);
    // The slider's latest value stays shown until the request that carries it has ended.
    const carrier = sent.find((item) => item.opacity === lastOpacity);
    if (lastOpacity && !(carrier?.ended) && saver.shown(shown).panes.chat.opacity !== lastOpacity) return fail('the slider\'s latest value is no longer shown');
    if (state.saving !== model.saving) return fail(`Settings is saving ${state.saving}, the model says ${model.saving}`);
    if (JSON.stringify(Object.entries(state.errors).sort()) !== JSON.stringify(Object.entries(model.problems).sort())) {
      return fail(`the notices are ${JSON.stringify(state.errors)}, the model says ${JSON.stringify(model.problems)}`);
    }
  }
  for (let round = 0; round < 6; round += 1) {
    for (const request of sent) if (!request.ended) request.answer(true);
    await settle();
  }
  if (state.saving !== null) return { step: list.length, what: `still saving ${state.saving} at the end` };
  if (JSON.stringify(saver.shown(shown)) !== JSON.stringify(server)) return { step: list.length, what: 'the page and the server disagree at the end' };
  return null;
}

/** Runs 1000 seeds; on a failure, returns its seed and its shortest failing history. */
export async function webModel(open: Opener) {
  for (let seed = 1; seed <= 1000; seed += 1) {
    const list = webActions(seed, 40);
    const failure = await playWeb(list, open);
    if (!failure) continue;
    let shortest = list.slice(0, failure.step + 1);
    for (let progress = true; progress;) {
      progress = false;
      for (let index = shortest.length - 1; index >= 0; index -= 1) {
        const shorter = shortest.filter((_, at) => at !== index);
        if (await playWeb(shorter, open)) { shortest = shorter; progress = true; }
      }
    }
    const last = await playWeb(shortest, open);
    return { seed, what: last?.what ?? failure.what, history: shortest.map((action, index) => `${index + 1}. ${describeWeb(action)}`) };
  }
  return null;
}

test('1000 seeded runs of changes, sliders, answers, events and Settings closed and opened again, against the model', async () => {
  const failure = await webModel(openAsTheAppDoes);
  if (failure) console.log(`seed ${failure.seed}: ${failure.what}\n  ${failure.history.join('\n  ')}`);
  expect(failure).toBeNull();
}, 60_000);

test('QA 3: a shortcut saved, Settings closed and opened again, then another shortcut: the second waits, never overwrites', async () => {
  const failure = await playWeb([
    { kind: 'change', what: 3, value: 1 }, { kind: 'close' }, { kind: 'open' }, { kind: 'change', what: 3, value: 2 },
    { kind: 'answer', ok: true }, { kind: 'answer', ok: true },
  ], openAsTheAppDoes);
  expect(failure).toBeNull();
});
