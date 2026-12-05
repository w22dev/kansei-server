/**
 * What the Workspace page does when its files change (injected as `/__kansei/live.js`, so each function here must stay
 * self-contained: they are passed to the page as source text).
 *
 * The server tells the page as each agent turn ends, or once the owner's own edits have settled (see `Workspace` in
 * server/workspace.ts), naming the files that changed. It also names the files a running turn is still writing (`held`):
 * nothing that loads one of those reloads by itself until it is done (see `held` and `ready` below). Then:
 *
 * - A page with `<meta name="kansei-live" content="events">` takes changes in itself: it hears a `kansei:workspace-changed`
 *   event on `window` (`detail: { paths, seq, truncated, mode }`, `seq` only ever going up) and never reloads unless
 *   it calls `kansei.live.reload()`.
 * - Any other page leaves alone a change to files it never loaded (server code, notes), swaps in place stylesheets it
 *   has as `<link rel="stylesheet">` when only those changed, and otherwise reloads: at once only if the owner is not
 *   using it. If they are, it shows a small "Workspace updated · Reload" chip, and (unless the owner chose to reload
 *   only by hand) reloads by itself once they have left it alone. Each reload keeps the page's scroll position.
 *
 * Same-origin frames inside a Workspace page do none of this themselves: the page around them decides for them.
 */

/** What the owner is doing in the page right now. */
export interface PageActivity {
  /** Milliseconds since the last pointer, key, wheel, touch or scroll in the page. */
  idleFor: number;
  /** Something that takes typing has the focus (a text field, text area, select or contenteditable). */
  editing: boolean;
  /** Text is selected. */
  selecting: boolean;
  /** A dialog, popover or menu is open. */
  dialog: boolean;
}

/** How long the owner must leave the page alone before it reloads under them. */
export const IDLE_MS = 10_000;

/** Why the page should not reload now, or null when it may. */
export function reloadBlocker(activity: PageActivity, idleMs: number): 'active' | 'editing' | 'selecting' | 'dialog' | null {
  if (activity.editing) return 'editing';
  if (activity.dialog) return 'dialog';
  if (activity.selecting) return 'selecting';
  if (activity.idleFor < idleMs) return 'active';
  return null;
}

/** Reads `PageActivity` from a document. `lastInput` is when the owner last touched the page (ms, as `now`). */
export function readActivity(doc: Document, lastInput: number, now: number): PageActivity {
  // The focused element, looking into shadow roots (a web component's own field).
  let active: Element | null = doc.activeElement;
  while (active && (active as HTMLElement).shadowRoot?.activeElement) active = (active as HTMLElement).shadowRoot!.activeElement;
  const typing = /^(text|search|email|url|tel|password|number|date|datetime-local|month|week|time|)$/;
  const tag = active?.tagName?.toLowerCase() ?? '';
  const editing = Boolean(active) && (
    tag === 'textarea' || tag === 'select'
    || (tag === 'input' && typing.test(((active as HTMLInputElement).getAttribute('type') ?? '').toLowerCase()))
    || (active as HTMLElement).isContentEditable === true
  );
  let selecting = false;
  try {
    const selection = doc.getSelection?.();
    selecting = Boolean(selection && !selection.isCollapsed && String(selection).trim());
  } catch { /* no selection API */ }
  const shown = (element: Element) => {
    const html = element as HTMLElement;
    if (html.hidden || element.getAttribute('aria-hidden') === 'true') return false;
    return typeof html.getClientRects !== 'function' || html.getClientRects().length > 0;
  };
  let dialog = false;
  for (const selector of ['dialog[open]', '[aria-modal="true"]', '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', ':popover-open']) {
    try {
      if ([...doc.querySelectorAll(selector)].some(shown)) { dialog = true; break; }
    } catch { /* a selector this browser does not know */ }
  }
  return { idleFor: now - lastInput, editing, selecting, dialog };
}

/** What the page loaded: its own path and every file it fetched (workspace paths), and its `<link rel="stylesheet">`s. */
export interface LoadedDocument { loaded: string[]; stylesheets: string[] }

/** What a page that has not opted in does about changed files. */
export type ChangePlan = { kind: 'reload' } | { kind: 'ignore' } | { kind: 'swap'; stylesheets: string[] };

/** Whether `win` is a frame inside a Workspace page (a parent on the same origin), which then decides for it. */
export function isFramed(win: Window): boolean {
  try {
    return win.parent !== win && win.parent.location.origin === win.location.origin;
  } catch {
    return false; // framed by Kansei itself, on another origin
  }
}

/** The workspace path a URL on `origin` is served from, or '' for another origin. A folder is its index.html. */
export function workspacePath(url: string, origin: string): string {
  try {
    const parsed = new URL(url, origin + '/');
    if (parsed.origin !== origin) return '';
    const path = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    return !path || path.endsWith('/') ? path + 'index.html' : path;
  } catch {
    return '';
  }
}

/**
 * What `win` and the same-origin frames inside it loaded, from the browser's resource timing. Null when that cannot be
 * known (no resource timing, or its buffer overflowed, which the live script marks as `__kanseiTimingFull`).
 */
export function readLoaded(win: Window, pathOf: typeof workspacePath): LoadedDocument[] | null {
  const documents: LoadedDocument[] = [];
  const visit = (target: Window): boolean => {
    let doc: Document;
    let origin: string;
    try {
      doc = target.document;
      origin = target.location.origin;
    } catch {
      return true; // a frame from another origin: not the Workspace's files
    }
    const timing = target.performance;
    if (!doc || !timing || typeof timing.getEntriesByType !== 'function') return false;
    if ((target as unknown as { __kanseiTimingFull?: boolean }).__kanseiTimingFull) return false;
    const loaded = new Set<string>();
    const own = pathOf(target.location.href, origin);
    if (own) loaded.add(own);
    for (const entry of timing.getEntriesByType('resource')) {
      const path = pathOf(entry.name, origin);
      if (path) loaded.add(path);
    }
    const stylesheets = [...doc.querySelectorAll('link[rel~="stylesheet" i]')]
      .filter((link) => link.id !== 'kansei-theme')
      .map((link) => pathOf((link as HTMLLinkElement).href, origin))
      .filter(Boolean);
    documents.push({ loaded: [...loaded], stylesheets });
    const frames = target.frames;
    for (let index = 0; index < (frames?.length ?? 0); index++) {
      if (!visit(frames[index] as Window)) return false;
    }
    return true;
  };
  return visit(win) ? documents : null;
}

/**
 * What a page that has not opted in does about a change to `paths`: nothing when it never loaded any of them, swap its
 * stylesheets when only those changed, and otherwise reload. An HTML file always counts (a client-side route may be
 * served from index.html under another name), as does a folder holding a loaded file (moved or removed as a whole).
 */
export function planChange(paths: string[], truncated: boolean, documents: LoadedDocument[] | null): ChangePlan {
  if (truncated || !documents || !paths.length) return { kind: 'reload' };
  const inside = (file: string, path: string) => file === path || file.startsWith(path.replace(/\/+$/, '') + '/');
  const used = paths.filter((path) => /\.html?$/i.test(path) || documents.some((doc) => doc.loaded.some((file) => inside(file, path))));
  if (!used.length) return { kind: 'ignore' };
  // A stylesheet can be swapped where a <link> loaded it, not where it came in by @import or a script.
  const swappable = (path: string) => /\.css$/i.test(path)
    && documents.some((doc) => doc.stylesheets.includes(path))
    && documents.every((doc) => doc.stylesheets.includes(path) || !doc.loaded.includes(path));
  return used.every(swappable) ? { kind: 'swap', stylesheets: used } : { kind: 'reload' };
}

/** Whether `file` is `path`, or is in the folder `path` (one changed as a whole). */
export function insidePath(file: string, path: string): boolean {
  return file === path || file.startsWith(path.replace(/\/+$/, '') + '/');
}

/** The functions the page script uses (passed in, as the page gets them as source text). */
export interface LiveHelpers {
  blocker: typeof reloadBlocker;
  read: typeof readActivity;
  plan: typeof planChange;
  loaded: typeof readLoaded;
  pathOf: typeof workspacePath;
  isFramed: typeof isFramed;
  inside: typeof insidePath;
}

/**
 * Runs in the page. `served` is the server's state when this page was served ("epoch:seq:version:mode:running"): its
 * start, change count and state version (see `StateStamp` in server/workspace.ts), the setting, and whether a turn was
 * running. A page that already shows a change does not reload for it, and news stamped before the page's own state
 * (or before anything it has heard since) is old and changes nothing.
 */
export function installWorkspaceLive(served: string, idleMs: number, helpers: LiveHelpers) {
  const { blocker, read, plan, loaded, pathOf, isFramed, inside } = helpers;
  type Frameable = Window & { __kanseiLive?: { touched(): void }; __kanseiTimingFull?: boolean; kansei?: Record<string, unknown> };
  const win = globalThis as unknown as Frameable;
  const framed = isFramed(win);
  const place = () => location.pathname + location.search;
  /** Per place, so frames in a page keep theirs too. */
  const SCROLL_KEY = 'kansei:scroll:' + place();
  const [epoch = '', seq, version, servedMode, servedRunning] = served.split(':');
  const servedSeq = Number(seq) || 0;
  let mode: 'auto' | 'manual' = servedMode === 'manual' ? 'manual' : 'auto';
  let lastInput = 0;
  let waiting: ReturnType<typeof setInterval> | null = null;
  let chip: HTMLElement | null = null;

  // Which files the page loaded comes from resource timing: make room for all of them, and say when some were lost.
  try {
    const timing = win.performance;
    if (timing && typeof timing.getEntriesByType === 'function') {
      // The browser keeps 250 by default; this script runs late, so if it is full some may already be gone.
      if (timing.getEntriesByType('resource').length >= 250) win.__kanseiTimingFull = true;
      timing.setResourceTimingBufferSize?.(20_000);
      timing.addEventListener?.('resourcetimingbufferfull', () => { win.__kanseiTimingFull = true; });
    }
  } catch { /* no resource timing: every change reloads */ }

  // Scroll position: kept when the page goes away (any reload, Kansei's included), and put back if it comes straight back.
  addEventListener('pagehide', () => {
    try { sessionStorage.setItem(SCROLL_KEY, JSON.stringify({ place: place(), x: scrollX, y: scrollY, at: Date.now() })); } catch { /* storage off */ }
  });
  try {
    const saved = JSON.parse(sessionStorage.getItem(SCROLL_KEY) ?? 'null') as { place: string; x: number; y: number; at: number } | null;
    sessionStorage.removeItem(SCROLL_KEY);
    if (saved && saved.place === place() && Date.now() - saved.at < 15_000 && (saved.x || saved.y)) {
      // The page may still be building itself, so try again as it grows, until the owner scrolls or it gets there.
      let tries = 0;
      const restore = () => {
        if (lastInput || (Math.abs(scrollY - saved.y) < 2 && Math.abs(scrollX - saved.x) < 2)) return;
        scrollTo(saved.x, saved.y);
        if (++tries < 20) setTimeout(restore, 100);
      };
      restore();
      addEventListener('load', restore, { once: true });
    }
  } catch { /* storage off */ }

  // The owner using a frame is using the page: a frame passes its input up to the page that decides.
  const touched = () => {
    lastInput = Date.now();
    if (framed) try { (win.parent as Frameable).__kanseiLive?.touched(); } catch { /* the parent went away */ }
  };
  win.__kanseiLive = { touched };
  // Not 'scroll': putting the scroll position back, or the page's own animation, is not the owner.
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input']) {
    addEventListener(type, touched, { capture: true, passive: true });
  }

  if (framed) {
    // The page around this frame hears of changes and decides; a frame reloading on its own would fight it.
    win.kansei = Object.assign(win.kansei ?? {}, {
      live: { framed: true, reload: () => location.reload(), uses: () => true },
    });
    return;
  }

  /** This window and the same-origin frames in it. */
  const windows = (): Window[] => {
    const found: Window[] = [];
    const visit = (target: Window) => {
      try { if (!target.document) return; } catch { return; }
      found.push(target);
      const frames = target.frames;
      for (let index = 0; index < (frames?.length ?? 0); index++) visit(frames[index] as Window);
    };
    visit(win);
    return found;
  };

  /** What the owner is doing, here and in the frame that has the focus (and any frame focused inside that). */
  const activity = () => {
    const now = Date.now();
    let doc: Document | null = document;
    const all = read(document, lastInput, now);
    for (let depth = 0; doc && depth < 10; depth++) {
      const active = doc.activeElement as HTMLIFrameElement | null;
      if (!active || !/^i?frame$/i.test(active.tagName ?? '')) break;
      try { doc = active.contentDocument; } catch { doc = null; }
      if (!doc) break;
      const inner = read(doc, lastInput, now);
      all.editing ||= inner.editing;
      all.selecting ||= inner.selecting;
      all.dialog ||= inner.dialog;
    }
    return all;
  };
  const busy = () => blocker(activity(), idleMs) !== null;
  /** A full reload waits. */
  let pending = false;
  /**
   * Files a running agent turn is still writing, so they may be half written: nothing that loads one reloads by itself.
   * Null: not known, so any file may be one (a page served during a turn, until the server says which).
   */
  let held: string[] | null = servedRunning === '1' ? null : [];
  /**
   * Changed files the page has not dealt with yet: they wait while a file still being written is loaded with them (see
   * `ready`), and for any catch-up on its way (see `catchingUp`), so what it hears meanwhile joins one change rather
   * than arriving out of order. `seq` is the server's count in the start the page last heard. `kept`: these were left
   * over when the page was told the others.
   */
  let incoming: { paths: Set<string>; truncated: boolean; seq: number; kept?: boolean } | null = null;
  /** Answers to `/__kansei/changes` on their way. Changes wait for them (see `incoming`). */
  let catchingUp = 0;
  /**
   * Server starts are put in order only by what the server issues: its generation, `g<count>-<lineage>` (a count in
   * base 36 that goes up by one with each start of this Workspace, kept on disk with the lineage it belongs to; see
   * `nextServerStart` in server/workspace.ts), never by a clock. Two generations of one lineage compare by their counts.
   * Anything else (another lineage, so the record was lost; an epoch from before generations; one the page cannot read)
   * is told apart only by who it is: a start the page has moved on from (`left`), or any start of a lineage it has moved
   * on from (`leftLineages`), is old news; any other is taken for a newer start, so the page refreshes everything
   * rather than miss a change.
   */
  const left = new Set<string>();
  const leftLineages = new Set<string>();
  const generation = (value: string) => {
    const match = /^g([0-9a-z]+)-([0-9a-z]+)$/.exec(value);
    return match ? { count: parseInt(match[1]!, 36), lineage: match[2]! } : null;
  };
  /** Whether news from server start `news` is older than, the same as, or newer than the start `than`. */
  const order = (news: string, than: string): 'older' | 'same' | 'newer' => {
    if (news === than) return 'same';
    const [a, b] = [generation(news), generation(than)];
    if (a && b && a.lineage === b.lineage) return a.count < b.count ? 'older' : 'newer';
    return left.has(news) || (a !== null && leftLineages.has(a.lineage)) ? 'older' : 'newer';
  };
  /** The page moves on from server start `from` to `to`: whatever `from` (or its lineage, if `to` is of another) says is old. */
  const leave = (from: string, to: string) => {
    if (!from || from === to) return;
    left.add(from);
    const [a, b] = [generation(from), generation(to)];
    if (a && a.lineage !== b?.lineage) leftLineages.add(a.lineage);
  };
  /** The server start and change count the page has heard of changes up to, starting from what it was served with. */
  let heard = { stamp: epoch, seq: servedSeq };
  /**
   * What an opted-in page was last told (`detail.seq`), which only ever goes up: the server's count, plus `offset`,
   * which grows past it when the server starts again and its count starts from 0.
   */
  let shown = servedSeq;
  let offset = 0;
  /**
   * The count up to which the page has heard every changed file, so the next catch-up asks from here. It moves only
   * with complete news: a live event while nothing is missing, a catch-up's answer (which names everything since what
   * it asked from), or a truncated change handed on (the page refreshes everything). A live event heard across a gap
   * (after the connection dropped, before a catch-up answered) never moves it.
   */
  let covered = servedSeq;
  /** Nothing is missing between `covered` and the newest change heard. False from (re)connecting to a catch-up's answer. */
  let synced = true;
  /** Connections to the event stream so far: only the newest one's catch-up can say nothing is missing. */
  let connection = 0;
  /** A catch-up that failed is tried again later, while nothing is waiting that could stand in for it. */
  let retry: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 2000;
  /** The stamp of the newest state the page has applied, starting from its own. */
  let applied = { epoch, version: Number(version) || 0 };
  /**
   * Whether news is at least as new as the state already applied, and if so, records it as applied. Answers and events
   * can arrive out of order (an answer to `/__kansei/changes` held up behind later events): an older one must not undo
   * them. Unstamped news is not ordered, so it never changes the state.
   */
  const current = (news: { epoch?: unknown; version?: unknown }): boolean => {
    if (typeof news.version !== 'number' || typeof news.epoch !== 'string' || !news.epoch) return false;
    const which = applied.epoch ? order(news.epoch, applied.epoch) : 'newer';
    if (which === 'older' || (which === 'same' && news.version < applied.version)) return false;
    leave(applied.epoch, news.epoch);
    applied = { epoch: news.epoch, version: news.version };
    return true;
  };
  const disarm = () => {
    if (waiting) clearInterval(waiting);
    waiting = null;
  };
  const reload = () => {
    disarm();
    location.reload();
  };
  const showChip = () => {
    if (chip) return;
    chip = document.createElement('kansei-update');
    const root = chip.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host { all: initial; color-scheme: inherit; position: fixed; z-index: 2147483647; left: 50%; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); }
      button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 8px; height: 32px; padding: 0 14px 0 12px; border-radius: 999px; cursor: pointer;
        font: 500 13px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; white-space: nowrap;
        color: var(--kansei-ink, CanvasText); background: var(--kansei-panel, Canvas); border: 1px solid var(--kansei-line, color-mix(in srgb, CanvasText 18%, transparent));
        box-shadow: 0 6px 24px rgb(0 0 0 / 0.18); }
      button:hover { background: var(--kansei-surface, Canvas); }
      button:focus-visible { outline: 2px solid var(--kansei-accent, Highlight); outline-offset: 2px; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--kansei-accent, Highlight); }
      .sep { color: var(--kansei-faint, GrayText); }
      .action { color: var(--kansei-accent, LinkText); font-weight: 600; }
    </style><button type="button" title="Reload the Workspace to see the changes"><span class="dot"></span><span>Workspace updated</span><span class="sep">·</span><span class="action">Reload</span></button>`;
    root.querySelector('button')!.addEventListener('click', reload);
    document.documentElement.appendChild(chip);
  };

  /** The page opted in to taking changes itself. Read each time, so a page can opt in (or out) as it runs. */
  const optedIn = () => {
    try {
      const meta = document.querySelector('meta[name="kansei-live" i]');
      return (meta?.getAttribute('content') ?? '').trim().toLowerCase() === 'events';
    } catch {
      return false;
    }
  };
  /**
   * Stylesheet swaps on their way: each link being replaced, and its replacement (marked `data-kansei-swap` until it has
   * loaded). One per link: a newer change to the same file replaces the replacement.
   */
  const swaps = new Map<HTMLLinkElement, HTMLLinkElement>();
  /** A replacement stylesheet that loaded but did not work (an error status, or no sheet). */
  const broken = (next: HTMLLinkElement) => {
    if ('sheet' in next && !next.sheet) return true;
    try {
      const entries = next.ownerDocument?.defaultView?.performance?.getEntriesByName?.(next.href) ?? [];
      const status = (entries.at(-1) as { responseStatus?: number } | undefined)?.responseStatus;
      return typeof status === 'number' && status !== 0 && (status < 200 || status > 299);
    } catch {
      return false;
    }
  };
  /**
   * Swaps the `<link rel="stylesheet">`s for `paths` here and in same-origin frames. The old link goes only once its
   * replacement has loaded and works; if it fails, the old one stays and the page reloads as for any other change.
   */
  const swapStylesheets = (paths: string[]) => {
    const stamp = String(Date.now());
    for (const target of windows()) {
      const origin = target.location.origin;
      for (const link of [...target.document.querySelectorAll('link[rel~="stylesheet" i]')] as HTMLLinkElement[]) {
        if (link.id === 'kansei-theme' || link.hasAttribute('data-kansei-swap') || !paths.includes(pathOf(link.href, origin))) continue;
        swaps.get(link)?.remove();
        const next = link.cloneNode() as HTMLLinkElement;
        next.setAttribute('data-kansei-swap', '');
        const url = new URL(link.href);
        url.searchParams.set('kansei', stamp);
        next.href = url.href;
        swaps.set(link, next);
        const done = (ok: boolean) => {
          if (swaps.get(link) !== next) return; // a newer swap took its place
          swaps.delete(link);
          if (ok && !broken(next)) {
            next.removeAttribute('data-kansei-swap');
            link.remove();
          } else {
            next.remove();
            pending = true;
          }
          settle();
        };
        next.addEventListener('load', () => done(true), { once: true });
        next.addEventListener('error', () => done(false), { once: true });
        link.after(next);
      }
    }
  };

  /** Whether any of these documents loaded a file still being written (null: what they loaded is not known). */
  const loadsHeld = (documents: LoadedDocument[] | null) => {
    if (!held) return true;
    if (!held.length) return false;
    return !documents || documents.some((doc) => doc.loaded.some((file) => held!.some((path) => inside(file, path))));
  };
  /**
   * The changed files an opted-in page can take in now. It reloads the frames that use a file, or itself, so a file
   * waits while a frame that uses it (or the page, if it uses it itself) also loads a file still being written.
   */
  const ready = (paths: string[]): string[] => {
    if (!held) return [];
    if (!held.length) return paths;
    const all = loaded(win, pathOf);
    if (!all) return [];
    const uses = (documents: LoadedDocument[], path: string) => documents.some((doc) => doc.loaded.some((file) => inside(file, path)));
    /** What reloads together: the whole page (by what it loads itself), and each frame with the frames in it. */
    const parts: { own: LoadedDocument[]; documents: LoadedDocument[] }[] = [{ own: all.slice(0, 1), documents: all }];
    for (let index = 0; index < (win.frames?.length ?? 0); index++) {
      const documents = loaded(win.frames[index] as Window, pathOf);
      if (!documents) return [];
      parts.push({ own: documents, documents });
    }
    return paths.filter((path) => !parts.some((part) => uses(part.own, path) && loadsHeld(part.documents)));
  };

  /**
   * Deals with changed files: an opted-in page hears those that are `ready`; any other page plans (see `planChange`),
   * and a reload it needs waits until it may go ahead (see `settle`).
   */
  const takeIn = () => {
    if (!incoming || catchingUp) return;
    const change = incoming;
    const paths = [...change.paths];
    /** Handing on what was heard across a gap (a catch-up failed): the page refreshes everything, so none is missing. */
    const handOn = () => {
      incoming = null;
      if (!synced) change.truncated = true;
      if (!change.truncated) return;
      synced = true;
      covered = Math.max(covered, heard.seq);
      if (retry) clearTimeout(retry);
      retry = null;
    };
    if (optedIn()) {
      // A change that refreshes everything waits for every file being written.
      const everything = change.truncated || !synced;
      const now = everything ? [] : ready(paths);
      if (everything ? held === null || held.length > 0 : paths.length > 0 && !now.length) return;
      handOn();
      // Told in order: never a count the page was already told, nor a lower one. News no newer than what the page
      // was told is old (it cannot reach here while changes wait for a catch-up, but must not be told twice).
      const count = offset + change.seq;
      if (count <= shown && !change.truncated && !change.kept) return;
      shown = Math.max(count, shown + 1);
      // Telling the page in parts uses up more numbers than the server's count, so its next one is still higher.
      if (change.kept) offset = Math.max(offset, shown - change.seq);
      const told = everything ? paths : now;
      const rest = paths.filter((path) => !told.includes(path));
      if (rest.length) incoming = { paths: new Set(rest), truncated: false, seq: change.seq, kept: true };
      dispatchEvent(new CustomEvent('kansei:workspace-changed', { detail: { paths: told, seq: shown, truncated: change.truncated, mode } }));
      return;
    }
    const next = plan(paths, change.truncated || !synced, loaded(win, pathOf));
    if (next.kind === 'reload') {
      handOn();
      pending = true;
      return;
    }
    // A stylesheet a turn has gone back to writing waits for it.
    const writing = held;
    if (!writing || (next.kind === 'swap' && next.stylesheets.some((sheet) => writing.some((path) => inside(sheet, path))))) return;
    handOn();
    if (next.kind === 'swap') swapStylesheets(next.stylesheets);
  };

  /**
   * Decides what to do about changed files and a pending reload, now and on every tick while one waits. It reloads by
   * itself only in automatic mode, with no file it loads still being written and the owner not using the page; otherwise
   * it offers the reload. Anything that changes those (a file being written, the mode switched) calls this again, so no
   * timer outlives its reason.
   */
  const settle = (): void => {
    takeIn();
    if (!pending) return disarm();
    const automatic = mode === 'auto' && !loadsHeld(loaded(win, pathOf));
    if (automatic && !busy()) return reload();
    showChip();
    if (!automatic) return disarm();
    if (!waiting) waiting = setInterval(settle, 1000);
  };

  const setMode = (next: unknown) => { if (next === 'manual' || next === 'auto') mode = next; };
  /**
   * Takes the state a message carries (the setting, the files being written), if it is at least as new as what the page
   * has. Every stamped message carries the whole state (`StampedState` in server/workspace.ts), so one newer message
   * never leaves another field behind at an older value. Unstamped news changes nothing.
   */
  const adopt = (news: { epoch?: unknown; version?: unknown; mode?: unknown; running?: unknown; held?: unknown }) => {
    if (!current(news)) return;
    setMode(news.mode);
    // While a turn runs, a server that does not name the files it writes may mean any.
    if (news.running === false) held = [];
    else if (news.running === true) held = Array.isArray(news.held) ? news.held.map(String) : null;
  };

  /** Files changed: kept until the page deals with them (see `takeIn`). Unknown paths mean anything may have. */
  const hear = (paths: unknown, truncated: unknown, at: number) => {
    incoming ??= { paths: new Set(), truncated: false, seq: 0 };
    if (Array.isArray(paths)) for (const path of paths) incoming.paths.add(String(path));
    incoming.truncated ||= truncated === true || !Array.isArray(paths);
    incoming.seq = Math.max(incoming.seq, at);
  };

  /**
   * Another server since (Kansei restarted, maybe mid-turn after writing files): its count starts again, so it cannot
   * say what this page has missed. Any file may have changed. What waits from the old server joins it, and what the
   * page is told carries on counting up from what it was told before.
   */
  const restarted = (stamp: string, count: number) => {
    leave(heard.stamp, stamp);
    heard = { stamp, seq: count };
    covered = count;
    offset = shown + 1;
    if (incoming) incoming.seq = 0;
    hear(null, true, count);
  };

  /**
   * What the server says: its newest change, and the state now (from `/__kansei/changes`, or a change event). `asked`
   * is the count a catch-up asked from: its answer names every file changed since, even if a newer event came first,
   * so it moves `covered` up to its own count. A live event moves it only while nothing is missing.
   */
  type Change = { epoch?: string; version?: number; seq?: number; paths?: unknown; truncated?: unknown; mode?: string; running?: boolean; held?: unknown };
  const changed = (change: Change, asked?: number): void => {
    // A server start the page has moved on from: nothing it says is news (a late answer from before a restart). It may
    // still have been the catch-up that changes were waiting for, so they go on now.
    const from = typeof change.epoch === 'string' && change.epoch ? change.epoch : heard.stamp;
    if (heard.stamp && order(from, heard.stamp) === 'older') return settle();
    adopt(change);
    const count = typeof change.seq === 'number' ? change.seq : 0;
    // A page served without its stamp learns which server it is from the first news it hears.
    if (!heard.stamp) heard = { ...heard, stamp: from };
    if (from !== heard.stamp) restarted(from, count);
    else if (count && (count > heard.seq || (asked !== undefined && count > asked))) {
      heard.seq = Math.max(heard.seq, count);
      hear(change.paths, change.truncated, count);
      if (asked !== undefined || synced) covered = Math.max(covered, count);
    }
    settle();
  };

  const source = new EventSource('/__kansei/events');
  const data = (event: Event) => { try { return JSON.parse((event as MessageEvent).data) ?? {}; } catch { return {}; } };
  source.addEventListener('workspace.changed', (event) => {
    const change = data(event);
    if (typeof change.seq === 'number') return changed(change);
    // An event that could not be read still means the files changed, though not which.
    adopt(change);
    hear(null, true, heard.seq);
    settle();
  });
  // The files being written changed (a turn that wrote one ended, say): what waits for them may go ahead.
  source.addEventListener('workspace.held', (event) => {
    adopt(data(event));
    settle();
  });
  // An agent turn started or ended.
  source.addEventListener('workspace.turn', (event) => {
    adopt(data(event));
    settle();
  });
  // The owner switched between reloading by itself and only on a click: a waiting reload follows the new choice.
  source.addEventListener('workspace.mode', (event) => {
    adopt(data(event));
    settle();
  });
  // On connecting (again, after the server restarted or a phone woke the page): catch up on changes told meanwhile.
  // A page without its served stamp cannot tell what it already shows, so it only follows live events.
  // Changes heard while the answer is on its way wait for it, and join it (see `incoming`). It asks from `covered`, the
  // last count the page heard everything up to. Once the newest connection's answer is in, nothing is missing; if it
  // fails, what waits is handed on as truncated (the page refreshes everything), or with nothing waiting, it asks again.
  /**
   * Whether a catch-up's answer is one: the whole shape the server sends (`WorkspaceChange` with its `StampedState`).
   * Anything else (an error page, another program's JSON) is a failed catch-up, never an answer saying nothing changed.
   */
  const isAnswer = (body: unknown): body is Change & { epoch: string; seq: number; paths: string[] } => {
    if (!body || typeof body !== 'object') return false;
    const answer = body as Record<string, unknown>;
    return typeof answer.epoch === 'string' && answer.epoch !== '' && typeof answer.version === 'number'
      && typeof answer.seq === 'number' && Number.isInteger(answer.seq) && answer.seq >= 0
      && Array.isArray(answer.paths) && answer.paths.every((path) => typeof path === 'string')
      && typeof answer.truncated === 'boolean' && (answer.mode === 'auto' || answer.mode === 'manual') && typeof answer.running === 'boolean';
  };
  const catchUp = (from: number) => {
    const asked = covered;
    catchingUp += 1;
    let signal: AbortSignal | undefined;
    try { signal = AbortSignal.timeout(10_000); } catch { /* no timeouts here */ }
    // Only an OK status with a whole answer counts. An error status, a body that is not JSON or not an answer, a
    // network error, an abort or the timeout all take the one failure path below.
    fetch('/__kansei/changes?since=' + asked, { cache: 'no-store', signal }).then((response) => {
      if (!response.ok) throw new Error(`catch-up answered ${response.status}`);
      return response.json();
    }).then((change: unknown) => {
      if (!isAnswer(change)) throw new Error('catch-up answered something that is not an answer');
      return change;
    }).then((change) => {
      catchingUp -= 1;
      if (from === connection) {
        synced = true;
        retryDelay = 2000;
        if (retry) clearTimeout(retry);
        retry = null;
      }
      changed(change, asked);
      if (from === connection) covered = Math.max(covered, heard.seq);
    }, () => {
      catchingUp -= 1;
      if (from === connection && !synced && !incoming && !retry) {
        retry = setTimeout(() => { retry = null; if (from === connection && !synced) catchUp(from); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 60_000);
      }
      settle();
    });
  };
  source.addEventListener('open', () => {
    if (!epoch) return;
    connection += 1;
    synced = false;
    // A retry left from an earlier connection would ask for it, and stand in the way of this one's.
    if (retry) clearTimeout(retry);
    retry = null;
    retryDelay = 2000;
    catchUp(connection);
  });
  // A new theme in Kansei's settings: swap the theme stylesheet in place (frames' too) instead of reloading.
  source.addEventListener('workspace.theme', () => {
    for (const target of windows()) {
      const link = target.document.getElementById('kansei-theme') as HTMLLinkElement | null;
      if (link) link.href = '/__kansei/theme.css?v=' + Date.now();
    }
  });

  // For a page that takes changes in itself (see the top of this file).
  win.kansei = Object.assign(win.kansei ?? {}, {
    live: {
      framed: false,
      /**
       * Falls back to a full reload, keeping the scroll position: as for a page that has not opted in (when the owner is
       * not using the page, and not while a file it loads is being written), or with `{ now: true }` straight away.
       */
      reload: (options?: { now?: boolean }) => {
        if (options?.now) return reload();
        pending = true;
        settle();
      },
      /** Whether `target` (this window by default, or a frame's) or a frame in it loaded `path`, or a file inside it. */
      uses: (path: string, target: Window = win) => {
        const documents = loaded(target, pathOf);
        if (!documents) return true;
        const folder = String(path).replace(/\/+$/, '') + '/';
        return documents.some((doc) => doc.loaded.some((file) => file === path || file.startsWith(folder)));
      },
    },
  });
}
