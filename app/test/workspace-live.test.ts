import { afterEach, describe, expect, test } from 'bun:test';
import {
  IDLE_MS, insidePath, installWorkspaceLive, isFramed, planChange, readActivity, readLoaded, reloadBlocker, workspacePath,
  type LiveHelpers, type LoadedDocument, type PageActivity,
} from '../src/workspace-live.ts';
import { nextServerStart } from '../src/server/workspace.ts';
import { mkdtempSync, rmSync as removeFolder } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

const helpers: LiveHelpers = { blocker: reloadBlocker, read: readActivity, plan: planChange, loaded: readLoaded, pathOf: workspacePath, isFramed, inside: insidePath };
const ORIGIN = 'http://127.0.0.1:8801';

const idle: PageActivity = { idleFor: IDLE_MS + 1, editing: false, selecting: false, dialog: false };

describe('when the Workspace page may reload under the owner', () => {
  test('only when nothing says the owner is using it', () => {
    expect(reloadBlocker(idle, IDLE_MS)).toBeNull();
    expect(reloadBlocker({ ...idle, idleFor: 2000 }, IDLE_MS)).toBe('active');
    expect(reloadBlocker({ ...idle, editing: true }, IDLE_MS)).toBe('editing');
    expect(reloadBlocker({ ...idle, selecting: true }, IDLE_MS)).toBe('selecting');
    expect(reloadBlocker({ ...idle, dialog: true }, IDLE_MS)).toBe('dialog');
    // Long idle does not outweigh half-typed text.
    expect(reloadBlocker({ ...idle, idleFor: 60 * 60_000, editing: true }, IDLE_MS)).toBe('editing');
  });
});

/** A document with just enough of the DOM for `readActivity`. */
function fakeDocument(options: { active?: Record<string, unknown> | null; selection?: string; open?: string[] } = {}) {
  const element = (fields: Record<string, unknown>) => ({
    tagName: 'DIV', hidden: false, isContentEditable: false,
    getAttribute: (name: string) => (fields.attributes as Record<string, string> | undefined)?.[name] ?? null,
    getClientRects: () => [{}],
    ...fields,
  });
  return {
    activeElement: options.active === undefined ? element({ tagName: 'BODY' }) : options.active && element(options.active),
    getSelection: () => ({ isCollapsed: !options.selection, toString: () => options.selection ?? '' }),
    querySelectorAll: (selector: string) => (options.open ?? []).includes(selector) ? [element({})] : [],
  } as unknown as Document;
}

describe('reading what the owner is doing in the page', () => {
  test('text fields, text areas, selects and contenteditable count as typing; buttons and checkboxes do not', () => {
    const editing = (active: Record<string, unknown>) => readActivity(fakeDocument({ active }), 0, 1).editing;
    expect(editing({ tagName: 'INPUT', attributes: {} })).toBe(true);
    expect(editing({ tagName: 'INPUT', attributes: { type: 'search' } })).toBe(true);
    expect(editing({ tagName: 'TEXTAREA' })).toBe(true);
    expect(editing({ tagName: 'SELECT' })).toBe(true);
    expect(editing({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(editing({ tagName: 'INPUT', attributes: { type: 'checkbox' } })).toBe(false);
    expect(editing({ tagName: 'BUTTON' })).toBe(false);
    expect(readActivity(fakeDocument({ active: null }), 0, 1).editing).toBe(false);
  });

  test('a field inside a web component counts too', () => {
    const inner = { tagName: 'TEXTAREA', getAttribute: () => null };
    const doc = fakeDocument({ active: { tagName: 'MY-EDITOR', shadowRoot: { activeElement: inner } } });
    expect(readActivity(doc, 0, 1).editing).toBe(true);
  });

  test('selected text, open dialogs and menus, and recent input', () => {
    expect(readActivity(fakeDocument({ selection: 'some words' }), 0, 1).selecting).toBe(true);
    expect(readActivity(fakeDocument({ selection: '' }), 0, 1).selecting).toBe(false);
    for (const selector of ['dialog[open]', '[aria-modal="true"]', '[role="menu"]', ':popover-open']) {
      expect(readActivity(fakeDocument({ open: [selector] }), 0, 1).dialog).toBe(true);
    }
    expect(readActivity(fakeDocument(), 0, 1).dialog).toBe(false);
    expect(readActivity(fakeDocument(), 1000, 4000).idleFor).toBe(3000);
  });
});

/** Globals the page script uses, swapped for stand-ins until the test ends. */
const originals = new Map<string, PropertyDescriptor | undefined>();
const realNow = Date.now;
function stubGlobals(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}
function restoreGlobals() {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key];
  }
  originals.clear();
  Date.now = realNow;
}

/** Runs the page script against stand-ins for the browser, and drives it with server events. */
const settled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** A `<link rel="stylesheet">` stand-in that records being swapped. `fire` loads it (or fails); `sheet` null: it loaded no styles. */
interface FakeLink { id: string; href: string; removed: boolean; sheet?: unknown; attributes: Set<string>; fire(type: string): void }
function fakeLinks(paths: string[]) {
  const links: FakeLink[] = [];
  const make = (href: string, id = '', attributes: string[] = []): FakeLink => {
    const handlers = new Map<string, () => void>();
    const link = {
      id, href, removed: false, attributes: new Set(attributes),
      get isConnected() { return links.includes(link as unknown as FakeLink); },
      cloneNode: () => make(link.href, link.id, [...link.attributes]),
      hasAttribute: (name: string) => link.attributes.has(name),
      setAttribute: (name: string) => link.attributes.add(name),
      removeAttribute: (name: string) => link.attributes.delete(name),
      after: (next: FakeLink) => links.splice(links.indexOf(link as unknown as FakeLink) + 1, 0, next),
      remove: () => {
        link.removed = true;
        const index = links.indexOf(link as unknown as FakeLink);
        if (index !== -1) links.splice(index, 1);
      },
      addEventListener: (type: string, run: () => void) => handlers.set(type, run),
      fire: (type: string) => handlers.get(type)?.(),
    };
    return link as unknown as FakeLink;
  };
  links.push(...paths.map((path) => make(`${ORIGIN}/${path}`)));
  return links;
}

/** A window for a frame inside the page: its document, what it loaded, and its parent. */
function fakeFrame(options: { loaded?: string[]; stylesheets?: string[]; doc?: Document; path?: string } = {}) {
  const doc = options.doc ?? fakeDocument();
  const links = fakeLinks(options.stylesheets ?? []);
  const select = doc.querySelectorAll.bind(doc);
  Object.assign(doc, {
    querySelectorAll: (selector: string) => selector.startsWith('link[') ? [...links] : select(selector),
    getElementById: () => null,
  });
  const path = options.path ?? 'widgets/a/index.html';
  return {
    links,
    window: {
      document: doc, frames: [],
      location: { origin: ORIGIN, href: `${ORIGIN}/${path}` },
      performance: { getEntriesByType: () => [`${ORIGIN}/${path}`, ...(options.loaded ?? []).map((file) => `${ORIGIN}/${file}`)].map((name) => ({ name })) },
    } as unknown as Window,
  };
}

function page(options: {
  served?: string; doc?: Document; changes?: unknown;
  /** Workspace files the page loaded (its resource timing), and those it has as <link rel="stylesheet">. */
  loaded?: string[]; stylesheets?: string[];
  /** The page opted in to taking changes itself. */
  events?: boolean;
  frames?: Window[];
  /** The page is itself a frame in a Workspace page: its parent's live helper. */
  parent?: { touched(): void };
  /** Answers `/__kansei/changes?since=…` (the URL is passed), in place of `changes`. */
  fetch?: (url: string) => Promise<unknown>;
} = {}) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  /** Timeouts the script set (a catch-up asked again), run by the test with `later()`. */
  const timeouts = new Map<number, () => void>();
  let timeoutId = 0;
  /** What each catch-up asked (`/__kansei/changes?since=…`). */
  const asked: number[] = [];
  const sourceListeners = new Map<string, ((event: unknown) => void)[]>();
  const appended: unknown[] = [];
  const timers: (() => void)[] = [];
  const heard: { paths: string[]; seq: number; truncated: boolean; mode: string }[] = [];
  let sources = 0;
  let reloads = 0;
  /** The server's state version, for stamping events as it does (see `StateStamp`): after the page's own. */
  let version = Number((options.served ?? 'e1:5').split(':')[2]) || 0;
  const stamped = (data: unknown) => {
    const news = data as { epoch?: string; version?: number };
    return 'version' in news ? news : { epoch: (options.served ?? 'e1:5').split(':')[0], ...news, version: ++version };
  };
  let now = 100_000;
  const doc = options.doc ?? fakeDocument();
  const links = fakeLinks(options.stylesheets ?? []);
  const select = doc.querySelectorAll.bind(doc);
  Object.assign(doc, {
    createElement: () => {
      const root = { innerHTML: '', querySelector: () => ({ addEventListener: (_: string, run: () => void) => { root.click = run; } }), click: () => {} };
      return { attachShadow: () => root, root };
    },
    documentElement: { appendChild: (node: unknown) => appended.push(node) },
    querySelectorAll: (selector: string) => selector.startsWith('link[') ? [...links] : select(selector),
    querySelector: (selector: string) => selector.startsWith('meta[') && options.events
      ? { getAttribute: (name: string) => name === 'content' ? 'events' : null } : null,
    getElementById: () => null,
  });
  const self = globalThis as unknown as Record<string, unknown>;
  stubGlobals({
    document: doc,
    location: { reload: () => { reloads += 1; }, pathname: '/', search: '', origin: ORIGIN, href: `${ORIGIN}/` },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: (type: string, run: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), run]),
    dispatchEvent: (event: CustomEvent) => { if (event.type === 'kansei:workspace-changed') heard.push(event.detail); return true; },
    performance: {
      getEntriesByType: (type: string) => type === 'resource' ? (options.loaded ?? ['app.js']).map((file) => ({ name: `${ORIGIN}/${file}` })) : [],
      setResourceTimingBufferSize: () => {}, addEventListener: () => {},
    },
    frames: options.frames ?? [],
    parent: options.parent ? { location: { origin: ORIGIN }, __kanseiLive: options.parent } : globalThis,
    kansei: undefined, __kanseiLive: undefined, __kanseiTimingFull: undefined,
    EventSource: class {
      constructor() { sources += 1; }
      addEventListener(type: string, run: (event: unknown) => void) { sourceListeners.set(type, [...(sourceListeners.get(type) ?? []), run]); }
    },
    // A promise for `changes` holds the answer back until the test settles it.
    setTimeout: (run: () => void) => { timeouts.set(++timeoutId, run); return timeoutId; },
    clearTimeout: (id: number) => { timeouts.delete(id); },
    // An answer is given the rest of the server's shape (`WorkspaceChange`): no paths, an old state version. A
    // `Response` is passed on as it is (an error status, a body that is not an answer).
    fetch: async (url: string) => {
      asked.push(Number(new URL(url, ORIGIN).searchParams.get('since')));
      const answer = options.fetch ? await options.fetch(url) : (await options.changes) ?? { epoch: (options.served ?? 'e1:5').split(':')[0], version, seq: 0 };
      if (answer instanceof Response) return answer;
      return { ok: true, status: 200, json: async () => ({ version: 0, paths: [], truncated: false, mode: 'auto', running: false, ...(answer as object) }) };
    },
    setInterval: (run: () => void) => { timers.push(run); return timers.length; },
    clearInterval: () => { timers.length = 0; },
  });
  Date.now = () => now;
  installWorkspaceLive(options.served ?? 'e1:5', IDLE_MS, helpers);
  return {
    get reloads() { return reloads; },
    get chips() { return appended.length; },
    get sources() { return sources; },
    /** What an opted-in page heard (`kansei:workspace-changed`). */
    heard, links,
    asked,
    /** Runs the timeouts set so far, then lets what they started settle. */
    later: async () => { const due = [...timeouts.values()]; timeouts.clear(); due.forEach((run) => run()); await settled(); },
    live: () => (self.kansei as { live: { reload(options?: { now?: boolean }): void; uses(path: string, target?: Window): boolean; framed: boolean } }).live,
    chipClick: () => (appended[0] as { root: { click(): void } }).root.click(),
    send: (data: unknown) => sourceListeners.get('workspace.changed')!.forEach((listener) => listener({ data: JSON.stringify(stamped(data)) })),
    /** Any other server event. A script that does not listen for it ignores it, as a browser would. */
    emit: (type: string, data: unknown) => (sourceListeners.get(type) ?? []).forEach((listener) => listener({ data: JSON.stringify(stamped(data)) })),
    /** The event stream connected; the script then asks what it missed (an async fetch, so await this). */
    connect: async () => { (sourceListeners.get('open') ?? []).forEach((listener) => listener({})); await settled(); },
    /** Lets pending promises (an answer released by the test) run. */
    settled,
    input: () => listeners.get('keydown')!.forEach((listener) => listener({})),
    wait: (ms: number) => { now += ms; },
    tick: () => [...timers].forEach((timer) => timer()),
  };
}

describe('the page script', () => {
  afterEach(restoreGlobals);

  test('reloads straight away for a change when the owner is not using the page', () => {
    const p = page();
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    expect(p.reloads).toBe(1);
    expect(p.chips).toBe(0);
  });

  test('ignores a change the page already shows, unless the server started again since', () => {
    const p = page({ served: 'e1:9' });
    p.send({ epoch: 'e1', seq: 9, mode: 'auto' });
    p.send({ epoch: 'e1', seq: 0, mode: 'auto' });
    expect(p.reloads).toBe(0);
    p.send({ epoch: 'e2', seq: 1, mode: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('while the owner types, offers a reload, then reloads once they have left the page alone', () => {
    const p = page();
    p.input();
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    p.wait(IDLE_MS / 2);
    p.input();
    p.wait(IDLE_MS - 1000);
    p.tick();
    expect(p.reloads).toBe(0);
    // A second change while the chip shows does not add another.
    p.send({ epoch: 'e1', seq: 7, mode: 'auto' });
    expect(p.chips).toBe(1);
    p.wait(2000);
    p.tick();
    expect(p.reloads).toBe(1);
  });

  test('a focused text field keeps the chip up however long the owner is away', () => {
    const p = page({ doc: fakeDocument({ active: { tagName: 'TEXTAREA' } }) });
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    p.wait(10 * 60_000);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    p.chipClick();
    expect(p.reloads).toBe(1);
  });

  test('with reloads by hand only, it only offers one', () => {
    const p = page();
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'manual' });
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    p.wait(60_000);
    p.tick();
    expect(p.reloads).toBe(0);
    p.chipClick();
    expect(p.reloads).toBe(1);
  });

  // Regressions found in QA (2026-11-28).

  test('a reload waiting from an earlier change does not happen while a new turn runs', () => {
    const p = page();
    p.input();
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    expect(p.chips).toBe(1);
    // The next agent's turn starts: its files may be half written.
    p.emit('workspace.turn', { running: true });
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    // Once it ends, the waiting reload goes ahead (the owner is still away).
    p.emit('workspace.turn', { running: false });
    expect(p.reloads).toBe(1);
  });

  test('a change told while a turn is running (a page catching up) waits for the turn too', async () => {
    const p = page({ changes: { epoch: 'e1', version: 1, seq: 8, mode: 'auto', running: true } });
    await p.connect();
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
  });

  test('switching to reloading by hand disarms a waiting reload', () => {
    const active = { tagName: 'TEXTAREA', getAttribute: () => null };
    const doc = fakeDocument();
    (doc as { activeElement: unknown }).activeElement = active;
    const p = page({ doc });
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    expect(p.chips).toBe(1);
    p.emit('workspace.mode', { mode: 'manual' });
    // The owner leaves the field (unsaved text still in it) and the page alone.
    (doc as { activeElement: unknown }).activeElement = null;
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    // Back to automatic: the waiting reload follows that choice too.
    p.emit('workspace.mode', { mode: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('a server that started again since the page was served offers a reload', async () => {
    // Kansei restarted mid-turn after writing files: the new server's count is 0, but the page may be out of date.
    const p = page({ served: 'e1:5', changes: { epoch: 'e2', version: 0, seq: 0, mode: 'manual', running: false } });
    await p.connect();
    expect(p.chips).toBe(1);
    expect(p.reloads).toBe(0);
    p.chipClick();
    expect(p.reloads).toBe(1);
  });

  test('the same server with nothing new leaves the page alone on connecting', async () => {
    const p = page({ served: 'e1:5', changes: { epoch: 'e1', version: 0, seq: 5, mode: 'auto', running: false } });
    await p.connect();
    expect(p.chips).toBe(0);
    expect(p.reloads).toBe(0);
  });

  // Regression found in QA (2026-11-28, second pass): an answer held up behind newer events must not undo them.

  test('a late answer about the state cannot undo the newer events it arrives after', async () => {
    let release: (value: unknown) => void = () => {};
    const held = new Promise((resolve) => { release = resolve; });
    // Served at state 3, with a change (seq 6) already told that the page has not loaded.
    const p = page({ served: 'e1:5:3', changes: held });
    await p.connect(); // asks /__kansei/changes; the answer is held up
    p.emit('workspace.mode', { epoch: 'e1', version: 4, mode: 'manual' });
    p.emit('workspace.turn', { epoch: 'e1', version: 5, running: true });
    // The answer, from before both, arrives last: automatic and no turn running.
    release({ epoch: 'e1', version: 3, seq: 6, mode: 'auto', running: false });
    await p.settled();
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    // Its news of the change still counts: the page offers the reload.
    expect(p.chips).toBe(1);
    // The turn ends; the owner chose to reload by hand, so still nothing until they click.
    p.emit('workspace.turn', { epoch: 'e1', version: 6, running: false });
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    p.chipClick();
    expect(p.reloads).toBe(1);
  });

  test('a page served during a turn knows it from the start', () => {
    const p = page({ served: 'e1:5:2:auto:1' });
    p.send({ epoch: 'e1', version: 2, seq: 6, mode: 'auto' }); // the same state: changes nothing about the turn
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    p.emit('workspace.turn', { epoch: 'e1', version: 3, running: false });
    expect(p.reloads).toBe(1);
  });

  test('news from an earlier generation than the page was served by is ignored', async () => {
    const p = page({ served: 'g2-a:5:1', changes: { epoch: 'g1-a', version: 9, seq: 9, mode: 'auto', running: false } });
    await p.connect();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(0);
  });

  // QA no-go on dfc9620 (round 6): epochs were times, the clock was set back, and the page ignored the new server.
  test('a server start that is not in order with the page’s is taken for a newer one, never ignored', async () => {
    // Clock-like epochs, the new one ten minutes lower; and a lost record (a new lineage, its count lower).
    for (const [served, next] of [['mx53inh2', 'mx5362dd'], ['g9-a', 'g1-b']]) {
      restoreGlobals();
      const p = page({ served: `${served}:5:1:auto:0`, loaded: ['app.js'], changes: { epoch: next, version: 0, seq: 0, mode: 'auto', running: false } });
      await p.connect();
      expect(p.reloads).toBe(1);
      restoreGlobals();
      const q = page({ events: true, served: `${served}:5:1:auto:0` });
      q.send({ epoch: next, version: 0, seq: 1, paths: ['app.js'], mode: 'auto' });
      expect(q.heard).toEqual([{ paths: [], seq: 7, truncated: true, mode: 'auto' }]);
    }
  });

  // Found by the end-to-end test: an old start's answer was ignored, but the changes waiting for it waited for ever.
  test('a catch-up answered by a start the page has moved on from still lets the changes waiting for it through', async () => {
    let release: (value: unknown) => void = () => {};
    const p = page({ events: true, served: 'g1-a:0', changes: new Promise((resolve) => { release = resolve; }) });
    await p.connect();
    p.send({ epoch: 'g2-a', version: 0, seq: 1, paths: ['a.js'], mode: 'auto' });
    expect(p.heard).toEqual([]);
    release({ epoch: 'g1-a', version: 0, seq: 0 });
    await p.settled();
    expect(p.heard).toEqual([{ paths: [], seq: 2, truncated: true, mode: 'auto' }]);
    restoreGlobals();
    // The same for an ordinary page in manual mode: its chip, not silence.
    let hold: (value: unknown) => void = () => {};
    const q = page({ loaded: ['app.js'], served: 'g1-a:0:0:manual:0', changes: new Promise((resolve) => { hold = resolve; }) });
    await q.connect();
    q.send({ epoch: 'g2-a', version: 0, seq: 1, paths: ['app.js'], mode: 'manual' });
    hold({ epoch: 'g1-a', version: 0, seq: 0 });
    await q.settled();
    expect(q.chips).toBe(1);
    expect(q.reloads).toBe(0);
  });

  test('once the page has moved on to a new lineage, the old lineage is old news', async () => {
    const p = page({ events: true, served: 'g9-a:5:1:auto:0' });
    p.send({ epoch: 'g1-b', version: 0, seq: 1, paths: ['a.js'], mode: 'auto' });
    // A late event from the old lineage's next start (never heard before) must not take the page back.
    p.send({ epoch: 'g10-a', version: 0, seq: 3, paths: ['old.js'], mode: 'auto' });
    p.send({ epoch: 'g1-b', version: 1, seq: 2, paths: ['b.js'], mode: 'auto' });
    expect(p.heard.map((change) => [change.paths, change.truncated])).toEqual([[[], true], [['b.js'], false]]);
  });
});


describe('which files a page uses, and what it does about a change to them', () => {
  const doc = (loaded: string[], stylesheets: string[] = []): LoadedDocument => ({ loaded, stylesheets });

  test('workspace paths from URLs on the page’s origin', () => {
    expect(workspacePath(`${ORIGIN}/widgets/a/a.js?v=2`, ORIGIN)).toBe('widgets/a/a.js');
    expect(workspacePath(`${ORIGIN}/`, ORIGIN)).toBe('index.html');
    expect(workspacePath(`${ORIGIN}/widgets/a/`, ORIGIN)).toBe('widgets/a/index.html');
    expect(workspacePath(`${ORIGIN}/my%20notes.css`, ORIGIN)).toBe('my notes.css');
    expect(workspacePath('https://cdn.example.com/lib.js', ORIGIN)).toBe('');
  });

  test('files the page never loaded change nothing; a loaded script, an HTML file or a folder of loaded files reloads', () => {
    const page = [doc(['index.html', 'styles.css', 'app.js', 'widgets/a/a.js'], ['styles.css'])];
    expect(planChange(['server.ts', 'notes/plan.md', 'AGENTS.md'], false, page)).toEqual({ kind: 'ignore' });
    expect(planChange(['server.ts', 'app.js'], false, page)).toEqual({ kind: 'reload' });
    expect(planChange(['other.html'], false, page)).toEqual({ kind: 'reload' });
    expect(planChange(['widgets/a'], false, page)).toEqual({ kind: 'reload' });
    expect(planChange(['widgets/b'], false, page)).toEqual({ kind: 'ignore' });
  });

  test('only linked stylesheets changed: they are swapped, wherever they are linked; one pulled in by @import is not', () => {
    const page = [doc(['index.html', 'styles.css', 'theme.css'], ['styles.css']), doc(['widgets/a/index.html', 'styles.css', 'widgets/a/a.css'], ['styles.css', 'widgets/a/a.css'])];
    expect(planChange(['styles.css', 'widgets/a/a.css', 'README.md'], false, page)).toEqual({ kind: 'swap', stylesheets: ['styles.css', 'widgets/a/a.css'] });
    // theme.css came in by @import from styles.css: no <link> to swap.
    expect(planChange(['theme.css'], false, page)).toEqual({ kind: 'reload' });
    expect(planChange(['styles.css', 'app.js'], false, [doc(['styles.css', 'app.js'], ['styles.css'])])).toEqual({ kind: 'reload' });
  });

  test('too many changes, or not knowing what the page loaded, reloads', () => {
    const page = [doc(['index.html'])];
    expect(planChange(['notes.md'], true, page)).toEqual({ kind: 'reload' });
    expect(planChange(['notes.md'], false, null)).toEqual({ kind: 'reload' });
    expect(planChange([], false, page)).toEqual({ kind: 'reload' });
  });

  test('what the page and its same-origin frames loaded, from resource timing', () => {
    const frame = fakeFrame({ loaded: ['widgets/a/a.js'], stylesheets: ['widgets/a/a.css'] });
    const top = {
      document: { querySelectorAll: () => fakeLinks(['styles.css']) },
      location: { origin: ORIGIN, href: `${ORIGIN}/` },
      performance: { getEntriesByType: () => [{ name: `${ORIGIN}/styles.css` }, { name: 'https://cdn.example.com/x.js' }] },
      frames: [frame.window, { get document(): Document { throw new Error('cross-origin'); } }],
    } as unknown as Window;
    expect(readLoaded(top, workspacePath)).toEqual([
      { loaded: ['index.html', 'styles.css'], stylesheets: ['styles.css'] },
      { loaded: ['widgets/a/index.html', 'widgets/a/a.js'], stylesheets: ['widgets/a/a.css'] },
    ]);
    (frame.window as unknown as { __kanseiTimingFull: boolean }).__kanseiTimingFull = true;
    expect(readLoaded(top, workspacePath)).toBeNull();
  });
});

describe('a page that takes changes in itself', () => {
  afterEach(restoreGlobals);

  test('hears the changed files and never reloads, however idle the owner', () => {
    const p = page({ events: true, loaded: ['app.js', 'widgets/a/a.js'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['widgets/a/a.js', 'notes.md'], truncated: false, mode: 'auto' });
    expect(p.heard).toEqual([{ paths: ['widgets/a/a.js', 'notes.md'], seq: 6, truncated: false, mode: 'auto' }]);
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(0);
  });

  test('hears of too many changes as truncated, and a restarted server as truncated with no paths', async () => {
    const p = page({ events: true, changes: { epoch: 'e2', version: 0, seq: 0, mode: 'auto', running: false } });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.js'], truncated: true, mode: 'auto' });
    expect(p.heard.at(-1)).toMatchObject({ paths: ['a.js'], truncated: true });
    await p.connect();
    expect(p.heard.at(-1)).toMatchObject({ paths: [], truncated: true });
    expect(p.reloads).toBe(0);
  });

  test('waits for a running turn, and hears once when it ends', async () => {
    const p = page({ events: true, changes: { epoch: 'e1', version: 1, seq: 8, paths: ['a.js'], truncated: false, mode: 'auto', running: true } });
    await p.connect();
    expect(p.heard).toEqual([]);
    p.emit('workspace.turn', { running: false });
    expect(p.heard).toEqual([{ paths: ['a.js'], seq: 8, truncated: false, mode: 'auto' }]);
    p.emit('workspace.turn', { running: true });
    p.emit('workspace.turn', { running: false });
    expect(p.heard.length).toBe(1);
  });

  test('a catch-up names every file changed since what the page heard, and is not heard twice', async () => {
    const p = page({ events: true, served: 'e1:5:1', changes: { epoch: 'e1', version: 1, seq: 9, paths: ['a.js', 'b.js'], truncated: false, mode: 'auto', running: false } });
    await p.connect();
    expect(p.heard).toEqual([{ paths: ['a.js', 'b.js'], seq: 9, truncated: false, mode: 'auto' }]);
    p.send({ epoch: 'e1', seq: 9, paths: ['b.js'], mode: 'auto' });
    expect(p.heard.length).toBe(1);
  });

  test('can fall back to a full reload: under the usual rules, or straight away', () => {
    const p = page({ events: true });
    p.input();
    p.live().reload();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    p.wait(IDLE_MS + 1000);
    p.tick();
    expect(p.reloads).toBe(1);
    p.live().reload({ now: true });
    expect(p.reloads).toBe(2);
  });

  test('can tell which of its frames use a changed file', () => {
    const a = fakeFrame({ loaded: ['widgets/a/a.js'], path: 'widgets/a/index.html' });
    const b = fakeFrame({ loaded: ['widgets/b/b.js'], path: 'widgets/b/index.html' });
    const p = page({ events: true, frames: [a.window, b.window] });
    expect(p.live().uses('widgets/a/a.js', a.window)).toBe(true);
    expect(p.live().uses('widgets/a/a.js', b.window)).toBe(false);
    expect(p.live().uses('widgets/b', b.window)).toBe(true);
    expect(p.live().uses('widgets/a/a.js')).toBe(true);
  });
});

describe('a page that has not opted in', () => {
  afterEach(restoreGlobals);

  test('a change to files it never loaded (server code, notes) leaves it alone', () => {
    const p = page({ loaded: ['app.js'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['server.ts', 'notes.md'], mode: 'auto' });
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(0);
    // A script it loaded does reload it.
    p.send({ epoch: 'e1', seq: 7, paths: ['app.js'], mode: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('a change only to its linked stylesheets swaps them in place, new before old', () => {
    const p = page({ loaded: ['app.js', 'styles.css', 'widgets/a/a.css'], stylesheets: ['styles.css', 'widgets/a/a.css'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['widgets/a/a.css'], mode: 'auto' });
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(0);
    expect(p.links.map((link) => link.href)).toEqual([
      `${ORIGIN}/styles.css`, `${ORIGIN}/widgets/a/a.css`, `${ORIGIN}/widgets/a/a.css?kansei=100000`,
    ]);
    p.links[2]!.fire('load');
    expect(p.links.map((link) => link.href)).toEqual([`${ORIGIN}/styles.css`, `${ORIGIN}/widgets/a/a.css?kansei=100000`]);
    expect(p.links[1]!.attributes.has('data-kansei-swap')).toBe(false);
  });

  test('swaps a stylesheet in a frame too, and waits for a running turn to do it', async () => {
    const frame = fakeFrame({ loaded: ['widgets/a/a.css'], stylesheets: ['widgets/a/a.css'] });
    const p = page({ loaded: ['app.js'], frames: [frame.window], changes: { epoch: 'e1', version: 1, seq: 8, paths: ['widgets/a/a.css'], truncated: false, mode: 'auto', running: true } });
    await p.connect();
    expect(frame.links.length).toBe(1);
    p.emit('workspace.turn', { running: false });
    expect(frame.links.map((link) => link.href)).toEqual([`${ORIGIN}/widgets/a/a.css`, `${ORIGIN}/widgets/a/a.css?kansei=100000`]);
    expect(p.reloads).toBe(0);
  });

  test('a change to a file a frame loaded reloads the page', () => {
    const frame = fakeFrame({ loaded: ['widgets/a/a.js'] });
    const p = page({ loaded: ['app.js'], frames: [frame.window] });
    p.send({ epoch: 'e1', seq: 6, paths: ['widgets/a/a.js'], mode: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('more changes than the server names reloads, whatever they were', () => {
    const p = page({ loaded: ['app.js'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['notes.md'], truncated: true, mode: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('the owner typing in a frame keeps it from reloading under them', () => {
    const inner = fakeDocument({ active: { tagName: 'TEXTAREA' } });
    const doc = fakeDocument({ active: { tagName: 'IFRAME', contentDocument: inner } });
    const p = page({ doc, loaded: ['app.js'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['app.js'], mode: 'auto' });
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
  });
});

describe('a frame inside a Workspace page', () => {
  afterEach(restoreGlobals);

  test('leaves changes to the page around it: no event stream, no reload, no chip; input counts as the page’s', () => {
    let touches = 0;
    const p = page({ parent: { touched: () => { touches += 1; } } });
    expect(p.sources).toBe(0);
    expect(p.live().framed).toBe(true);
    p.input();
    expect(touches).toBe(1);
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(0);
    // Its own reload is its own, straight away (the page around it asked for it).
    p.live().reload();
    expect(p.reloads).toBe(1);
  });

  test('a page framed by Kansei itself (another origin) is not a frame here', () => {
    const crossOrigin = { get location(): Location { throw new Error('cross-origin'); } };
    expect(isFramed({ parent: crossOrigin, location: { origin: ORIGIN } } as unknown as Window)).toBe(false);
    const self = { location: { origin: ORIGIN } } as unknown as Window & { parent: Window };
    self.parent = self;
    expect(isFramed(self)).toBe(false);
    expect(isFramed({ parent: { location: { origin: ORIGIN } }, location: { origin: ORIGIN } } as unknown as Window)).toBe(true);
  });
});

// QA no-go on b2b9622 (2026-12-01): regressions for each repro, and the interleavings found auditing them.

describe('swapping a stylesheet', () => {
  afterEach(restoreGlobals);
  const links = (p: ReturnType<typeof page>) => p.links.map((link) => link.href.replace(ORIGIN + '/', ''));

  test('a second change to the same file while the first swap loads replaces it: never two new links for one file', () => {
    const p = page({ loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.css'], mode: 'auto' });
    const first = p.links[1]!;
    expect(links(p)).toEqual(['a.css', 'a.css?kansei=100000']);
    p.wait(5);
    p.send({ epoch: 'e1', seq: 7, paths: ['a.css'], mode: 'auto' });
    expect(links(p)).toEqual(['a.css', 'a.css?kansei=100005']);
    // The first one's answer arrives late: it changes nothing.
    first.fire('load');
    expect(links(p)).toEqual(['a.css', 'a.css?kansei=100005']);
    p.links[1]!.fire('load');
    expect(links(p)).toEqual(['a.css?kansei=100005']);
    expect(p.reloads).toBe(0);
  });

  test('a stylesheet swapped before is swapped again from its replacement', () => {
    const p = page({ loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.css'], mode: 'auto' });
    p.links[1]!.fire('load');
    p.wait(5);
    p.send({ epoch: 'e1', seq: 7, paths: ['a.css'], mode: 'auto' });
    expect(links(p)).toEqual(['a.css?kansei=100000', 'a.css?kansei=100005']);
    p.links[1]!.fire('load');
    expect(links(p)).toEqual(['a.css?kansei=100005']);
  });

  test('a replacement that fails (an error status) keeps the working stylesheet and reloads instead', () => {
    const p = page({ loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    p.input(); // the owner is using the page, so the reload waits
    p.send({ epoch: 'e1', seq: 6, paths: ['a.css'], mode: 'auto' });
    p.links[1]!.fire('error');
    expect(links(p)).toEqual(['a.css']);
    expect(p.links[0]!.removed).toBe(false);
    expect(p.chips).toBe(1);
    p.wait(IDLE_MS + 1000);
    p.tick();
    expect(p.reloads).toBe(1);
  });

  test('a replacement that loads no styles counts as failed', () => {
    const p = page({ loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.css'], mode: 'manual' });
    p.links[1]!.sheet = null;
    p.links[1]!.fire('load');
    expect(links(p)).toEqual(['a.css']);
    expect(p.chips).toBe(1);
  });

  test('every stylesheet of a change is swapped, each on its own', () => {
    const p = page({ loaded: ['app.js', 'a.css', 'b.css'], stylesheets: ['a.css', 'b.css'] });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.css', 'b.css'], mode: 'auto' });
    p.links[1]!.fire('load');
    p.links.find((link) => link.href.includes('b.css?'))!.fire('load');
    expect(links(p)).toEqual(['a.css?kansei=100000', 'b.css?kansei=100000']);
    expect(p.reloads).toBe(0);
  });
});

describe('telling an opted-in page its changes in order', () => {
  afterEach(restoreGlobals);
  const seqs = (p: ReturnType<typeof page>) => p.heard.map((change) => change.seq);

  test('a catch-up answered after a newer event: one change with both, at the newer count', async () => {
    let release: (value: unknown) => void = () => {};
    const p = page({ events: true, served: 'e1:5', changes: new Promise((resolve) => { release = resolve; }) });
    await p.connect(); // asks what it missed since 5; the answer (A, at 6) is held up
    p.send({ epoch: 'e1', seq: 7, paths: ['b.js'], mode: 'auto' });
    expect(p.heard).toEqual([]);
    release({ epoch: 'e1', seq: 6, paths: ['a.js'], truncated: false, mode: 'auto', running: false });
    await p.settled();
    expect(p.heard).toEqual([{ paths: ['b.js', 'a.js'], seq: 7, truncated: false, mode: 'auto' }]);
  });

  test('a catch-up at the same count as an event already heard joins it, rather than repeating the count', async () => {
    let release: (value: unknown) => void = () => {};
    const p = page({ events: true, served: 'e1:5', changes: new Promise((resolve) => { release = resolve; }) });
    await p.connect();
    p.send({ epoch: 'e1', seq: 9, paths: ['b.js'], mode: 'auto' });
    release({ epoch: 'e1', seq: 9, paths: ['a.js', 'b.js'], truncated: false, mode: 'auto', running: false });
    await p.settled();
    expect(p.heard).toEqual([{ paths: ['b.js', 'a.js'], seq: 9, truncated: false, mode: 'auto' }]);
  });

  test('two catch-ups on their way (reconnecting twice): changes wait for both', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const p = page({ events: true, served: 'e1:5', fetch: () => new Promise((resolve) => answers.push(resolve)) });
    await p.connect();
    await p.connect();
    p.send({ epoch: 'e1', seq: 8, paths: ['c.js'], mode: 'auto' });
    answers[1]!({ epoch: 'e1', seq: 7, paths: ['a.js', 'b.js'], truncated: false });
    await p.settled();
    expect(p.heard).toEqual([]);
    answers[0]!({ epoch: 'e1', seq: 6, paths: ['a.js'], truncated: false });
    await p.settled();
    expect(seqs(p)).toEqual([8]);
    expect(p.heard[0]!.paths.sort()).toEqual(['a.js', 'b.js', 'c.js']);
  });

  test('a catch-up that fails lets the changes waiting for it through', async () => {
    let fail: (error: unknown) => void = () => {};
    const p = page({ events: true, fetch: () => new Promise((_, reject) => { fail = reject; }) });
    await p.connect();
    p.send({ epoch: 'e1', seq: 6, paths: ['a.js'], mode: 'auto' });
    expect(p.heard).toEqual([]);
    fail(new Error('offline'));
    await p.settled();
    expect(seqs(p)).toEqual([6]);
  });

  test('after Kansei restarts, the count carries on upward: truncated first, then the new server’s changes', async () => {
    const p = page({ events: true, served: 'e1:5', changes: { epoch: 'e2', version: 0, seq: 0, mode: 'auto', running: false } });
    p.send({ epoch: 'e1', seq: 9, paths: ['a.js'], mode: 'auto' });
    await p.connect();
    p.send({ epoch: 'e2', seq: 1, paths: ['b.js'], mode: 'auto' });
    // A late event from the old server is old news.
    p.send({ epoch: 'e1', seq: 10, paths: ['c.js'], mode: 'auto' });
    expect(p.heard).toEqual([
      { paths: ['a.js'], seq: 9, truncated: false, mode: 'auto' },
      { paths: [], seq: 10, truncated: true, mode: 'auto' },
      { paths: ['b.js'], seq: 11, truncated: false, mode: 'auto' },
    ]);
  });

  test('a restart heard while a change waits for a turn: one truncated change, above anything told', async () => {
    const p = page({ events: true, served: 'e1:5', changes: { epoch: 'e2', version: 0, seq: 3, mode: 'auto', running: false } });
    p.emit('workspace.turn', { running: true });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.js'], mode: 'auto' });
    await p.connect();
    p.emit('workspace.turn', { epoch: 'e2', version: 1, running: false });
    expect(p.heard).toEqual([{ paths: ['a.js'], seq: 9, truncated: true, mode: 'auto' }]);
  });

  test('any interleaving of events, reconnects, late and failed answers: counts only go up, and no changed file is missed', async () => {
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let run = 0; run < 300; run++) {
      restoreGlobals();
      /** The server: its changes, each naming one file. */
      /** `told`: how many changes the page had been told when this one happened. */
      const flushes: { seq: number; path: string; told: number }[] = [];
      const answer = (since: number) => {
        const missed = flushes.filter((flush) => flush.seq > since);
        const last = flushes.at(-1);
        return { epoch: 'e1', seq: last?.seq ?? 0, paths: missed.length ? missed.map((flush) => flush.path) : last ? [last.path] : [], truncated: false };
      };
      /** Catch-ups: asked (since), then answered by the server at some point, then delivered at some later point. */
      const requests: { since: number; answer?: unknown; resolve(value: unknown): void; reject(error: unknown): void }[] = [];
      let live: { seq: number; path: string; told: number }[] = [];
      let connected = true;
      let failed = false;
      const p = page({
        events: true, served: 'e1:0',
        fetch: (url) => new Promise((resolve, reject) => requests.push({ since: Number(new URL(url, ORIGIN).searchParams.get('since')), resolve, reject })),
      });
      await p.connect();
      const step = async (kind: number) => {
        if (kind === 0) {
          const flush = { seq: (flushes.at(-1)?.seq ?? 0) + 1 + Math.floor(random() * 2), path: `f${flushes.length}.js`, told: p.heard.length };
          flushes.push(flush);
          if (connected) live.push(flush);
        } else if (kind === 1 && live.length) {
          const flush = live.shift()!;
          p.send({ epoch: 'e1', seq: flush.seq, paths: [flush.path], truncated: false, mode: 'auto' });
        } else if (kind === 2 && connected) {
          connected = false;
          live = []; // events on their way when the connection drops are lost
        } else if (kind === 3 && !connected) {
          connected = true;
          await p.connect();
        } else if (kind === 4) {
          const waiting = requests.find((request) => request.answer === undefined);
          if (waiting) waiting.answer = answer(waiting.since);
        } else if (kind === 5) {
          const index = requests.findIndex((request) => request.answer !== undefined);
          if (index !== -1) {
            const [request] = requests.splice(index, 1);
            request!.resolve(request!.answer);
            await p.settled();
          }
        } else if (kind === 6 && requests.length) {
          failed = true;
          // A catch-up times out or fails, answered by the server or not.
          const [request] = requests.splice(Math.floor(random() * requests.length), 1);
          request!.reject(new Error('timed out'));
          await p.settled();
        } else if (kind === 7) {
          await p.later(); // a failed catch-up asked again
        }
      };
      for (let i = 0; i < 50; i++) await step(Math.floor(random() * 8));
      // Everything still on its way arrives.
      if (!connected) await step(3);
      while (live.length) await step(1);
      while (requests.length) { await step(4); await step(5); }
      for (let i = 0; i < 5; i++) { await p.later(); while (requests.length) { await step(4); await step(5); } }
      const counts = p.heard.map((change) => change.seq);
      expect(counts).toEqual([...new Set(counts)].sort((a, b) => a - b));
      // Each changed file is named, or a truncated change told after it happened had the page refresh everything (which
      // reads every file as it is by then).
      const named = new Set(p.heard.flatMap((change) => change.paths));
      for (const flush of flushes) {
        const covered = named.has(flush.path) || p.heard.slice(flush.told).some((change) => change.truncated);
        if (!covered) throw new Error(`run ${run}: ${flush.path} (${flush.seq}) was never told: ${JSON.stringify(p.heard)}`);
      }
      // A truncated change only comes from a catch-up that failed.
      if (!failed) expect(p.heard.every((change) => !change.truncated)).toBe(true);
    }
  });
});

// QA no-go on 6704f3f (round 2, 2026-12-01).

describe('where a catch-up asks from', () => {
  afterEach(restoreGlobals);

  test('a catch-up that times out with a change waiting: the change is told as truncated, and the next asks from it', async () => {
    let fail: (error: unknown) => void = () => {};
    const answers: unknown[] = [];
    const p = page({ events: true, served: 'e1:23', fetch: () => answers.length
      ? Promise.resolve(answers.shift())
      : new Promise((_, reject) => { fail = reject; }) });
    // Reconnected after A (24) changed; the catch-up from 23 is held, then B (25) arrives live.
    await p.connect();
    p.send({ epoch: 'e1', seq: 25, paths: ['b.txt'], mode: 'auto' });
    fail(new Error('timed out'));
    await p.settled();
    // A is not named, so the page must refresh everything.
    expect(p.heard).toEqual([{ paths: ['b.txt'], seq: 25, truncated: true, mode: 'auto' }]);
    answers.push({ epoch: 'e1', seq: 25, paths: ['b.txt'], truncated: false });
    await p.connect();
    expect(p.asked).toEqual([23, 25]);
    expect(p.heard.length).toBe(1);
  });

  test('a catch-up that fails with nothing waiting asks again from the same place, and its answer names what was missed', async () => {
    let calls = 0;
    const p = page({ events: true, served: 'e1:23', fetch: () => ++calls === 1
      ? Promise.reject(new Error('offline'))
      : Promise.resolve({ epoch: 'e1', seq: 24, paths: ['a.txt'], truncated: false }) });
    await p.connect();
    expect(p.heard).toEqual([]);
    await p.later();
    expect(p.asked).toEqual([23, 23]);
    expect(p.heard).toEqual([{ paths: ['a.txt'], seq: 24, truncated: false, mode: 'auto' }]);
  });

  test('a live change heard across a gap (a catch-up failed, not yet asked again) is told as truncated', async () => {
    const p = page({ events: true, served: 'e1:23', fetch: () => Promise.reject(new Error('offline')) });
    await p.connect();
    p.send({ epoch: 'e1', seq: 25, paths: ['b.txt'], mode: 'auto' });
    expect(p.heard).toEqual([{ paths: ['b.txt'], seq: 25, truncated: true, mode: 'auto' }]);
    // Nothing is missing after that: the next live change is whole.
    p.send({ epoch: 'e1', seq: 26, paths: ['c.txt'], mode: 'auto' });
    expect(p.heard.at(-1)).toEqual({ paths: ['c.txt'], seq: 26, truncated: false, mode: 'auto' });
  });

  test('a live change never moves where the next catch-up asks from past a gap', async () => {
    let fail: (error: unknown) => void = () => {};
    const p = page({ events: true, served: 'e1:23', fetch: () => new Promise((_, reject) => { fail = reject; }) });
    // A turn holds what is heard, so nothing is handed on (which would end the gap).
    p.emit('workspace.turn', { running: true });
    await p.connect();
    p.send({ epoch: 'e1', seq: 25, paths: ['b.txt'], mode: 'auto' });
    fail(new Error('timed out'));
    await p.settled();
    await p.connect();
    expect(p.asked).toEqual([23, 23]);
  });

  test('a page that missed nothing asks from the newest change it heard, live or caught up', async () => {
    const p = page({ events: true, served: 'e1:5', changes: { epoch: 'e1', seq: 7, paths: ['a.js'], truncated: false } });
    await p.connect();
    p.send({ epoch: 'e1', seq: 8, paths: ['b.js'], mode: 'auto' });
    await p.connect();
    expect(p.asked).toEqual([5, 8]);
  });

});

describe('the mode an opted-in page is told', () => {
  afterEach(restoreGlobals);

  test('is the owner’s setting when the change is told, not when it was heard', () => {
    const p = page({ events: true, served: 'e1:5:1:auto:0' });
    p.emit('workspace.turn', { running: true });
    p.send({ epoch: 'e1', seq: 6, paths: ['a.js'], mode: 'auto' });
    p.emit('workspace.mode', { mode: 'manual' });
    p.emit('workspace.turn', { running: false });
    expect(p.heard.at(-1)?.mode).toBe('manual');
  });

  test('a late catch-up answer from before the setting changed does not undo it', async () => {
    let release: (value: unknown) => void = () => {};
    const p = page({ events: true, served: 'e1:5:1:manual:0', changes: new Promise((resolve) => { release = resolve; }) });
    await p.connect();
    p.emit('workspace.mode', { epoch: 'e1', version: 3, mode: 'auto' });
    release({ epoch: 'e1', version: 2, seq: 6, paths: ['a.js'], truncated: false, mode: 'manual', running: false });
    await p.settled();
    expect(p.heard).toEqual([{ paths: ['a.js'], seq: 6, truncated: false, mode: 'auto' }]);
  });
});


// QA no-go on 6704f3f (round 2, third blocker): a turn starting while a catch-up answer was held put the page's state
// version past the answer, which then lost its setting as "old". Every stamped message now carries the whole state.
describe('the setting after a turn passes a held catch-up', () => {
  afterEach(restoreGlobals);

  /** QA's order: the page missed the setting change and a file change; the catch-up says both, held behind a turn. */
  const held = async (options: { events: boolean; from: 'auto' | 'manual'; to: 'auto' | 'manual' }) => {
    let release: (value: unknown) => void = () => {};
    const p = page({ events: options.events, loaded: ['app.js'], served: `e1:13:30:${options.from}:0`, changes: new Promise((resolve) => { release = resolve; }) });
    await p.connect();
    p.emit('workspace.turn', { epoch: 'e1', version: 35, running: true, mode: options.to });
    p.emit('workspace.turn', { epoch: 'e1', version: 36, running: false, mode: options.to });
    release({ epoch: 'e1', version: 34, seq: 14, paths: ['app.js'], truncated: false, mode: options.to, running: false });
    await p.settled();
    return p;
  };

  test('an opted-in page is told the setting now, auto to manual', async () => {
    const p = await held({ events: true, from: 'auto', to: 'manual' });
    expect(p.heard).toEqual([{ paths: ['app.js'], seq: 14, truncated: false, mode: 'manual' }]);
  });

  test('an opted-in page is told the setting now, manual to auto', async () => {
    const p = await held({ events: true, from: 'manual', to: 'auto' });
    expect(p.heard).toEqual([{ paths: ['app.js'], seq: 14, truncated: false, mode: 'auto' }]);
  });

  test('an ordinary page only offers the reload once the owner chose reloading by hand', async () => {
    const p = await held({ events: false, from: 'auto', to: 'manual' });
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
  });

  test('an ordinary page reloads by itself once the owner chose that', async () => {
    const p = await held({ events: false, from: 'manual', to: 'auto' });
    expect(p.reloads).toBe(1);
  });

  test('whatever message is newest sets every field: a setting change also says whether a turn runs', () => {
    const p = page({ events: true, served: 'e1:5:1:auto:1' });
    p.emit('workspace.mode', { epoch: 'e1', version: 2, mode: 'manual', running: false });
    p.send({ epoch: 'e1', version: 2, seq: 6, paths: ['a.js'], mode: 'manual' });
    expect(p.heard).toEqual([{ paths: ['a.js'], seq: 6, truncated: false, mode: 'manual' }]);
  });
});

// QA no-go on 2c75ed6 (round 3): a catch-up answered with an HTTP error was taken as an answer saying nothing changed.
describe('a catch-up that is not answered properly', () => {
  afterEach(restoreGlobals);

  const bad: [string, () => Response][] = [
    ['503 with a JSON body', () => new Response(JSON.stringify({ error: 'Service unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } })],
    ['500 with an HTML page', () => new Response('<!doctype html><title>Error</title><h1>Internal error</h1>', { status: 500, headers: { 'content-type': 'text/html' } })],
    ['200 with JSON that does not parse', () => new Response('{"epoch":"e1","seq":', { status: 200, headers: { 'content-type': 'application/json' } })],
    ['200 with JSON of the wrong shape', () => new Response(JSON.stringify({ ok: true, seq: 41 }), { status: 200 })],
    ['200 with paths that are not file names', () => new Response(JSON.stringify({ epoch: 'e1', version: 0, seq: 41, paths: [1, 2], truncated: false, mode: 'auto', running: false }), { status: 200 })],
    ['200 with no setting', () => new Response(JSON.stringify({ epoch: 'e1', version: 0, seq: 41, paths: ['b.txt'], truncated: false, running: false }), { status: 200 })],
  ];

  for (const [name, response] of bad) {
    test(`${name}: a change waiting is told as truncated, never as all that changed`, async () => {
      let release: (value: unknown) => void = () => {};
      let calls = 0;
      const p = page({ events: true, served: 'e1:39', fetch: () => ++calls === 1
        ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve({ epoch: 'e1', seq: 41, paths: ['a.txt', 'b.txt'], truncated: false }) });
      // Reconnected after A (40) changed; B (41) arrives live while the catch-up is on its way.
      await p.connect();
      p.send({ epoch: 'e1', seq: 41, paths: ['b.txt'], mode: 'auto' });
      release(response());
      await p.settled();
      expect(p.heard).toEqual([{ paths: ['b.txt'], seq: 41, truncated: true, mode: 'auto' }]);
    });

    test(`${name}: with nothing waiting, it asks again from the same place`, async () => {
      let calls = 0;
      const p = page({ events: true, served: 'e1:39', fetch: async () => ++calls === 1
        ? response()
        : { epoch: 'e1', seq: 40, paths: ['a.txt'], truncated: false } });
      await p.connect();
      expect(p.heard).toEqual([]);
      await p.later();
      expect(p.asked).toEqual([39, 39]);
      expect(p.heard).toEqual([{ paths: ['a.txt'], seq: 40, truncated: false, mode: 'auto' }]);
    });
  }

  test('a proper answer that names nothing new is still an answer (the page was served after the last change told)', async () => {
    const p = page({ events: true, served: 'e1:9', changes: { epoch: 'e1', seq: 7, paths: ['old.js'], truncated: false } });
    await p.connect();
    expect(p.heard).toEqual([]);
    // Nothing is missing after it: the next live change is whole, and nothing is asked again.
    await p.later();
    p.send({ epoch: 'e1', seq: 10, paths: ['a.js'], mode: 'auto' });
    expect(p.heard).toEqual([{ paths: ['a.js'], seq: 10, truncated: false, mode: 'auto' }]);
    expect(p.asked).toEqual([9]);
  });
});

// End to end, aimed at the page: a server that restarts (its starts from the real `nextServerStart`, with its clock set
// back or forward and its record now and then lost), a page that drops and reconnects, and late, failed and timed-out
// catch-ups. Once everything has arrived, every change the server announced has reached the page: an opted-in page
// was told it (by name, or by a truncated change after it), and an ordinary page offers its "Updated" chip. None is
// ever dropped in silence.
describe('the page, end to end', () => {
  afterEach(restoreGlobals);

  /** One random history against one page; returns what the server announced and the page itself. */
  async function history(run: number, random: () => number, record: string, options: { events: boolean }) {
    /** The server: its starts, and each start's changes (some truncated). */
    const starts: { epoch: string; flushes: { seq: number; path: string; truncated: boolean; heard: number }[] }[] = [{ epoch: nextServerStart(record), flushes: [] }];
    const server = () => starts.at(-1)!;
    const answer = (since: number) => {
      const { epoch, flushes } = server();
      const last = flushes.at(-1);
      if (!last) return { epoch, version: 0, seq: 0, paths: [], truncated: false, mode: 'manual', running: false };
      const missed = flushes.filter((flush) => flush.seq > since);
      const told = missed.length ? missed : [last];
      return { epoch, version: 0, seq: last.seq, paths: told.map((flush) => flush.path), truncated: told.some((flush) => flush.truncated), mode: 'manual', running: false };
    };
    const requests: { since: number; answer?: unknown; dead?: boolean; resolve(value: unknown): void; reject(error: unknown): void }[] = [];
    let live: { epoch: string; seq: number; path: string; truncated: boolean }[] = [];
    let connected = true;
    const log: string[] = [];
    const p = page({
      events: options.events, loaded: ['app.js'], served: `${starts[0]!.epoch}:0:0:manual:0`,
      fetch: (url) => new Promise((resolve, reject) => requests.push({ since: Number(new URL(url, ORIGIN).searchParams.get('since')), resolve, reject })),
    });
    await p.connect();
    const step = async (kind: number) => {
      if (kind === 0) {
        const start = server();
        // An ordinary page loaded app.js, so every change is one it uses.
        const flush = { seq: (start.flushes.at(-1)?.seq ?? 0) + 1, path: options.events ? `f${run}-${start.epoch}-${start.flushes.length}` : 'app.js', truncated: random() < 0.2, heard: p.heard.length };
        start.flushes.push(flush);
        if (connected) live.push({ epoch: start.epoch, ...flush });
        log.push(`flush ${start.epoch}:${flush.seq}${flush.truncated ? ' truncated' : ''}`);
      } else if (kind === 1 && live.length) {
        const flush = live.shift()!;
        p.send({ epoch: flush.epoch, version: 0, seq: flush.seq, paths: [flush.path], truncated: flush.truncated, mode: 'manual' });
      } else if (kind === 2 && connected) {
        connected = false;
        live = [];
        log.push('drop');
      } else if (kind === 3 && !connected) {
        connected = true;
        log.push('reconnect');
        await p.connect();
      } else if (kind === 4) {
        const waiting = requests.find((request) => request.answer === undefined && !request.dead);
        if (waiting) waiting.answer = answer(waiting.since);
      } else if (kind === 5) {
        const index = requests.findIndex((request) => request.answer !== undefined || request.dead);
        if (index !== -1) {
          const [request] = requests.splice(index, 1);
          if (request!.dead) request!.reject(new Error('the server went away')); else request!.resolve(request!.answer);
          await p.settled();
        }
      } else if (kind === 6 && random() < 0.4) {
        // The server restarts: its clock may have been set back or forward, and now and then its record is lost.
        const clock = Date.now;
        const skew = (random() < 0.5 ? -1 : 1) * Math.floor(random() * 3_600_000);
        Date.now = () => clock() + skew;
        if (random() < 0.15) removeFolder(record, { force: true });
        starts.push({ epoch: nextServerStart(record), flushes: [] });
        connected = false;
        live = [];
        for (const request of requests) if (request.answer === undefined) request.dead = true;
        log.push(`restart ${server().epoch}`);
      } else if (kind === 7) {
        await p.later();
      } else if (kind === 8 && requests.length) {
        // A catch-up times out or fails, answered by the server or not.
        const [request] = requests.splice(Math.floor(random() * requests.length), 1);
        request!.reject(new Error('timed out'));
        await p.settled();
      }
    };
    for (let i = 0; i < 60; i++) await step(Math.floor(random() * 9));
    // Everything still on its way arrives.
    for (let round = 0; round < 6; round++) {
      if (!connected) await step(3);
      while (live.length) await step(1);
      while (requests.length) { await step(4); await step(5); }
      await p.later();
      while (requests.length) { await step(4); await step(5); }
    }
    return { p, starts, log };
  }

  test('an opted-in page is told every change: by name, or by a truncated change after it', async () => {
    let seed = 1201;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const folder = mkdtempSync(joinPath(tmpdir(), 'kansei-generations-'));
    for (let run = 0; run < 500; run++) {
      restoreGlobals();
      const realNow = Date.now;
      const { p, starts, log } = await history(run, random, joinPath(folder, `run-${run}.generation`), { events: true });
      Date.now = realNow;
      const counts = p.heard.map((change) => change.seq);
      expect(counts).toEqual([...new Set(counts)].sort((a, b) => a - b));
      const named = new Set(p.heard.flatMap((change) => change.paths));
      for (const start of starts) {
        for (const flush of start.flushes) {
          if (named.has(flush.path) || p.heard.slice(flush.heard).some((change) => change.truncated)) continue;
          throw new Error(`run ${run}: ${start.epoch}:${flush.seq} never reached the page.\n${log.join("\n")}\nheard: ${JSON.stringify(p.heard)}`);
        }
      }
      expect(p.reloads).toBe(0);
    }
    removeFolder(folder, { recursive: true, force: true });
  }, 60_000);

  test('an ordinary page offers its "Updated" chip for every change it uses, reloading by hand only', async () => {
    let seed = 2026;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const folder = mkdtempSync(joinPath(tmpdir(), 'kansei-generations-'));
    for (let run = 0; run < 500; run++) {
      restoreGlobals();
      const realNow = Date.now;
      const { p, starts, log } = await history(run, random, joinPath(folder, `run-${run}.generation`), { events: false });
      Date.now = realNow;
      const changes = starts.reduce((sum, start) => sum + start.flushes.length, 0) + (starts.length > 1 ? 1 : 0);
      // The owner chose reloading by hand: it never reloads by itself, and shows the chip once anything changed.
      expect(p.reloads).toBe(0);
      if (changes > 0 && p.chips === 0) throw new Error(`run ${run}: the page shows no chip after ${changes} changes.\n${log.join('\n')}`);
      if (changes === 0) expect(p.chips).toBe(0);
    }
    removeFolder(folder, { recursive: true, force: true });
  }, 60_000);
});

// Each turn's files are told as it ends (2026-12-02), while other turns still run: what they are still writing is `held`.
describe('while another turn is still writing', () => {
  afterEach(restoreGlobals);
  /** A canvas: two frames, both with the shared script when `shared`. */
  const canvas = (shared = false) => {
    const a = fakeFrame({ path: 'widgets/a/index.html', loaded: ['widgets/a/a.js', ...(shared ? ['shared.js'] : [])] });
    const b = fakeFrame({ path: 'widgets/b/index.html', loaded: ['widgets/b/b.js', ...(shared ? ['shared.js'] : [])] });
    const p = page({ events: true, served: 'e1:5:1:auto:0', loaded: ['canvas.js'], frames: [a.window, b.window] });
    return { p, a, b };
  };
  const told = (p: ReturnType<typeof page>) => p.heard.map((change) => change.paths);

  test('an opted-in page hears a finished turn’s files at once, and the frames that use them are as before', () => {
    const { p, a, b } = canvas();
    p.emit('workspace.turn', { running: true, held: [] });
    p.emit('workspace.held', { running: true, held: ['widgets/b/b.js'] });
    p.send({ seq: 6, paths: ['widgets/a/a.js'], truncated: false, mode: 'auto', running: true, held: ['widgets/b/b.js'] });
    expect(told(p)).toEqual([['widgets/a/a.js']]);
    expect(p.live().uses('widgets/a/a.js', a.window)).toBe(true);
    expect(p.live().uses('widgets/a/a.js', b.window)).toBe(false);
  });

  test('a file waits while a frame that uses it also loads a file being written; the others do not', () => {
    const shared = fakeFrame({ path: 'widgets/c/index.html', loaded: ['widgets/c/c.js', 'shared.js'] });
    const a = fakeFrame({ path: 'widgets/a/index.html', loaded: ['widgets/a/a.js'] });
    const q = page({ events: true, served: 'e1:5:1:auto:0', loaded: ['canvas.js'], frames: [a.window, shared.window] });
    q.send({ seq: 6, paths: ['widgets/a/a.js', 'widgets/c/c.js'], truncated: false, mode: 'auto', running: true, held: ['shared.js'] });
    expect(told(q)).toEqual([['widgets/a/a.js']]);
    // Newer news while one waits, then the other turn ends: the rest is told, each once, the count only going up.
    q.send({ seq: 7, paths: ['notes.md'], truncated: false, mode: 'auto', running: true, held: ['shared.js'] });
    expect(told(q).at(-1)).toEqual(['notes.md']);
    q.emit('workspace.turn', { running: false, held: [] });
    expect(told(q).at(-1)).toEqual(['widgets/c/c.js']);
    q.send({ seq: 8, paths: ['shared.js'], truncated: false, mode: 'auto', running: false, held: [] });
    expect(told(q)).toEqual([['widgets/a/a.js'], ['notes.md'], ['widgets/c/c.js'], ['shared.js']]);
    const counts = q.heard.map((change) => change.seq);
    expect(counts).toEqual([...new Set(counts)].sort((x, y) => x - y));
  });

  test('the page’s own file waits for any file being written that a frame loads: a page reload reloads the frames', () => {
    const { p } = canvas();
    p.send({ seq: 6, paths: ['canvas.js', 'widgets/a/a.js'], truncated: false, mode: 'auto', running: true, held: ['widgets/b/b.js'] });
    expect(told(p)).toEqual([['widgets/a/a.js']]);
    p.emit('workspace.held', { running: true, held: [] });
    expect(told(p)).toEqual([['widgets/a/a.js'], ['canvas.js']]);
  });

  test('a file being written that the page never loaded holds nothing up', () => {
    const { p } = canvas(true);
    p.send({ seq: 6, paths: ['canvas.js', 'shared.js'], truncated: false, mode: 'auto', running: true, held: ['server.ts', 'widgets/new/x.js'] });
    expect(told(p)).toEqual([['canvas.js', 'shared.js']]);
  });

  test('a change that names no files waits for every file being written', () => {
    const { p } = canvas();
    p.send({ seq: 6, paths: ['widgets/a/a.js'], truncated: true, mode: 'auto', running: true, held: ['server.ts'] });
    expect(told(p)).toEqual([]);
    p.emit('workspace.turn', { running: false, held: [] });
    expect(p.heard).toEqual([{ paths: ['widgets/a/a.js'], seq: 6, truncated: true, mode: 'auto' }]);
  });

  test('with the files being written not known, everything waits', () => {
    const { p } = canvas();
    for (const held of [null, undefined]) {
      p.send({ seq: 6, paths: ['widgets/a/a.js'], truncated: false, mode: 'auto', running: true, ...(held === null ? { held } : {}) });
      expect(told(p)).toEqual([]);
    }
    p.emit('workspace.held', { running: true, held: ['widgets/b/b.js'] });
    expect(told(p)).toEqual([['widgets/a/a.js']]);
  });

  test('a page that has not opted in reloads for a finished turn’s files, but not while it loads one being written', () => {
    const free = page({ served: 'e1:5:1:auto:0', loaded: ['app.js'] });
    free.send({ seq: 6, paths: ['app.js'], truncated: false, mode: 'auto', running: true, held: ['other.js'] });
    expect(free.reloads).toBe(1);
    restoreGlobals();
    const p = page({ served: 'e1:5:1:auto:0', loaded: ['app.js', 'other.js'] });
    p.send({ seq: 6, paths: ['app.js'], truncated: false, mode: 'auto', running: true, held: ['other.js'] });
    p.wait(IDLE_MS * 3);
    p.tick();
    expect(p.reloads).toBe(0);
    expect(p.chips).toBe(1);
    p.emit('workspace.held', { running: true, held: [] });
    expect(p.reloads).toBe(1);
  });

  test('a stylesheet is swapped at once, unless a turn has gone back to writing it', () => {
    const p = page({ served: 'e1:5:1:auto:0', loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    p.send({ seq: 6, paths: ['a.css'], truncated: false, mode: 'auto', running: true, held: ['app.js'] });
    expect(p.links.some((link) => link.attributes.has('data-kansei-swap'))).toBe(true);
    restoreGlobals();
    const q = page({ served: 'e1:5:1:auto:0', loaded: ['app.js', 'a.css'], stylesheets: ['a.css'] });
    q.send({ seq: 6, paths: ['a.css'], truncated: false, mode: 'auto', running: true, held: ['a.css'] });
    expect(q.links.some((link) => link.attributes.has('data-kansei-swap'))).toBe(false);
    q.emit('workspace.held', { running: true, held: [] });
    expect(q.links.some((link) => link.attributes.has('data-kansei-swap'))).toBe(true);
    expect(q.reloads).toBe(0);
  });
});
