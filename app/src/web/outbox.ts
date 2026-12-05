import type { Quote } from './api.ts';

/**
 * Sending from a chat's message box, and what happens to a message that does not reach Kansei. Mirrors
 * `KanseiStore.send`, `send(suggestion:to:)`, `resend(_:in:)` and `edit(_:in:)` in the Apple app.
 *
 * Each message sent keeps its own text, quote and files, so a failure can never take what is typed next. Into an empty
 * message box (no text, quote or files) a failed message goes back as it was, with the error above the box. With
 * anything in the box, the box is left alone and the message waits above it ("Not sent: …") until the owner sends it
 * again or, once the box is empty, takes it back to edit. Every chat's box lives in one `Boxes`, which each change reads
 * afresh, so a send that ends late never writes back an older copy of the box.
 */

/** A message on its way, or one that did not reach Kansei. `F` is the composer's file type. */
export interface Outgoing<F> {
  id: string;
  text: string;
  quote: Quote | null;
  files: F[];
  queue: boolean;
  /** Why it was not sent, once it failed while the box was in use. */
  error?: string;
}

/** One chat's message box, and the messages that wait above it. */
export interface Box<F> {
  draft: string;
  quote: Quote | null;
  files: F[];
  unsent: Outgoing<F>[];
  /**
   * Why the message now back in the box was not sent: shown above this chat's box (also after the owner was in another
   * chat when it failed) until a message is sent from it again or one waiting above it is taken back to edit.
   */
  error: string | null;
}

export const emptyBox: Box<never> = { draft: '', quote: null, files: [], unsent: [], error: null };

/**
 * Every chat's message box. Each change starts from the boxes as they are at that moment, never from a copy taken
 * earlier (a render's): an upload that finished, or another send that failed, just before stays in. `get` and
 * `subscribe` are for React's `useSyncExternalStore`.
 */
export class Boxes<F> {
  #boxes: Readonly<Record<string, Box<F>>> = {};
  #listeners = new Set<() => void>();

  get = (): Readonly<Record<string, Box<F>>> => this.#boxes;

  box = (chatId: string): Box<F> => this.#boxes[chatId] ?? emptyBox;

  change = (chatId: string, change: (box: Box<F>) => Box<F>): void => {
    const now = this.box(chatId);
    const next = change(now);
    if (next === now) return;
    this.#boxes = { ...this.#boxes, [chatId]: next };
    for (const listener of this.#listeners) listener();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
}

/** Whether the box holds nothing at all, not even a quote: where a failed message can go back as it was. */
export const isClear = <F>(box: Box<F>): boolean => !box.draft.trim() && !box.files.length && !box.quote;

/** Puts a note into an empty box, for the owner to send or change. Null when the box holds anything: it is left alone. */
export const note = <F>(box: Box<F>, text: string): Box<F> | null => (!box.draft && isClear(box) ? { ...box, draft: text } : null);

/** Takes the box's text, quote and files to send, emptying it. Null when there is nothing to send. */
export function take<F>(box: Box<F>, queue: boolean, id: string): { box: Box<F>; message: Outgoing<F> } | null {
  const text = box.draft.trim();
  if (!text && !box.files.length) return null;
  return {
    box: { ...box, draft: '', quote: null, files: [], error: null },
    message: { id, text, quote: box.quote, files: box.files, queue },
  };
}

/** A starter suggestion, sent on its own: the box (text, quote and files) stays as it is. */
export function suggestion<F>(text: string, id: string): Outgoing<F> | null {
  const trimmed = text.trim();
  return trimmed ? { id, text: trimmed, quote: null, files: [], queue: false } : null;
}

/**
 * Where a message that did not reach Kansei goes: back into an empty box (`restored`, so the error shows above the
 * box), or with its error among the messages waiting above a box in use.
 */
export function failed<F>(box: Box<F>, message: Outgoing<F>, error: string): { box: Box<F>; restored: boolean } {
  if (isClear(box)) return { box: { ...box, draft: message.text, quote: message.quote, files: message.files, error }, restored: true };
  return { box: { ...box, unsent: [...box.unsent, { ...message, error }] }, restored: false };
}

/** Takes a waiting message to send again as it was; the box is not touched. Null when it is no longer there. */
export function resend<F>(box: Box<F>, id: string): { box: Box<F>; message: Outgoing<F> } | null {
  const message = box.unsent.find((item) => item.id === id);
  if (!message) return null;
  const { error: _, ...again } = message;
  return { box: { ...box, unsent: box.unsent.filter((item) => item.id !== id), error: null }, message: again };
}

/** Puts a waiting message back into the box, with its quote and files. Only into an empty box; otherwise nothing changes. */
export function edit<F>(box: Box<F>, id: string): Box<F> {
  const message = box.unsent.find((item) => item.id === id);
  if (!message || !isClear(box)) return box;
  return { draft: message.text, quote: message.quote, files: message.files, unsent: box.unsent.filter((item) => item.id !== id), error: null };
}

/** "1 file · a quote", for a waiting message's row; empty when it has neither. As `UnsentRow.extras` in Composer.swift. */
export function extras<F>(message: Outgoing<F>): string {
  const parts: string[] = [];
  if (message.files.length) parts.push(message.files.length === 1 ? '1 file' : `${message.files.length} files`);
  if (message.quote) parts.push('a quote');
  return parts.join(' · ');
}
