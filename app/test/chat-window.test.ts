import { expect, test } from 'bun:test';
import { CHAT_STEP, CHAT_WINDOW, anchoredScroll, holdWindow, landAnchor, newestRedraws, readerActs, showEarlier, showMessage, windowStart, type Anchor } from '../src/web/chat-window.ts';

/** A chat of `count` messages, m0 (seq 1) to the newest. */
const chat = (count: number, firstSeq = 1) => Array.from({ length: count }, (_, index) => ({ id: `m${index + firstSeq - 1}`, seq: index + firstSeq }));

test('a long chat draws only its newest messages; a short one draws them all', () => {
  expect(windowStart(chat(1200), null)).toBe(1200 - CHAT_WINDOW);
  expect(windowStart(chat(CHAT_WINDOW), null)).toBe(0);
  expect(windowStart(chat(10), null)).toBe(0);
  expect(windowStart([], null)).toBe(0);
});

test('showing earlier messages draws them in steps, down to the first loaded', () => {
  const messages = chat(200);
  let from: number | null = null;
  const starts: number[] = [];
  for (let next = showEarlier(messages, from); next !== null; next = showEarlier(messages, from)) {
    from = next;
    starts.push(windowStart(messages, from));
  }
  expect(starts).toEqual([200 - CHAT_WINDOW - CHAT_STEP, 200 - CHAT_WINDOW - 2 * CHAT_STEP, 0]);
  // All drawn: the next step is the server's.
  expect(showEarlier(messages, from)).toBeNull();
});

test('the window stays on its message when earlier messages load in above it', () => {
  const messages = chat(100, 101);
  const from = showEarlier(messages, null)!;
  const first = messages[windowStart(messages, from)]!.id;
  const loaded = [...chat(100), ...messages];
  expect(loaded[windowStart(loaded, from)]!.id).toBe(first);
});

test('a new message while the owner reads earlier ones does not move the window', () => {
  const messages = chat(300);
  // Scrolled up from the newest messages: the window is held where it is.
  const held = holdWindow(messages, null);
  const first = messages[windowStart(messages, held)]!.id;
  const more = chat(305);
  expect(more[windowStart(more, held)]!.id).toBe(first);
  // Left as the newest messages, it would have moved down.
  expect(more[windowStart(more, null)]!.id).not.toBe(first);
  // A window already set is kept.
  expect(holdWindow(messages, 5)).toBe(5);
});

test('however the window is set, the newest messages are drawn', () => {
  const messages = chat(300);
  expect(windowStart(messages, 10_000)).toBe(300 - CHAT_WINDOW);
  // Its first message taken back: it starts at the next one.
  const without = messages.filter((message) => message.seq !== 101);
  expect(without[windowStart(without, 101)]!.seq).toBe(102);
});

test('jumping to a message that is not drawn draws the chat from it on', () => {
  const messages = chat(500);
  const from = showMessage(messages, null, 'm20');
  expect(messages[windowStart(messages, from)]!.id).toBe('m20');
  // Already drawn, or not loaded at all: the window stays.
  expect(showMessage(messages, null, 'm480')).toBeNull();
  expect(showMessage(messages, 300, 'm400')).toBe(300);
  expect(showMessage(messages, null, 'missing')).toBeNull();
});

test('going to the newest message scrolls at once when it draws the same messages, and after the redraw when it draws fewer', () => {
  const messages = chat(500);
  // Scrolled up without showing earlier ones: the window was only held, so nothing is drawn again.
  expect(newestRedraws(messages, holdWindow(messages, null))).toBe(false);
  // The newest window already.
  expect(newestRedraws(messages, null)).toBe(false);
  // Earlier messages shown: going to the newest draws fewer, then goes to the end.
  expect(newestRedraws(messages, showEarlier(messages, null))).toBe(true);
  // A short chat draws all of its messages either way.
  expect(newestRedraws(chat(20), 1)).toBe(false);
});

test('the message read goes back where it was by its own row, whatever arrived below it', () => {
  // Read 58 px below the top of the view, scrolled to the top of the list.
  const anchor = { id: 'm1100', offset: 58 };
  // A page of 9,000 px drawn above it pushes its row down by 9,000 px: scroll down by that much.
  expect(anchoredScroll(0, anchor, 58 + 9000)).toBe(9000);
  // The same page while a long reply of 26,000 px arrived below: the row is just as far down, so the answer is the same.
  // (Going by how much taller the whole list grew, as before, would have scrolled 35,000 px.)
  expect(anchoredScroll(0, anchor, 58 + 9000)).toBe(9000);
  // Scrolled a little when the page landed: only the difference is made up.
  expect(anchoredScroll(120, anchor, 58 + 9000 - 120)).toBe(9000);
  // Nothing was added above it: nothing moves.
  expect(anchoredScroll(300, anchor, 58)).toBe(300);
});

/** Asked for the page before m1100, reading m1100 58 px below the top of the view. */
const pending: Anchor = { agentId: 'kit', id: 'm1100', offset: 58, until: 'page', first: 'm1100' };
/** The chat once the page before has landed above. */
const landed = { agentId: 'kit', firstShown: 'm1000', firstLoaded: 'm1000' };

test('nothing moves until the page lands, then the message read goes back where it was', () => {
  // A reply streaming in below while the page is on its way: not landed, nothing moved.
  expect(landAnchor(pending, { agentId: 'kit', firstShown: 'm1100', firstLoaded: 'm1100' }, 0, 58)).toEqual({ done: false, scrollTop: null });
  // Landed: the page drew 9,000 px above the row.
  expect(landAnchor(pending, landed, 0, 9058)).toEqual({ done: true, scrollTop: 9000 });
  // Showing loaded messages waits for the window instead.
  const shown: Anchor = { ...pending, until: 'shown' };
  expect(landAnchor(shown, { agentId: 'kit', firstShown: 'm1100', firstLoaded: 'm1000' }, 0, 58).done).toBe(false);
  expect(landAnchor(shown, { agentId: 'kit', firstShown: 'm1050', firstLoaded: 'm1000' }, 0, 5058)).toEqual({ done: true, scrollTop: 5000 });
});

test('scrolling while the page loads keeps the owner where they scrolled to, not where they asked', () => {
  // Scrolled down 1,700 px: now reading m1130, 20 px below the top.
  const scrolled = readerActs(pending, { kind: 'scroll', reading: { id: 'm1130', offset: 20 } })!;
  expect(scrolled).toMatchObject({ id: 'm1130', offset: 20, until: 'page', first: 'm1100' });
  // The page lands 9,000 px above: m1130's row is now 9,020 px down from the view's top, at scroll 1,700.
  expect(landAnchor(scrolled, landed, 1700, 9020)).toEqual({ done: true, scrollTop: 10_700 });
  // (The anchor made when it was asked for would have taken them back up to m1100.)
  expect(landAnchor(pending, landed, 1700, 9058 - 1700).scrollTop).toBe(9000);
  // Scrolling to where nothing is drawn keeps the last place.
  expect(readerActs(scrolled, { kind: 'scroll', reading: null })).toEqual(scrolled);
});

test('a jump while the page loads keeps the owner at the message jumped to', () => {
  const jumped = readerActs(pending, { kind: 'jump', reading: { id: 'm1180', offset: 300 } })!;
  expect(jumped).toMatchObject({ id: 'm1180', offset: 300 });
  // Drawn messages above the jump do not finish the wait; the page does.
  expect(landAnchor(jumped, { agentId: 'kit', firstShown: 'm1060', firstLoaded: 'm1100' }, 4000, 300).done).toBe(false);
  expect(landAnchor(jumped, landed, 4000, 9300)).toEqual({ done: true, scrollTop: 13_000 });
});

test('going to the newest message, sending, or opening another chat while the page loads drops the anchor', () => {
  expect(readerActs(pending, { kind: 'newest' })).toBeNull();
  expect(readerActs(pending, { kind: 'send' })).toBeNull();
  expect(readerActs(pending, { kind: 'switch' })).toBeNull();
  // Even after scrolling first.
  expect(readerActs(readerActs(pending, { kind: 'scroll', reading: { id: 'm1130', offset: 20 } }), { kind: 'newest' })).toBeNull();
  // Nothing pending: nothing to do.
  expect(readerActs(null, { kind: 'scroll', reading: { id: 'm1', offset: 0 } })).toBeNull();
  // An anchor of another chat that is still about: done, and it moves nothing.
  expect(landAnchor(pending, { ...landed, agentId: 'qa' }, 0, 9058)).toEqual({ done: true, scrollTop: null });
});
