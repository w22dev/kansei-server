import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sentLabel, type Message } from '../src/web/api.ts';
import { MapPreview, marksOf } from '../src/web/MapPreview.tsx';

// Local times, so the tests read the same in any time zone.
const now = new Date(2026, 10, 28, 23, 50).getTime();
const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();
/** ICU puts a narrow no-break space before AM and PM. */
const label = (...args: Parameters<typeof sentLabel>) => sentLabel(...args).replace(/\s/g, ' ');

test('the outline says when a message was sent: today, yesterday, this year, or with its year', () => {
  expect(label(at(2026, 10, 28, 23, 31), now, 'en-US')).toBe('Today 11:31 PM');
  expect(label(at(2026, 10, 28, 0, 0), now, 'en-US')).toBe('Today 12:00 AM');
  expect(label(at(2026, 10, 27, 9, 5), now, 'en-US')).toBe('Yesterday 9:05 AM');
  expect(label(at(2026, 10, 26, 16, 12), now, 'en-US')).toBe('Nov 26, 4:12 PM');
  expect(label(at(2026, 0, 1, 8, 0), now, 'en-US')).toBe('Jan 1, 8:00 AM');
  expect(label(at(2025, 11, 31, 22, 15), now, 'en-US')).toBe('Dec 31, 2025, 10:15 PM');
});

test('it follows the locale and its 12- or 24-hour clock', () => {
  expect(label(at(2026, 10, 28, 23, 31), now, 'en-GB')).toBe('Today 23:31');
  expect(label(at(2026, 10, 28, 23, 31), now, 'en-US', false)).toBe('Today 23:31');
  expect(label(at(2026, 10, 26, 16, 12), now, 'en-GB')).toBe('26 Nov, 16:12');
  expect(label(at(2025, 11, 31, 22, 15), now, 'en-GB')).toBe('31 Dec 2025, 22:15');
});

test('an unreadable time is left out', () => {
  expect(sentLabel('not a date', now)).toBe('');
});

test('the preview card shows the time above the message and the reply', () => {
  const sentAt = at(2026, 10, 27, 9, 5);
  const html = renderToStaticMarkup(createElement(MapPreview, { mark: { id: 'm1', text: 'Make a clock', reply: 'Added it.', sentAt }, agentName: 'Agent A', top: 40, now }));
  const time = html.match(/<time class="sent" dateTime="([^"]+)">([^<]+)<\/time>/);
  expect(time?.[1]).toBe(sentAt);
  expect(time?.[2]).toBe(sentLabel(sentAt, now));
  expect(time?.[2]).toStartWith('Yesterday ');
  expect(html.indexOf('class="sent"')).toBeLessThan(html.indexOf('class="asked"'));
  expect(html).toContain('<p class="asked">Make a clock</p>');
  expect(html).toContain('<strong>Agent A:</strong> Added it.');
  // No reply yet: the time and the message still show.
  const unanswered = renderToStaticMarkup(createElement(MapPreview, { mark: { id: 'm2', text: 'Hi', reply: '', sentAt }, agentName: 'Agent A', top: 0, now }));
  expect(unanswered).toContain('class="sent"');
  expect(unanswered).not.toContain('answered');
});

test("the outline's time is when the owner sent the message, not when the answer came", () => {
  const message = (id: string, role: Message['role'], text: string, createdAt: string) => ({ id, role, text, createdAt, attachments: [] }) as unknown as Message;
  const marks = marksOf([
    message('1', 'user', 'Make **a** clock', '2026-11-17T03:01:00.000Z'),
    message('2', 'agent', 'Added it.', '2026-11-17T03:04:00.000Z'),
    message('3', 'user', 'Thanks', '2026-11-17T03:05:00.000Z'),
  ]);
  expect(marks).toEqual([
    { id: '1', text: 'Make a clock', reply: 'Added it.', sentAt: '2026-11-17T03:01:00.000Z' },
    { id: '3', text: 'Thanks', reply: '', sentAt: '2026-11-17T03:05:00.000Z' },
  ]);
});
