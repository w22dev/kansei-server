import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { isApple, isWorkspaceShortcut, KEPT_WORKSPACE_KEYS, shortcutOf } from '../shortcuts.ts';

/** On a Mac, iPhone or iPad, Mod is ⌘. */
export const APPLE = isApple(navigator.platform || navigator.userAgent);

/** A shortcut the Workspace page named with `kansei.shortcut`. */
export interface WorkspaceShortcut { shortcut: string; label: string }

const CODES: Record<string, string> = {
  ',': 'Comma', '.': 'Period', '/': 'Slash', ';': 'Semicolon', "'": 'Quote', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash',
  '-': 'Minus', '=': 'Equal', '`': 'Backquote', Space: 'Space',
};

type Press = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey'>;

/** The key press that makes a shortcut, for pressing one in the Workspace from the palette. */
function pressFor(shortcut: string): Press {
  const parts = shortcut.split('+');
  const key = shortcut.endsWith('++') ? '+' : parts.at(-1)!;
  const code = /^[A-Z]$/.test(key) ? `Key${key}` : /^\d$/.test(key) ? `Digit${key}` : CODES[key] ?? key;
  const mod = parts.includes('Mod');
  return {
    key: key.length === 1 ? key.toLowerCase() : key === 'Space' ? ' ' : key, code,
    metaKey: APPLE && mod, ctrlKey: (!APPLE && mod) || parts.includes('Ctrl'), altKey: parts.includes('Alt'),
  };
}

/** The key of a shortcut ("Mod+Shift+K" → "K"). */
const keyOf = (shortcut: string) => (shortcut.endsWith('++') ? '+' : shortcut.split('+').at(-1)!);

/**
 * Kansei's keyboard shortcuts, everywhere in the app and inside the Workspace page:
 * - a shortcut bound to an action runs it (when `run` says it did something, the browser's own use of the keys is stopped);
 * - ⌘⇧ with any other key goes to the Workspace page, which may use it for its own shortcuts;
 * - while a dialog is open (the palette included), shortcuts wait, so typing there is never taken over.
 */
export function useShortcuts(options: {
  shortcuts: Record<string, string | null>;
  run(action: string): boolean;
  frame: RefObject<HTMLIFrameElement | null>;
  workspaceUrl: string | null;
}) {
  const [workspaceShortcuts, setWorkspaceShortcuts] = useState<WorkspaceShortcut[]>([]);
  const run = useRef(options.run);
  run.current = options.run;
  const byShortcut = useMemo(() => {
    const map = new Map<string, string>();
    for (const [action, shortcut] of Object.entries(options.shortcuts)) if (shortcut) map.set(shortcut, action);
    return map;
  }, [options.shortcuts]);
  const workspaceOrigin = useMemo(() => {
    try { return options.workspaceUrl ? new URL(options.workspaceUrl).origin : null; } catch { return null; }
  }, [options.workspaceUrl]);

  const post = useCallback((message: unknown) => {
    const target = options.frame.current?.contentWindow;
    if (target && workspaceOrigin) target.postMessage(message, workspaceOrigin);
  }, [options.frame, workspaceOrigin]);

  /** Tells the page which shortcuts are Kansei's, so it sends them up when it has the keyboard. */
  const hello = useCallback(() => post({ type: 'kansei:hello', shortcuts: [...byShortcut.keys()] }), [post, byShortcut]);
  useEffect(hello, [hello]);

  /** Presses a ⌘⇧ shortcut in the Workspace page. */
  const press = useCallback((shortcut: string) => post({ type: 'kansei:press', ...pressFor(shortcut) }), [post]);

  /** A fresh page has not named any shortcuts yet. Called when the Workspace frame loads. */
  const onFrameLoad = useCallback(() => { setWorkspaceShortcuts([]); hello(); }, [hello]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      const shortcut = shortcutOf(event, APPLE);
      if (!shortcut || document.querySelector('.overlay')) return;
      const action = byShortcut.get(shortcut);
      if (action) {
        if (run.current(action)) { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      if (isWorkspaceShortcut(shortcut) && !KEPT_WORKSPACE_KEYS.includes(keyOf(shortcut))) {
        event.preventDefault();
        post({ type: 'kansei:press', key: event.key, code: event.code, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey });
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (!workspaceOrigin || event.origin !== workspaceOrigin || event.source !== options.frame.current?.contentWindow) return;
      const data = event.data as { type?: string; shortcut?: unknown; shortcuts?: unknown } | null;
      if (data?.type === 'kansei:shortcut' && typeof data.shortcut === 'string') {
        const action = byShortcut.get(data.shortcut);
        if (action && !document.querySelector('.overlay')) run.current(action);
      } else if (data?.type === 'kansei:workspace-shortcuts' && Array.isArray(data.shortcuts)) {
        setWorkspaceShortcuts(data.shortcuts
          .filter((item): item is WorkspaceShortcut => typeof item?.shortcut === 'string' && typeof item?.label === 'string' && isWorkspaceShortcut(item.shortcut))
          .slice(0, 100)
          .map((item) => ({ shortcut: item.shortcut, label: item.label.slice(0, 80) })));
      }
    };
    // Capture: the shortcut wins over the message box and other fields.
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('message', onMessage);
    };
  }, [byShortcut, post, workspaceOrigin, options.frame]);

  return { workspaceShortcuts, press, onFrameLoad };
}
