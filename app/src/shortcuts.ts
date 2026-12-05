/**
 * Keyboard shortcuts, shared by the server (which stores the owner's changes), the app, and the script injected
 * into the Workspace page.
 *
 * A shortcut is written as modifiers then a key, joined by "+": "Mod+K", "Mod+1", "Mod+Alt+ArrowDown".
 * "Mod" is ⌘ on Apple devices and Ctrl elsewhere; "Ctrl" is the Control key on a Mac (on other systems it is Mod).
 * Modifiers always come in the order Mod, Ctrl, Alt, Shift.
 *
 * ⌘⇧ (Mod+Shift) with any key belongs to the Workspace: the page agents build can use those for its own shortcuts,
 * so Kansei's own shortcuts never use them.
 */

export interface ShortcutAction { id: string; label: string; group: 'General' | 'Agents' | 'Workspace' }

const agentSlots = Array.from({ length: 10 }, (_, index) => index + 1);

/** Everything a shortcut can do, in the order Settings lists them. */
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  { id: 'palette', label: 'Command palette', group: 'General' },
  { id: 'settings', label: 'Settings', group: 'General' },
  { id: 'focusMessage', label: 'Write a message', group: 'General' },
  { id: 'connect', label: 'Add an agent', group: 'General' },
  { id: 'usage', label: 'Usage limits', group: 'General' },
  ...agentSlots.map((n) => ({ id: `agent${n}`, label: `Go to agent ${n}`, group: 'Agents' as const })),
  { id: 'nextAgent', label: 'Next agent', group: 'Agents' },
  { id: 'previousAgent', label: 'Previous agent', group: 'Agents' },
  { id: 'agentSettings', label: 'This agent’s settings', group: 'Agents' },
  { id: 'stop', label: 'Stop this agent’s reply', group: 'Agents' },
  { id: 'newSession', label: 'This agent’s session', group: 'Agents' },
  { id: 'toggleView', label: 'Switch between chat and Workspace', group: 'Workspace' },
  { id: 'history', label: 'Version history', group: 'Workspace' },
  { id: 'logs', label: 'Logs', group: 'Workspace' },
  { id: 'reload', label: 'Reload the Workspace', group: 'Workspace' },
];

export type ShortcutMap = Record<string, string | null>;

/** The shortcuts Kansei starts with. Actions not listed have none until the owner gives them one. */
export const DEFAULT_SHORTCUTS: Readonly<Record<string, string>> = {
  palette: 'Mod+K',
  settings: 'Mod+,',
  usage: 'Mod+U',
  ...Object.fromEntries(agentSlots.map((n) => [`agent${n}`, `Mod+${n % 10}`])),
};

/** The owner's changes on top of the defaults. A null removes a default. */
export function resolveShortcuts(overrides: ShortcutMap = {}): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const action of SHORTCUT_ACTIONS) result[action.id] = action.id in overrides ? overrides[action.id]! : DEFAULT_SHORTCUTS[action.id] ?? null;
  return result;
}

const MODIFIERS = ['Mod', 'Ctrl', 'Alt', 'Shift'] as const;

/** Writes a shortcut the one way it is stored, or returns null if it is not one. Keys need at least Mod, Ctrl or Alt. */
export function normalizeShortcut(text: string): string | null {
  const parts = text.split('+');
  // "Mod++" is Mod and the plus key.
  if (parts.length > 1 && parts.at(-1) === '' && parts.at(-2) === '') parts.splice(-2, 2, '+');
  const key = parts.pop();
  if (!key) return null;
  const mods = new Set<string>();
  for (const part of parts) {
    const name = MODIFIERS.find((m) => m.toLowerCase() === part.toLowerCase()) ?? (/^(cmd|meta|command)$/i.test(part) ? 'Mod' : /^(option|opt)$/i.test(part) ? 'Alt' : /^control$/i.test(part) ? 'Ctrl' : null);
    if (!name || mods.has(name)) return null;
    mods.add(name);
  }
  if (!mods.has('Mod') && !mods.has('Ctrl') && !mods.has('Alt')) return null;
  const cleanKey = key.length === 1 ? key.toUpperCase() : NAMED_KEYS.find((name) => name.toLowerCase() === key.toLowerCase());
  if (!cleanKey || /\s/.test(cleanKey)) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), cleanKey].join('+');
}

const NAMED_KEYS = ['Enter', 'Escape', 'Backspace', 'Delete', 'Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`)];

/** Mod+Shift with anything: the Workspace's, not Kansei's. */
export const isWorkspaceShortcut = (shortcut: string) => shortcut.startsWith('Mod+') && shortcut.split('+').includes('Shift');

/**
 * Keys the Workspace cannot claim with ⌘⇧: text editing needs them (redo, paste as plain text, selecting with
 * arrows), or the browser keeps them (reopen tab, new window, hard reload, switching tabs).
 */
export const KEPT_WORKSPACE_KEYS = ['Z', 'V', 'R', 'T', 'N', 'W', 'Q', '[', ']', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete'];

/** Checks the owner's shortcut changes. Returns the cleaned map, or a sentence saying what is wrong. */
export function validateShortcuts(input: unknown): { shortcuts: ShortcutMap } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Send the shortcuts as an object.' };
  const ids = new Set(SHORTCUT_ACTIONS.map((action) => action.id));
  const shortcuts: ShortcutMap = {};
  for (const [id, value] of Object.entries(input)) {
    if (!ids.has(id)) return { error: `There is no shortcut called ${id}.` };
    if (value === null) { shortcuts[id] = null; continue; }
    const shortcut = typeof value === 'string' ? normalizeShortcut(value) : null;
    if (!shortcut) return { error: `${String(value)} is not a shortcut Kansei understands. Use ⌘, ⌃ or ⌥ with a key.` };
    if (isWorkspaceShortcut(shortcut)) return { error: '⌘⇧ shortcuts are kept for the Workspace. Choose another.' };
    shortcuts[id] = shortcut;
  }
  // Drop changes that only repeat a default.
  for (const [id, value] of Object.entries(shortcuts)) if ((DEFAULT_SHORTCUTS[id] ?? null) === value) delete shortcuts[id];
  const used = new Map<string, string>();
  for (const [id, shortcut] of Object.entries(resolveShortcuts(shortcuts))) {
    if (!shortcut) continue;
    const other = used.get(shortcut);
    if (other) return { error: `${shortcut} is used twice (${labelOf(other)} and ${labelOf(id)}).` };
    used.set(shortcut, id);
  }
  return { shortcuts };
}

const labelOf = (id: string) => SHORTCUT_ACTIONS.find((action) => action.id === id)?.label ?? id;

/**
 * The shortcut a key press makes, or null for a key on its own or a modifier by itself.
 * Letters and digits come from the key's position (event.code), so ⌥ and ⇧ do not turn "K" into "˚" or "1" into "!".
 *
 * Self-contained: it is also injected into the Workspace page as source text.
 */
export function shortcutOf(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>, apple: boolean): string | null {
  const PUNCTUATION: Record<string, string> = {
    Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Minus: '-', Equal: '=', Backquote: '`', IntlBackslash: '§', IntlYen: '¥', IntlRo: '_', Space: 'Space',
  };
  const code = event.code || '';
  let key: string | undefined;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^Numpad\d$/.test(code)) key = code.slice(6);
  else if (PUNCTUATION[code]) key = PUNCTUATION[code];
  else if (event.key && !['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn', 'OS', 'Hyper', 'Super', 'Dead', 'Unidentified', 'Process'].includes(event.key)) {
    key = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  }
  if (!key) return null;
  const mod = apple ? event.metaKey : event.ctrlKey || event.metaKey;
  const ctrl = apple && event.ctrlKey;
  if (!mod && !ctrl && !event.altKey) return null;
  return [mod && 'Mod', ctrl && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', key].filter(Boolean).join('+');
}

/** True on a Mac, iPhone or iPad, where Mod is ⌘. */
export const isApple = (platform: string) => /Mac|iPhone|iPad|iPod/i.test(platform);

const SYMBOLS: Record<string, string> = {
  Enter: '↩', Escape: 'Esc', Backspace: '⌫', Delete: '⌦', Tab: '⇥', Space: 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  PageUp: 'PgUp', PageDown: 'PgDn',
};

/** A shortcut as the keyboard shows it: "⌘K" on Apple devices, "Ctrl+K" elsewhere. */
export function shortcutLabel(shortcut: string, apple: boolean): string {
  const parts = shortcut === '+' ? ['+'] : shortcut.endsWith('++') ? [...shortcut.slice(0, -2).split('+'), '+'] : shortcut.split('+');
  const key = parts.pop()!;
  if (apple) {
    const glyph: Record<string, string> = { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' };
    // Apple's order: ⌃⌥⇧⌘.
    const order = ['Ctrl', 'Alt', 'Shift', 'Mod'];
    return parts.sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((part) => glyph[part]).join('') + (SYMBOLS[key] ?? key);
  }
  const words: Record<string, string> = { Mod: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift' };
  return [...new Set(parts.map((part) => words[part]))].concat(SYMBOLS[key] ?? key).join('+');
}
