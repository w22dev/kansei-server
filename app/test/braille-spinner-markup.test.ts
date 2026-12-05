import { expect, mock, test } from 'bun:test';
import { createContext, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Message, PublicAgent } from '../src/web/api.ts';

// The Markdown renderer needs a DOM (DOMPurify) as it loads; these lines draw no Markdown.
mock.module('../src/web/Markdown.tsx', () => ({ Markdown: () => null, MessageIdContext: createContext<string | null>(null) }));
const { ActivityList, SessionMark } = await import('../src/web/Chat.tsx');

const agent = { id: 'a1', name: 'Claude' } as PublicAgent;
const message = (role: string, status: string, extra: Partial<Message> = {}) =>
  ({ id: 'm1', seq: 1, agentId: 'a1', role, fromAgentId: null, text: '', attachments: [], quote: null, activity: [], parts: [], status, error: null, commit: null, createdAt: '2026-12-01T10:00:00.000Z', ...extra }) as unknown as Message;
/** The spinner as drawn: hidden from screen readers, a hidden full cell under the first frame. */
const spinner = '<span class="braille-spinner" aria-hidden="true"><span class="braille-cell">⣿</span><span>⠋</span></span>';

test('the handoff notes being written have the Braille spinner, not the ring', () => {
  const html = renderToStaticMarkup(createElement(SessionMark, { message: message('session', 'streaming'), agent }));
  expect(html).toContain(`<span class="session-writing">${spinner} Claude is writing handoff notes…</span>`);
  expect(html).not.toContain('class="spin');
  // Written: no spinner.
  expect(renderToStaticMarkup(createElement(SessionMark, { message: message('session', 'done', { text: 'Notes' }), agent }))).not.toContain('braille-spinner');
});

test('the live activity step has the Braille spinner; a finished turn has none', () => {
  const activity = [{ label: 'Ran', detail: 'bun test' }];
  const live = renderToStaticMarkup(createElement(ActivityList, { message: message('agent', 'streaming', { activity } as Partial<Message>) }));
  expect(live).toStartWith(`<div class="activity live">${spinner}<span class="activity-body">Ran`);
  const done = renderToStaticMarkup(createElement(ActivityList, { message: message('agent', 'done', { activity } as Partial<Message>) }));
  expect(done).not.toContain('braille-spinner');
});
