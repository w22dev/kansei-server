import { expect, test } from 'bun:test';
import { normalizeShortcut, resolveShortcuts, shortcutLabel, shortcutOf, validateShortcuts } from '../src/shortcuts.ts';

const key = (code: string, mods: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}, keyName = '') =>
  ({ key: keyName, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

test('the defaults: ⌘K for the palette, ⌘1…⌘0 for the first ten agents', () => {
  const shortcuts = resolveShortcuts();
  expect(shortcuts.palette).toBe('Mod+K');
  expect(shortcuts.agent1).toBe('Mod+1');
  expect(shortcuts.agent10).toBe('Mod+0');
  expect(shortcuts.reload).toBeNull();
  expect(resolveShortcuts({ agent1: null, reload: 'Mod+Alt+R' })).toMatchObject({ agent1: null, reload: 'Mod+Alt+R' });
});

test('a key press becomes a shortcut from the key’s position, so ⌥ and ⇧ do not change the letter', () => {
  expect(shortcutOf(key('KeyK', { metaKey: true }, 'k'), true)).toBe('Mod+K');
  expect(shortcutOf(key('KeyK', { metaKey: true, altKey: true }, '˚'), true)).toBe('Mod+Alt+K');
  expect(shortcutOf(key('Digit1', { metaKey: true, shiftKey: true }, '!'), true)).toBe('Mod+Shift+1');
  expect(shortcutOf(key('Comma', { metaKey: true }, ','), true)).toBe('Mod+,');
  expect(shortcutOf(key('KeyK', { ctrlKey: true }, 'k'), true)).toBe('Ctrl+K'); // the Control key on a Mac
  expect(shortcutOf(key('KeyK', { ctrlKey: true }, 'k'), false)).toBe('Mod+K'); // Ctrl is Mod elsewhere
  expect(shortcutOf(key('ArrowDown', { altKey: true }, 'ArrowDown'), true)).toBe('Alt+ArrowDown');
  expect(shortcutOf(key('KeyK', {}, 'k'), true)).toBeNull(); // typing
  expect(shortcutOf(key('ShiftLeft', { shiftKey: true }, 'Shift'), true)).toBeNull();
  expect(shortcutOf(key('MetaLeft', { metaKey: true }, 'Meta'), true)).toBeNull();
});

test('shortcuts are written one way and shown the way the keyboard labels them', () => {
  expect(normalizeShortcut('shift+cmd+k')).toBe('Mod+Shift+K');
  expect(normalizeShortcut('Option+Mod+arrowup')).toBe('Mod+Alt+ArrowUp');
  expect(normalizeShortcut('Mod++')).toBe('Mod++');
  expect(normalizeShortcut('Shift+K')).toBeNull();
  expect(normalizeShortcut('Mod+Mod+K')).toBeNull();
  expect(shortcutLabel('Mod+Shift+K', true)).toBe('⇧⌘K');
  expect(shortcutLabel('Mod+Ctrl+Alt+ArrowUp', true)).toBe('⌃⌥⌘↑');
  expect(shortcutLabel('Mod+Shift+K', false)).toBe('Ctrl+Shift+K');
  expect(shortcutLabel('Mod++', true)).toBe('⌘+');
});

test('moving a shortcut to another action needs the old one freed first', () => {
  expect(validateShortcuts({ palette: 'Mod+1' })).toEqual({ error: expect.stringMatching(/used twice/) });
  expect(validateShortcuts({ palette: 'Mod+1', agent1: null })).toEqual({ shortcuts: { palette: 'Mod+1', agent1: null } });
  expect(validateShortcuts({ palette: 'Mod+K' })).toEqual({ shortcuts: {} });
});
