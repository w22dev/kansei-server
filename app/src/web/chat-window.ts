/**
 * Which of a chat's loaded messages are drawn. A long chat draws only its newest messages, and "Show earlier messages"
 * draws more in steps, so a pane with hundreds of loaded messages stays quick to resize and scroll. Messages that are
 * not drawn stay loaded. Mirrored by `ChatWindow` in apple/Kansei/Views/ChatView.swift.
 *
 * The window is kept as the `seq` of its first message (`from`), or null for the newest `CHAT_WINDOW` messages. A seq
 * rather than an index or id, so messages loading in above or a message taken back do not move it.
 */
export const CHAT_WINDOW = 60;
/** How many more messages each "Show earlier messages" draws. */
export const CHAT_STEP = 50;

interface Sequenced { id: string; seq: number }

/** The index of the first message drawn. However the window was set, the newest `CHAT_WINDOW` are always drawn. */
export function windowStart(messages: readonly Sequenced[], from: number | null): number {
  const newest = Math.max(0, messages.length - CHAT_WINDOW);
  if (from === null) return newest;
  const index = messages.findIndex((message) => message.seq >= from);
  return index === -1 ? newest : Math.min(index, newest);
}

/** The window with `CHAT_STEP` more of the loaded messages drawn above it; null when all of them are drawn already. */
export function showEarlier(messages: readonly Sequenced[], from: number | null): number | null {
  const start = windowStart(messages, from);
  if (start === 0) return null;
  return messages[Math.max(0, start - CHAT_STEP)]!.seq;
}

/** The window that draws the message `id` too, or `from` itself when it does already (or the message is not loaded). */
export function showMessage(messages: readonly Sequenced[], from: number | null, id: string): number | null {
  const index = messages.findIndex((message) => message.id === id);
  if (index === -1 || index >= windowStart(messages, from)) return from;
  return messages[index]!.seq;
}

/** The window held where it is: what the newest-messages window draws now, so new messages no longer move it. */
export function holdWindow(messages: readonly Sequenced[], from: number | null): number | null {
  if (from !== null || !messages.length) return from;
  return messages[windowStart(messages, null)]!.seq;
}

/**
 * Going to the newest message from a window set to draw more: whether that draws fewer messages, so the list can only
 * be scrolled to its end once they are gone. When it draws the same ones (the window was only held), the list is
 * scrolled straight away, as nothing will be drawn again to do it.
 */
export function newestRedraws(messages: readonly Sequenced[], from: number | null): boolean {
  return from !== null && windowStart(messages, from) !== windowStart(messages, null);
}

/** A message's row and how far it is from the top of the chat's view. */
export interface Reading { id: string; offset: number }

/**
 * A promise to keep the owner where they are reading while earlier messages are added above: the message read and
 * where its row is. It is kept up to date with what the owner does until the messages are there (`readerActs`), and
 * only then is the list moved to put that row back (`landAnchor`).
 */
export interface Anchor extends Reading {
  /** The chat it is for. */
  agentId: string | null;
  /** What it waits for: the window drawing a new first message ('shown'), or the page before arriving ('page'). */
  until: 'shown' | 'page';
  /** The first message drawn ('shown') or loaded ('page') when it was made; it is kept until that changes. */
  first: string;
}

/**
 * What the owner can do while earlier messages are on their way. Scrolling (wheel, trackpad, keys, scroll bar) and
 * jumping (search, outline, quote) move where they read; going to the newest message or sending one takes them to the
 * end; opening another chat leaves this one.
 */
export type ReaderAction =
  | { kind: 'scroll' | 'jump'; reading: Reading | null }
  | { kind: 'newest' | 'send' | 'switch' };

/**
 * The anchor after the owner acted: moved to where they read now, so the earlier messages keep them there and not
 * where they were when the messages were asked for; or dropped when they went to the end or left the chat, as there is
 * then nothing to keep (the end is kept by following the newest message).
 */
export function readerActs(anchor: Anchor | null, action: ReaderAction): Anchor | null {
  if (!anchor) return null;
  if (action.kind === 'scroll' || action.kind === 'jump') return action.reading ? { ...anchor, ...action.reading } : anchor;
  return null;
}

/**
 * Whether the anchor's wait is over, and if so the scroll position that puts its row back where it was (null when the
 * row is not drawn). Until then nothing is moved: the list is not changed above the owner, and they may be scrolling.
 */
export function landAnchor(anchor: Anchor, now: { agentId: string | null; firstShown: string | null; firstLoaded: string | null }, scrollTop: number, offsetNow: number | null): { done: boolean; scrollTop: number | null } {
  if (anchor.agentId !== now.agentId) return { done: true, scrollTop: null };
  const done = (anchor.until === 'shown' ? now.firstShown : now.firstLoaded) !== anchor.first;
  return { done, scrollTop: done && offsetNow !== null ? anchoredScroll(scrollTop, anchor, offsetNow) : null };
}

/**
 * The scroll position that puts the anchored message back where it was, from where its row is now. It goes by that row
 * alone, so a message added or growing below it (a reply arriving while the earlier page loads) changes nothing.
 */
export function anchoredScroll(scrollTop: number, anchor: Reading, offsetNow: number): number {
  return scrollTop + offsetNow - anchor.offset;
}
