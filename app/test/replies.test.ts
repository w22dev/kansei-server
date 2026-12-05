import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { RunInput } from '../src/server/adapters/types.ts';
import { transcriptLine } from '../src/server/tools.ts';
import type { Message, PublicAgent } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const create = async (body: unknown) => ((await (await app.api('POST', '/api/agents', body)).json()) as { agent: PublicAgent }).agent;
const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
const settled = (id: string, count: number) => until(async () => {
  const messages = await messagesOf(id);
  const last = messages.at(-1);
  return messages.length >= count && last?.role === 'agent' && last.status !== 'streaming' && !app.core.runs.isBusy(id) ? messages : null;
});

describe('replying to an earlier message', () => {
  let lead: PublicAgent;
  let echo: PublicAgent;
  const runs: RunInput[] = [];

  test('a reply quotes the agent\'s earlier reply, and the agent is told which one', async () => {
    lead = await create({ name: 'Lead', kind: 'command', config: { command: 'cat > /dev/null; echo ok' } });
    echo = await create({ name: 'Echo', kind: 'command', config: { command: 'cat > /dev/null; printf "Step one.\\nStep two."' } });
    const real = app.core.runs.adapters.command!;
    app.core.runs.adapters.command = (input) => { runs.push(input); return real(input); };

    await app.api('POST', `/api/agents/${echo.id}/messages`, { text: 'Plan it' });
    const [, first] = await settled(echo.id, 2);
    expect(first!.text).toBe('Step one.\nStep two.');

    const sent = await app.api('POST', `/api/agents/${echo.id}/messages`, { text: 'Why this order?', quote: { id: first!.id } });
    expect(sent.status).toBe(201);
    const messages = await settled(echo.id, 4);
    expect(messages[2]!.quote).toEqual({ id: first!.id, role: 'agent', fromAgentId: null, text: 'Step one.\nStep two.', excerpt: false });
    expect(runs.at(-1)!.prompt).toContain('[Replying to your earlier reply:]\n> Step one.\n> Step two.\n\nWhy this order?');
  });

  test('a selected passage is quoted on its own, and the owner can quote their own message', async () => {
    const before = await messagesOf(echo.id);
    const own = before.find((message) => message.role === 'user')!;
    const reply = before.findLast((message) => message.role === 'agent')!;

    await app.api('POST', `/api/agents/${echo.id}/messages`, { text: 'Expand', quote: { id: reply.id, text: ' Step two. ' } });
    let messages = await settled(echo.id, 6);
    expect(messages[4]!.quote).toMatchObject({ text: 'Step two.', excerpt: true });
    expect(runs.at(-1)!.prompt).toContain('[Replying to this part of your earlier reply:]\n> Step two.\n\nExpand');

    await app.api('POST', `/api/agents/${echo.id}/messages`, { text: 'As I said', quote: { id: own.id } });
    messages = await settled(echo.id, 8);
    expect(messages[6]!.quote).toMatchObject({ role: 'user', text: 'Plan it', excerpt: false });
    expect(runs.at(-1)!.prompt).toContain('[Replying to the owner\'s earlier message:]\n> Plan it');
  });

  test('the lead sees the quote when it reads the chat', async () => {
    const message = (await messagesOf(echo.id))[2]!;
    const line = transcriptLine(app.core, app.core.store.agent(echo.id)!, message, app.core.store.agent(lead.id)!);
    expect(line).toContain('Owner: [Replying to Echo\'s earlier reply:]\n> Step one.');
  });

  test('only a message of the same chat, with text, can be quoted', async () => {
    await app.api('POST', `/api/agents/${lead.id}/messages`, { text: 'hi' });
    const leadMessage = (await settled(lead.id, 2))[0]!;
    const post = (body: unknown) => app.api('POST', `/api/agents/${echo.id}/messages`, body);
    expect((await post({ text: 'x', quote: { id: leadMessage.id } })).status).toBe(400);
    expect((await post({ text: 'x', quote: { id: 'nope' } })).status).toBe(400);
    expect((await post({ text: 'x', quote: 'nope' })).status).toBe(400);
    expect((await messagesOf(echo.id)).length).toBe(8);
  });
});
