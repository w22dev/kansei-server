import type { shortcutOf as ShortcutOf } from './shortcuts.ts';

/**
 * Keyboard shortcuts inside the Workspace page. Injected as source text, so it must stay self-contained.
 *
 * - ⌘⇧ with any key belongs to the page. Kansei forwards the ones pressed while Kansei has the keyboard
 *   ("kansei:press"), replayed here as a keydown on the focused element, so the page's own listeners see them.
 * - The page can name its shortcuts with `kansei.shortcut(key, label, run)`. Named ones run here, and Kansei lists
 *   them in its command palette.
 * - Kansei's own shortcuts (⌘K, ⌘1…) still work while the page has the keyboard: they are sent up to Kansei.
 *
 * Messages are only taken from the window that frames this page, and only when it is Kansei.
 *
 * In the native app the page is not framed: the app presses keys with `kansei.press(…)` and hears about named
 * shortcuts through the `kanseiKeys` script message handler it installs.
 */
export function installWorkspaceKeys(origins: string[], kept: string[], shortcutOf: typeof ShortcutOf) {
  type Entry = { label: string; run: (event: KeyboardEvent) => void };
  const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const framed = window.parent !== window;
  let parentOrigin: string | null = null;
  let kansei = new Set<string>();
  const named = new Map<string, Entry>();
  let queued = false;

  const native = (window as unknown as { webkit?: { messageHandlers?: { kanseiKeys?: { postMessage(message: unknown): void } } } }).webkit?.messageHandlers?.kanseiKeys;
  const announce = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const shortcuts = [...named].map(([shortcut, entry]) => ({ shortcut, label: entry.label }));
      if (parentOrigin) window.parent.postMessage({ type: 'kansei:workspace-shortcuts', shortcuts }, parentOrigin);
      try { native?.postMessage({ shortcuts }); } catch { /* the app went away */ }
    });
  };
  /** Replays a ⌘⇧ key press Kansei received as a keydown (and keyup) on the focused element. */
  const press = (data: { key?: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }) => {
    const active = document.activeElement;
    const target = active && active !== document.documentElement ? active : document.body ?? document.documentElement;
    const init: KeyboardEventInit = {
      key: data.key, code: data.code, metaKey: Boolean(data.metaKey), ctrlKey: Boolean(data.ctrlKey), altKey: Boolean(data.altKey),
      shiftKey: true, bubbles: true, cancelable: true, composed: true,
    };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
  };
  if (native) queueMicrotask(announce);

  window.addEventListener('message', (event) => {
    if (!framed || event.source !== window.parent || !origins.includes(event.origin)) return;
    const data = event.data as { type?: string; shortcuts?: string[]; key?: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } | null;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'kansei:hello') {
      parentOrigin = event.origin;
      kansei = new Set(Array.isArray(data.shortcuts) ? data.shortcuts : []);
      announce();
    } else if (data.type === 'kansei:press') {
      press(data);
    }
  });

  window.addEventListener('keydown', (event) => {
    const shortcut = shortcutOf(event, apple);
    if (!shortcut) return;
    if (parentOrigin && kansei.has(shortcut)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.parent.postMessage({ type: 'kansei:shortcut', shortcut }, parentOrigin);
      return;
    }
    const entry = named.get(shortcut);
    if (!entry) return;
    event.preventDefault();
    try { entry.run(event); } catch (error) { setTimeout(() => { throw error; }); }
  }, true);

  /**
   * Gives the page a ⌘⇧ shortcut (Ctrl+Shift on other systems): `kansei.shortcut('n', 'New note', () => …)`.
   * `key` is a letter, digit, punctuation key or key name ("Enter", "F2"), optionally "Alt+…". Returns a function
   * that removes the shortcut.
   */
  const addShortcut = (key: string, label: string | ((event: KeyboardEvent) => void), run?: (event: KeyboardEvent) => void) => {
    if (typeof label === 'function') { run = label; label = ''; }
    const parts = String(key).split('+').filter(Boolean);
    const alt = parts.length === 2 && /^(alt|option|opt)$/i.test(parts[0]!);
    const last = parts.at(-1) ?? (String(key).endsWith('+') ? '+' : '');
    const name = last.length === 1 ? last.toUpperCase() : last;
    if (!name || typeof run !== 'function' || parts.length > (alt ? 2 : 1)) {
      console.warn(`kansei.shortcut: give a key such as "n" or "Alt+n", a label and a function (got "${key}").`);
      return () => {};
    }
    if (kept.includes(name)) {
      console.warn(`kansei.shortcut: ⌘⇧${name} is kept for text editing or the browser. Choose another key.`);
      return () => {};
    }
    const id = `Mod+${alt ? 'Alt+' : ''}Shift+${name}`;
    const entry: Entry = { label: String(label || id), run };
    named.set(id, entry);
    announce();
    return () => { if (named.get(id) === entry) { named.delete(id); announce(); } };
  };
  const target = window as unknown as { kansei?: Record<string, unknown> };
  target.kansei = Object.assign(target.kansei ?? {}, {
    shortcut: addShortcut,
    /** For Kansei's native app: presses a ⌘⇧ shortcut in the page. */
    press,
    /** The page's named shortcuts, as Kansei lists them. */
    shortcuts: () => [...named].map(([id, entry]) => ({ shortcut: id, label: entry.label })),
  });
}

/** What `kansei.haptic(kind)` can play. Mirrored by `WorkspaceHaptic` in the native app (KeyboardShortcuts.swift). */
export const HAPTIC_KINDS = ['tap', 'selection', 'success', 'warning', 'error'] as const;
/** At most one haptic this often, so a widget stuck in a loop cannot buzz on and on. The native app checks too. */
export const HAPTIC_GAP_MS = 50;

type HapticWindow = {
  kansei?: Record<string, unknown>;
  top?: unknown;
  webkit?: { messageHandlers?: { kanseiHaptics?: { postMessage(message: unknown): void } } };
};

/**
 * `kansei.haptic(kind)`: haptic feedback from a Workspace widget, played by the native app (iPhone, iPad, and a Mac's
 * Force Touch trackpad) through its `kanseiHaptics` script message handler. Anywhere else (the web UI, the page
 * opened in a browser, a frame inside the page) it does nothing. Never throws, returns nothing. Injected as source
 * text, so it must stay self-contained.
 */
export function installWorkspaceHaptics(
  win: HapticWindow = window as unknown as HapticWindow, kinds: readonly string[] = HAPTIC_KINDS, gap = HAPTIC_GAP_MS,
  now: () => number = () => Date.now(),
) {
  let last = -Infinity;
  const haptic = (kind?: unknown): void => {
    if (typeof kind !== 'string' || !kinds.includes(kind)) {
      console.warn(`kansei.haptic: use one of ${kinds.map((k) => `"${k}"`).join(', ')} (got ${JSON.stringify(kind)}).`);
      return;
    }
    try {
      const native = win.top === win ? win.webkit?.messageHandlers?.kanseiHaptics : undefined;
      if (!native) return;
      const at = now();
      if (at - last < gap) return;
      last = at;
      native.postMessage({ kind });
    } catch { /* the app went away */ }
  };
  win.kansei = Object.assign(win.kansei ?? {}, { haptic });
}
