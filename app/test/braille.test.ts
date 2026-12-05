import { expect, test } from 'bun:test';
import { BRAILLE_FRAMES, BRAILLE_INTERVAL_MS, BrailleClock, brailleFrame, drawnOnPage } from '../src/web/braille.ts';

test('the spinner has ten Braille pattern frames', () => {
  expect(BRAILLE_FRAMES).toHaveLength(10);
  for (const frame of BRAILLE_FRAMES) {
    expect([...frame]).toHaveLength(1);
    const code = frame.codePointAt(0)!;
    expect(code >= 0x2800 && code <= 0x28ff).toBe(true);
  }
});

test('a frame each 80 ms, holding through a late or early tick, and round again after the tenth', () => {
  expect(BRAILLE_INTERVAL_MS).toBe(80);
  for (const elapsed of [0, -80, Number.NaN, Number.POSITIVE_INFINITY]) expect(brailleFrame(elapsed)).toBe(BRAILLE_FRAMES[0]);
  BRAILLE_FRAMES.forEach((frame, step) => {
    const nominal = step * BRAILLE_INTERVAL_MS;
    expect(brailleFrame(nominal)).toBe(frame);
    expect(brailleFrame(nominal + 20)).toBe(frame);
    if (step > 0) expect(brailleFrame(nominal - 20)).toBe(frame);
  });
  expect(brailleFrame(BRAILLE_FRAMES.length * BRAILLE_INTERVAL_MS)).toBe(BRAILLE_FRAMES[0]);
});

/**
 * A page for the clock: a fake timer and time, Reduce Motion, and the events the page watches (the shell's data-view
 * and data-panes, resize, the tab), and whether the chat pane shows, as the app's CSS decides it.
 */
function page() {
  const state = { now: 0, still: false, watching: 0, view: 'chat' as 'chat' | 'workspace', narrow: true, chatHiddenWide: false };
  let tick: (() => void) | null = null;
  let timers = 0;
  let refresh: (() => void) | null = null;
  const clock = new BrailleClock({
    now: () => state.now,
    every: (callback) => { tick = callback; timers += 1; return timers; },
    cancel: () => { tick = null; },
    still: () => state.still,
    watch: (callback) => { refresh = callback; state.watching += 1; return () => { refresh = null; state.watching -= 1; }; },
  });
  /** The chat pane can be seen: in a narrow window when Chat is chosen, in a wide one unless it is hidden. */
  const chatShown = () => (state.narrow ? state.view === 'chat' : !state.chatHiddenWide);
  const spinner = () => {
    const drawn: string[] = [];
    return { drawn, handle: { shown: chatShown, draw: (frame: string) => drawn.push(frame) } };
  };
  /** Moves time on by `ms`, firing the timer each 80 ms while it runs. Returns how many times it fired. */
  const run = (ms: number) => {
    let fired = 0;
    for (let at = BRAILLE_INTERVAL_MS; at <= ms; at += BRAILLE_INTERVAL_MS) {
      state.now += BRAILLE_INTERVAL_MS;
      if (tick) { tick(); fired += 1; }
    }
    return fired;
  };
  /** What the page tells the clock when a pane switches, the window resizes or the tab comes back. */
  const event = () => refresh?.();
  return { clock, state, spinner, run, event, timers: () => timers };
}

test('switching a narrow window from Chat to the Workspace stops the clock, and back to Chat starts it again', () => {
  const { clock, state, spinner, run, event } = page();
  const one = spinner();
  clock.add(one.handle);
  expect(clock.running).toBe(true);
  expect(run(800)).toBe(10);
  expect(one.drawn.slice(1, 11)).toEqual([...BRAILLE_FRAMES.slice(1), BRAILLE_FRAMES[0]]);

  // The Workspace tab: the chat stays laid out, hidden (visibility: hidden), so only the shell's data-view changes.
  state.view = 'workspace';
  event();
  expect(clock.running).toBe(false);
  const drawn = one.drawn.length;
  expect(run(1600)).toBe(0);
  expect(one.drawn).toHaveLength(drawn);

  // Even with no event, the next tick notices and stops.
  state.view = 'chat';
  event();
  expect(clock.running).toBe(true);
  state.view = 'workspace';
  expect(run(800)).toBe(1);
  expect(clock.running).toBe(false);

  // Back to Chat: it moves again.
  state.view = 'chat';
  event();
  expect(clock.running).toBe(true);
  expect(run(400)).toBe(5);
  expect(one.drawn.length).toBeGreaterThan(drawn + 5);
});

test('resizing between the wide and narrow layouts starts and stops the clock with the chat', () => {
  const { clock, state, spinner, run, event } = page();
  state.view = 'workspace';
  const one = spinner();
  clock.add(one.handle);
  // Narrow, on the Workspace: nothing moves.
  expect(clock.running).toBe(false);
  expect(run(800)).toBe(0);
  // Wider than the narrow layout: the chat is beside the Workspace again.
  state.narrow = false;
  event();
  expect(clock.running).toBe(true);
  expect(run(400)).toBe(5);
  // Narrow again, still on the Workspace.
  state.narrow = true;
  event();
  expect(clock.running).toBe(false);
  // Wide with the chat hidden (display: none) is not seen either.
  state.narrow = false;
  state.chatHiddenWide = true;
  event();
  expect(clock.running).toBe(false);
  state.chatHiddenWide = false;
  event();
  expect(clock.running).toBe(true);
});

test('every spinner shares one timer, and the page is watched only while there is a spinner', () => {
  const { clock, state, spinner, run, timers } = page();
  const one = spinner();
  const two = spinner();
  const removeOne = clock.add(one.handle);
  const removeTwo = clock.add(two.handle);
  expect(timers()).toBe(1);
  expect(state.watching).toBe(1);
  run(240);
  expect(one.drawn.at(-1)).toBe(two.drawn.at(-1)!);
  removeOne();
  expect(clock.running).toBe(true);
  removeTwo();
  expect(clock.running).toBe(false);
  expect(state.watching).toBe(0);
});

test('with Reduce Motion every spinner holds its first frame and no timer runs', () => {
  const { clock, state, spinner, run, event } = page();
  const one = spinner();
  clock.add(one.handle);
  run(400);
  state.still = true;
  event();
  expect(clock.running).toBe(false);
  expect(one.drawn.at(-1)).toBe(BRAILLE_FRAMES[0]);
  expect(run(800)).toBe(0);
  state.still = false;
  event();
  expect(clock.running).toBe(true);
});

test('a spinner counts as drawn only with boxes and computed visibility visible', () => {
  const element = (boxes: number) => ({ getClientRects: () => ({ length: boxes }) }) as unknown as Element;
  const view = (visibility: string) => ({ getComputedStyle: () => ({ visibility }) });
  expect(drawnOnPage(element(1), view('visible'))).toBe(true);
  // The narrow layout's hidden pane.
  expect(drawnOnPage(element(1), view('hidden'))).toBe(false);
  // The wide layout's hidden chat, or a folded part: display: none leaves no boxes.
  expect(drawnOnPage(element(0), view('visible'))).toBe(false);
});
