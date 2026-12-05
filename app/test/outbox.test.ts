import { expect, test } from 'bun:test';
import type { Quote } from '../src/web/api.ts';
import * as outbox from '../src/web/outbox.ts';
import type { Outgoing } from '../src/web/outbox.ts';

// The same cases as the Apple app's StoreTests (sendEmptiesTheBoxAtOnceAndAFailurePutsItBack and the rest), on the
// rules Chat.tsx sends by.

type File = { key: string; uploaded?: boolean };
const file = (key: string): File => ({ key });
const quote = (id: string): Quote => ({ id, role: 'agent', fromAgentId: null, text: `quoted ${id}`, excerpt: true });

/**
 * Chats as Chat.tsx wires them: every change goes through one `Boxes`, a send that ends reads the box as it is then,
 * and each send waits until the test lets it through or fails it, in whatever order the test picks.
 */
function chats(start: Partial<outbox.Box<File>> = {}, id = 'alpha') {
  const boxes = new outbox.Boxes<File>();
  boxes.change(id, (now) => ({ ...now, ...start }));
  let key = 0;
  const sent: Outgoing<File>[] = [];
  const waiting = new Map<string, { chat: string; message: Outgoing<File> }>();
  const deliver = (chat: string, message: Outgoing<File>) => {
    sent.push(message);
    waiting.set(message.text, { chat, message });
  };
  const settle = (text: string, how: 'pass' | 'fail') => {
    const send = waiting.get(text);
    if (!send) throw new Error(`${text} was never sent`);
    waiting.delete(text);
    if (how === 'fail') boxes.change(send.chat, (now) => outbox.failed(now, send.message, 'Kansei is busy (503).').box);
  };
  return {
    boxes,
    box: (chat = id) => boxes.box(chat),
    sent,
    type(change: Partial<outbox.Box<File>>, chat = id) { boxes.change(chat, (now) => ({ ...now, ...change })); },
    /** An upload for this chat's box finishing, as `attach` in Chat.tsx changes it. */
    uploaded(fileKey: string, chat = id) {
      boxes.change(chat, (now) => ({ ...now, files: now.files.map((item) => (item.key === fileKey ? { ...item, uploaded: true } : item)) }));
    },
    send(queue = false, chat = id) {
      const taken = outbox.take(boxes.box(chat), queue, `out-${key += 1}`);
      if (!taken) return;
      boxes.change(chat, () => taken.box);
      deliver(chat, taken.message);
    },
    suggest(text: string, chat = id) {
      const message = outbox.suggestion<File>(text, `out-${key += 1}`);
      if (!message) return;
      boxes.change(chat, (now) => (now.error ? { ...now, error: null } : now));
      deliver(chat, message);
    },
    resend(messageId: string, chat = id) {
      const again = outbox.resend(boxes.box(chat), messageId);
      if (!again) return;
      boxes.change(chat, () => again.box);
      deliver(chat, again.message);
    },
    edit(messageId: string, chat = id) { boxes.change(chat, (now) => outbox.edit(now, messageId)); },
    pass: (text: string) => settle(text, 'pass'),
    fail: (text: string) => settle(text, 'fail'),
  };
}
const chat = chats;

test('sending empties the box at once, and a failure into an empty box puts text, quote and files back', () => {
  const c = chat({ draft: 'Hello there', files: [file('a')], quote: quote('qa') });
  c.send();
  expect(c.box()).toEqual({ draft: '', quote: null, files: [], unsent: [], error: null });
  c.fail('Hello there');
  expect(c.box().draft).toBe('Hello there');
  expect(c.box().files).toEqual([file('a')]);
  expect(c.box().quote).toEqual(quote('qa'));
  expect(c.box().error).toBe('Kansei is busy (503).');
  expect(c.box().unsent).toEqual([]);
  // Sending from the box again clears it.
  c.send();
  expect(c.box().error).toBeNull();
});

test('a failed send never takes the new draft, keeps its own text, quote and files, and goes back only into an empty box', () => {
  const c = chat({ draft: 'A', files: [file('a')], quote: quote('qa') });
  c.send();
  c.type({ draft: 'B, typed since' });
  c.fail('A');
  expect(c.box().draft).toBe('B, typed since');
  expect(c.box().files).toEqual([]);
  expect(c.box().quote).toBeNull();
  expect(c.box().error).toBeNull();
  expect(c.box().unsent).toHaveLength(1);
  const kept = c.box().unsent[0]!;
  expect(kept).toMatchObject({ text: 'A', files: [file('a')], quote: quote('qa'), error: 'Kansei is busy (503).' });
  expect(outbox.extras(kept)).toBe('1 file · a quote');

  // Not while the box is in use; once it is empty, whole.
  c.edit(kept.id);
  expect(c.box().draft).toBe('B, typed since');
  expect(c.box().unsent).toHaveLength(1);
  c.type({ draft: '' });
  expect(outbox.isClear(c.box())).toBe(true);
  c.edit(kept.id);
  expect(c.box()).toEqual({ draft: 'A', files: [file('a')], quote: quote('qa'), unsent: [], error: null });
});

test('a quote alone counts as a box in use', () => {
  const c = chat({ draft: 'A' });
  c.send();
  c.type({ quote: quote('qb') });
  c.fail('A');
  expect(c.box().quote).toEqual(quote('qb'));
  expect(c.box().draft).toBe('');
  expect(c.box().unsent.map((message) => message.text)).toEqual(['A']);
});

for (const firstFailsFirst of [true, false]) {
  test(`two failed sends are both kept with their own quote and files (${firstFailsFirst ? 'first' : 'second'} fails first)`, () => {
    const c = chat({ draft: 'A', files: [file('a')], quote: quote('qa') });
    c.send();
    c.type({ draft: 'B', files: [file('b')], quote: quote('qb') });
    c.send();
    for (const text of firstFailsFirst ? ['A', 'B'] : ['B', 'A']) c.fail(text);

    // The first to fail found the box empty and went back into it; the other waits with its own things.
    const [inBox, waiting] = firstFailsFirst
      ? [{ text: 'A', file: file('a'), quote: quote('qa') }, { text: 'B', file: file('b'), quote: quote('qb') }]
      : [{ text: 'B', file: file('b'), quote: quote('qb') }, { text: 'A', file: file('a'), quote: quote('qa') }];
    expect(c.box().draft).toBe(inBox.text);
    expect(c.box().files).toEqual([inBox.file]);
    expect(c.box().quote).toEqual(inBox.quote);
    expect(c.box().unsent).toHaveLength(1);
    const kept = c.box().unsent[0]!;
    expect(kept).toMatchObject({ text: waiting.text, files: [waiting.file], quote: waiting.quote });

    // Resend sends it as it was, without touching the box.
    c.resend(kept.id);
    c.pass(waiting.text);
    expect(c.sent.at(-1)).toEqual({ id: kept.id, text: waiting.text, files: [waiting.file], quote: waiting.quote, queue: false });
    expect(c.box().unsent).toEqual([]);
    expect(c.box().draft).toBe(inBox.text);
    expect(c.box().files).toEqual([inBox.file]);
  });
}

test('a starter suggestion is sent on its own and leaves the draft, quote and files alone', () => {
  const c = chat({ draft: 'My own draft', files: [file('a')], quote: quote('qa') });
  c.suggest('What can you do?');
  c.pass('What can you do?');
  expect(c.sent).toHaveLength(1);
  expect(c.sent[0]).toMatchObject({ text: 'What can you do?', files: [], quote: null });
  expect(c.box()).toEqual({ draft: 'My own draft', files: [file('a')], quote: quote('qa'), unsent: [], error: null });

  // One that fails while the draft is there waits beside it.
  c.suggest('Plan my week');
  c.fail('Plan my week');
  expect(c.box().draft).toBe('My own draft');
  expect(c.box().unsent.map((message) => message.text)).toEqual(['Plan my week']);
});

test('nothing to send sends nothing', () => {
  const c = chat({ draft: '   ' });
  c.send();
  c.suggest('  ');
  expect(c.sent).toEqual([]);
  expect(c.box().draft).toBe('   ');
});

// QA round 2 on 41240e0. The page read the box from its last render, so a change made since (an upload that finished)
// was written back over by a send failing before the next render.
test('an upload that finished just before another send fails stays finished, and the next message can be sent', () => {
  const c = chat({ draft: 'A' });
  c.send();
  c.type({ files: [file('next')] });
  // In this order, with no render between: the upload lands, then A fails.
  c.uploaded('next');
  c.fail('A');
  expect(c.box().files).toEqual([{ key: 'next', uploaded: true }]);
  expect(c.box().unsent.map((message) => message.text)).toEqual(['A']);
  expect(c.box().unsent[0]!.files).toEqual([]);
  c.type({ draft: 'B' });
  c.send();
  expect(c.sent.at(-1)).toMatchObject({ text: 'B', files: [{ key: 'next', uploaded: true }] });
});

test('a send that fails while another chat is open keeps its error with its own chat until it is sent again', () => {
  const c = chats({ draft: 'X: sent from Alpha' });
  c.send();
  c.type({ draft: "Bravo's own draft" }, 'bravo');
  c.fail('X: sent from Alpha');
  expect(c.box('alpha')).toMatchObject({ draft: 'X: sent from Alpha', error: 'Kansei is busy (503).' });
  expect(c.box('bravo')).toEqual({ ...outbox.emptyBox, draft: "Bravo's own draft" });
  // Still there when the owner comes back and types, gone once it is sent again.
  c.type({ draft: 'X: sent from Alpha, changed' });
  expect(c.box('alpha').error).toBe('Kansei is busy (503).');
  c.send();
  expect(c.box('alpha').error).toBeNull();
});

test('taking a waiting message back to edit clears the chat\'s error', () => {
  const c = chat({ draft: 'A' });
  c.send();
  c.type({ draft: 'B' });
  c.send();
  c.fail('A');
  c.fail('B');
  expect(c.box()).toMatchObject({ draft: 'A', error: 'Kansei is busy (503).' });
  c.type({ draft: '' });
  c.edit(c.box().unsent[0]!.id);
  expect(c.box()).toMatchObject({ draft: 'B', error: null, unsent: [] });
});

test('a change that changes nothing tells no one', () => {
  const boxes = new outbox.Boxes<File>();
  let told = 0;
  const stop = boxes.subscribe(() => { told += 1; });
  boxes.change('alpha', (now) => now);
  expect(told).toBe(0);
  boxes.change('alpha', (now) => ({ ...now, draft: 'x' }));
  expect(told).toBe(1);
  expect(boxes.get().alpha?.draft).toBe('x');
  stop();
  boxes.change('alpha', (now) => ({ ...now, draft: 'y' }));
  expect(told).toBe(1);
});
