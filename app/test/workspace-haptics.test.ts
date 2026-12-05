import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { HAPTIC_GAP_MS, HAPTIC_KINDS, installWorkspaceHaptics } from '../src/workspace-keys.ts';

type Page = { kansei?: { haptic?: (kind?: unknown) => unknown; shortcut?: unknown }; top?: unknown; webkit?: unknown };

/** A page window, in the native app (with the `kanseiHaptics` handler) or not, at a clock the test moves. */
function page(options: { native?: boolean; framed?: boolean; throws?: boolean } = {}) {
  const posted: unknown[] = [];
  const win: Page = { kansei: { shortcut: () => {} } };
  win.top = options.framed ? {} : win;
  if (options.native) {
    win.webkit = { messageHandlers: { kanseiHaptics: { postMessage: (message: unknown) => {
      if (options.throws) throw new Error('gone');
      posted.push(message);
    } } } };
  }
  let clock = 1000;
  installWorkspaceHaptics(win as never, HAPTIC_KINDS, HAPTIC_GAP_MS, () => clock);
  return { haptic: win.kansei!.haptic!, win, posted, advance: (ms: number) => { clock += ms; } };
}

const warn = spyOn(console, 'warn').mockImplementation(() => {});
afterEach(() => warn.mockClear());

describe('kansei.haptic', () => {
  test('sits next to kansei.shortcut', () => {
    const { win } = page();
    expect(typeof win.kansei?.haptic).toBe('function');
    expect(typeof win.kansei?.shortcut).toBe('function');
  });

  test('does nothing in a plain browser, in a frame, or when the app went away, and never throws', () => {
    expect(page().haptic('success')).toBeUndefined();
    const framed = page({ native: true, framed: true });
    framed.haptic('tap');
    expect(framed.posted).toEqual([]);
    expect(() => page({ native: true, throws: true }).haptic('tap')).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  test('posts the kind to the native app', () => {
    const { haptic, posted, advance } = page({ native: true });
    for (const kind of HAPTIC_KINDS) { expect(haptic(kind)).toBeUndefined(); advance(HAPTIC_GAP_MS); }
    expect(posted).toEqual(HAPTIC_KINDS.map((kind) => ({ kind })));
  });

  test('warns about an unknown kind and plays nothing', () => {
    const { haptic, posted } = page({ native: true });
    for (const kind of ['buzz', '', undefined, 3, { kind: 'tap' }]) expect(() => haptic(kind)).not.toThrow();
    expect(posted).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(5);
    // Also in a plain browser, so a typo shows while the widget is written.
    page().haptic('Tap');
    expect(warn).toHaveBeenCalledTimes(6);
  });

  test(`plays at most one every ${HAPTIC_GAP_MS} ms`, () => {
    const { haptic, posted, advance } = page({ native: true });
    haptic('tap');
    haptic('tap');
    advance(HAPTIC_GAP_MS - 1);
    haptic('error');
    expect(posted).toEqual([{ kind: 'tap' }]);
    advance(1);
    haptic('error');
    expect(posted).toEqual([{ kind: 'tap' }, { kind: 'error' }]);
    // A refused call does not push the next one back.
    for (let i = 0; i < 10; i++) { advance(10); haptic('selection'); }
    expect(posted.length).toBe(4);
  });
});
