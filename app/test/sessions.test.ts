import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { RunInput } from '../src/server/adapters/types.ts';
import { resumedPrompt, transcript } from '../src/server/adapters/util.ts';
import { searchChat } from '../src/server/search.ts';
import { codexContext, forgetTranscript } from '../src/server/sessions.ts';
import type { Attachment, Message, MessagePage, PublicAgent, StorageInfo } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const FAKE_ACP = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
const create = async (body: unknown) => ((await (await app.api('POST', '/api/agents', body)).json()) as { agent: PublicAgent }).agent;
const page = async (id: string, query = '') => (await (await app.api('GET', `/api/agents/${id}/messages${query}`)).json()) as MessagePage;
const messagesOf = async (id: string) => (await page(id)).messages;
const publicAgent = async (id: string) => ((await (await app.api('GET', '/api/state')).json()) as { agents: PublicAgent[] }).agents.find((agent) => agent.id === id)!;
const idle = (id: string) => until(async () => {
  const last = (await messagesOf(id)).at(-1);
  return last && last.status !== 'streaming' && !app.core.runs.isBusy(id) ? last : null;
}, 15_000);
const say = async (id: string, text: string) => { await app.api('POST', `/api/agents/${id}/messages`, { text }); return idle(id); };
const newSession = (id: string, body: unknown = {}) => app.api('POST', `/api/agents/${id}/session`, body);

/** What each scripted turn was handed, newest last. */
const turns: RunInput[] = [];
/** What the scripted agent does next; by default it answers "ok". */
let script: (input: RunInput) => Promise<void> = async (input) => input.onText('ok');

describe('starting a new session', () => {
  let scribe: PublicAgent;

  test('a blank session keeps the chat, marks where it begins, and remembers nothing from before', async () => {
    scribe = await create({ name: 'Scribe', kind: 'command', config: { command: 'cat' } });
    app.core.runs.adapters.command = async (input) => { turns.push(input); await script(input); };
    script = async (input) => { input.onSession('11111111-2222-3333-4444-555555555555'); input.onUsage({ used: 50_000, window: 200_000 }); input.onText('The colour is teal.'); };
    await say(scribe.id, 'Remember the colour teal.');
    expect(app.core.store.agent(scribe.id)!.sessionId).toBe('11111111-2222-3333-4444-555555555555');
    expect((await publicAgent(scribe.id)).context).toMatchObject({ used: 50_000, window: 200_000 });

    const response = await newSession(scribe.id, { notes: false });
    expect(response.status).toBe(201);
    const mark = ((await response.json()) as { message: Message }).message;
    expect(mark).toMatchObject({ role: 'session', status: 'done', text: '' });
    // The chat is all still there, and what Kansei knew of the old session is gone.
    expect((await messagesOf(scribe.id)).map((message) => message.role)).toEqual(['user', 'agent', 'session']);
    expect(app.core.store.agent(scribe.id)).toMatchObject({ sessionId: null, context: null, systemHash: null });
    expect((await publicAgent(scribe.id)).context).toBeNull();

    script = async (input) => input.onText('ok');
    await say(scribe.id, 'What colour?');
    expect(turns.at(-1)).toMatchObject({ history: [], notes: '' });
    await say(scribe.id, 'And again?');
    expect(turns.at(-1)!.history.map((turn) => turn.content)).toEqual([expect.stringContaining('What colour?'), 'ok']);
  });

  test('with handoff notes the old session writes them into the mark, and the new one starts from them', async () => {
    let asked = 'unasked';
    script = async (input) => {
      expect(input.prompt).toContain('Write those handoff notes');
      // The old session is told what it had been talking about, and may not ask or show anything while it writes.
      expect(input.history.map((turn) => turn.content).join(' ')).toContain('And again?');
      asked = String(await input.ask({ kind: 'question', source: 'agent', title: 'May I?', questions: [] }));
      input.show({ type: 'code', id: 'c1', code: 'x' });
      input.onText('- The owner likes **teal**.');
    };
    const mark = ((await (await newSession(scribe.id)).json()) as { message: Message }).message;
    expect(mark).toMatchObject({ role: 'session', status: 'streaming' });
    expect((await publicAgent(scribe.id)).state).toBe('working');
    const done = await idle(scribe.id);
    expect(done).toMatchObject({ id: mark.id, role: 'session', status: 'done', text: '- The owner likes **teal**.', parts: [] });
    expect(asked).toBe('null');
    expect(app.core.store.agent(scribe.id)!.sessionId).toBeNull();

    script = async (input) => input.onText('Teal.');
    await say(scribe.id, 'What colour do I like?');
    expect(turns.at(-1)).toMatchObject({ history: [], notes: '- The owner likes **teal**.' });
    expect(transcript(turns.at(-1)!.history, 'Scribe', turns.at(-1)!.notes)).toContain('Your handoff notes from the previous session');
    // The mark is not something anyone said: it is never retried, quoted as a turn, or counted as a failed reply.
    expect((await publicAgent(scribe.id)).state).toBe('idle');
  });

  test('when the notes cannot be written the session is still replaced, and the new one is given the last messages instead', async () => {
    script = async () => { throw new Error('The context is full.'); };
    await newSession(scribe.id);
    const failed = await idle(scribe.id);
    expect(failed).toMatchObject({ role: 'session', status: 'error', text: '', error: 'The context is full.' });
    expect((await publicAgent(scribe.id)).state).toBe('idle');
    script = async (input) => input.onText('ok');
    await say(scribe.id, 'Still there?');
    expect(turns.at(-1)!.notes).toBe('');
    expect(turns.at(-1)!.history.map((turn) => turn.content).join(' ')).toContain('What colour do I like?');
  });

  test('it is refused when there is nothing to replace, while the agent works, and for an external app', async () => {
    const fresh = await newSession(scribe.id, { notes: false });
    expect(fresh.status).toBe(201);
    const again = await newSession(scribe.id, { notes: false });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("Scribe's session is already new.");

    let release = () => {};
    script = (input) => new Promise((resolve) => { release = () => { input.onText('done'); resolve(); }; });
    await app.api('POST', `/api/agents/${scribe.id}/messages`, { text: 'Work for a while.' });
    await until(() => app.core.runs.isBusy(scribe.id));
    expect((await newSession(scribe.id)).status).toBe(409);
    await until(() => turns.at(-1)!.prompt.includes('Work for a while.'));
    release();
    await idle(scribe.id);

    const external = await create({ name: 'Dots', kind: 'mcp', config: {} });
    await app.api('POST', `/api/agents/${external.id}/messages`, { text: 'hello' });
    const refused = await newSession(external.id);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/keeps its own memory/);
  });

  test('the lead reads a session mark as what it is', async () => {
    const lead = app.core.store.agent(app.core.store.leadAgentId()!)!;
    expect(lead.name).toBe('Scribe');
    const other = await create({ name: 'Painter', kind: 'command', config: { command: 'cat' } });
    script = async (input) => input.onText('Blue it is.');
    await say(other.id, 'Paint it blue.');
    script = async (input) => input.onText('The wall is blue.');
    await newSession(other.id);
    await idle(other.id);
    const { toolsFor } = await import('../src/server/tools.ts');
    const read = await toolsFor(app.core, lead, { fileTools: false }).call('read_agent_chat', { agent: 'Painter' });
    expect(read.text).toContain('The owner started a new session for Painter. It began with these handoff notes from the session before:\nThe wall is blue.');
  });
});

describe('a session a runtime keeps', () => {
  test('an ACP agent reports how full its context is, is sent changed instructions once, and starts over from its notes', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'kansei-acp-')), 'requests.jsonl');
    const agent = await create({ name: 'Agent A', kind: 'acp', config: { command: `FAKE_ACP_LOG=${log} bun ${FAKE_ACP}` } });
    const first = await say(agent.id, 'Hello. SHOW-MEMORY');
    expect(first.text).toContain('session=s1 notes=false instructions=false');
    expect((await publicAgent(agent.id)).context).toMatchObject({ used: 1000, window: 200_000 });

    // Nothing changed, so the resumed session is not sent its instructions again.
    expect((await say(agent.id, 'Again. SHOW-MEMORY')).text).toContain('session=s1 notes=false instructions=false');
    // Another agent connects: the list of agents in the standing instructions is now different.
    await create({ name: 'Newcomer', kind: 'mcp', config: {} });
    expect((await say(agent.id, 'Who is here? SHOW-MEMORY')).text).toContain('session=s1 notes=false instructions=true');
    expect((await say(agent.id, 'And now? SHOW-MEMORY')).text).toContain('session=s1 notes=false instructions=false');

    const started = async () => (await Bun.file(log).text()).trim().split('\n').filter((line) => (JSON.parse(line) as { method: string }).method === 'session/new').length;
    const before = await started();
    await newSession(agent.id);
    const mark = await idle(agent.id);
    expect(mark).toMatchObject({ role: 'session', status: 'done' });
    expect(mark.text).toContain('model=default');
    // The notes were written by the old session, not a new one.
    expect(await started()).toBe(before);
    expect((await publicAgent(agent.id)).context).toBeNull();
    const next = await say(agent.id, 'What do you remember? SHOW-MEMORY');
    expect(next.text).toContain('notes=true instructions=false');
    expect(await started()).toBe(before + 1);
  }, 30_000);

  test('changed instructions go in front of the message only when they changed', () => {
    expect(resumedPrompt({ system: 'RULES', prompt: 'hi', systemChanged: false })).toBe('hi');
    const changed = resumedPrompt({ system: 'RULES', prompt: 'hi', systemChanged: true });
    expect(changed).toMatch(/standing instructions have changed[\s\S]*RULES[\s\S]*hi$/);
  });

  test('the transcript a runtime kept is deleted with its session, and only that one', () => {
    const home = mkdtempSync(join(tmpdir(), 'kansei-homes-'));
    const homes = { claude: join(home, 'claude'), codex: join(home, 'codex') };
    const [mine, other] = ['aaaaaaaa-1111-2222-3333-444444444444', 'bbbbbbbb-1111-2222-3333-444444444444'];
    const project = join(homes.claude, 'projects', '-Users-me-workspace');
    mkdirSync(join(project, mine), { recursive: true });
    for (const id of [mine, other]) writeFileSync(join(project, `${id}.jsonl`), '{}\n');
    const day = join(homes.codex, 'sessions', '2026', '11', '20');
    mkdirSync(day, { recursive: true });
    const usage = (last: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 90_000 }, last_token_usage: { total_tokens: last }, model_context_window: 400_000 } } });
    for (const id of [mine, other]) writeFileSync(join(day, `rollout-2026-11-20T07-31-15-${id}.jsonl`), `${usage(20_000)}\n${JSON.stringify({ type: 'response_item' })}\n${usage(26_000)}\n{"type":"event_msg","payload":{"type":"token_count","info":null}}\n`);

    // How full a Codex session is comes from its last request, not the running total.
    expect(codexContext(mine, homes)).toEqual({ used: 26_000, window: 400_000 });
    expect(codexContext('cccccccc-1111-2222-3333-444444444444', homes)).toBeNull();

    expect(forgetTranscript('claude-code', mine, homes)).toBe(2);
    expect(existsSync(join(project, `${mine}.jsonl`))).toBe(false);
    expect(existsSync(join(project, `${other}.jsonl`))).toBe(true);
    expect(forgetTranscript('codex', mine, homes)).toBe(1);
    expect(existsSync(join(day, `rollout-2026-11-20T07-31-15-${other}.jsonl`))).toBe(true);
    // Never a path built from something that is not a session id.
    expect(forgetTranscript('claude-code', '../../etc', homes)).toBe(0);
    expect(forgetTranscript('acp', mine, homes)).toBe(0);
    expect(forgetTranscript('codex', null, homes)).toBe(0);
  });
});

describe('a long chat', () => {
  let agent: PublicAgent;

  test('loads its newest page first, pages back, and can load everything from an old message on', async () => {
    agent = await create({ name: 'Long', kind: 'mcp', config: {} });
    for (let index = 1; index <= 230; index += 1) app.core.store.addMessage({ agentId: agent.id, role: index % 2 ? 'user' : 'agent', text: `message ${index}` });
    const newest = await page(agent.id);
    expect(newest.messages.length).toBe(100);
    expect(newest.more).toBe(true);
    expect(newest.messages.at(-1)!.text).toBe('message 230');
    const earlier = await page(agent.id, `?before=${newest.messages[0]!.seq}`);
    expect([earlier.messages[0]!.text, earlier.messages.at(-1)!.text, earlier.more]).toEqual(['message 31', 'message 130', true]);
    const first = await page(agent.id, `?before=${earlier.messages[0]!.seq}`);
    expect([first.messages.length, first.messages[0]!.text, first.more]).toEqual([30, 'message 1', false]);
    const since = await page(agent.id, `?since=${first.messages[9]!.seq}`);
    expect([since.messages.length, since.messages[0]!.text, since.more]).toEqual([221, 'message 10', true]);
  });

  test('search finds a phrase anywhere in the chat: in text, Markdown, cards, code and file names', async () => {
    const find = async (q: string) => ((await (await app.api('GET', `/api/agents/${agent.id}/search?q=${encodeURIComponent(q)}`)).json()) as { matches: { id: string; seq: number }[] }).matches;
    expect((await find('message 77')).length).toBe(1);
    // Oldest first, as the chat reads.
    const tens = await find('MESSAGE 1');
    expect(tens.length).toBe(111);
    expect(tens[0]!.seq).toBeLessThan(tens.at(-1)!.seq);
    expect(await find('   ')).toEqual([]);

    const rows = [
      { id: 'a', seq: 3, text: 'The **quick** [brown fox](https://example.com) jumps.', parts: [], files: [] },
      { id: 'b', seq: 2, text: '', parts: [{ type: 'card' as const, id: 'p', at: 0, title: 'Café menu', body: 'Crème brûlée', fields: [{ label: 'Price', value: '12 EUR' }] }], files: ['Invoice-2026.pdf'] },
      { id: 'c', seq: 1, text: '', parts: [{ type: 'code' as const, id: 'q', at: 0, code: 'const user_id = 7;', title: 'ids.ts' }], files: [] },
    ];
    expect(searchChat(rows, 'quick brown fox').map((match) => match.id)).toEqual(['a']);
    expect(searchChat(rows, 'creme brulee').map((match) => match.id)).toEqual(['b']);
    expect(searchChat(rows, 'invoice-2026').map((match) => match.id)).toEqual(['b']);
    expect(searchChat(rows, 'user_id').map((match) => match.id)).toEqual(['c']);
    // A word of a part's structure is not a word of the chat.
    expect(searchChat(rows, 'card')).toEqual([]);
  });
});

describe('storage', () => {
  test('old chat files can be removed to save space; the messages stay and say so', async () => {
    const agent = await create({ name: 'Filer', kind: 'command', config: { command: 'cat' } });
    script = async (input) => input.onText('Got it.');
    const uploaded = ((await (await app.upload(agent.id, 'notes.txt', 'some notes', 'text/plain')).json()) as { attachment: Attachment }).attachment;
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Keep this.', attachments: [uploaded.id] });
    await idle(agent.id);
    const path = app.core.attachments.path(app.core.store.attachment(uploaded.id)!);
    expect(existsSync(path)).toBe(true);

    const storage = (await (await app.api('GET', '/api/storage?days=30')).json()) as StorageInfo;
    expect(storage.database).toBeGreaterThan(0);
    expect(storage.chats.find((chat) => chat.agentId === agent.id)).toMatchObject({ messages: 2, files: 1, bytes: 10 });
    // Nothing is a month old yet.
    expect(storage.removable).toEqual({ count: 0, bytes: 0 });
    expect((await app.api('GET', '/api/storage?days=7')).status).toBe(400);
    const none = (await (await app.api('POST', '/api/storage/prune', { days: 30 })).json()) as { removed: { count: number } };
    expect(none.removed.count).toBe(0);

    // Forty days on, the file is old.
    const later = Date.now() + 40 * 24 * 60 * 60 * 1000;
    expect(app.core.attachments.prune(30, later)).toMatchObject({ count: 1, bytes: 10 });
    expect(existsSync(path)).toBe(false);
    const sent = (await messagesOf(agent.id))[0]!;
    expect(sent.attachments).toEqual([{ ...uploaded, removed: true }]);
    expect((await app.api('GET', `/api/attachments/${uploaded.id}`)).status).toBe(410);
    expect(((await (await app.api('GET', '/api/storage')).json()) as StorageInfo).files).toEqual({ count: 0, bytes: 0 });
    // The agent is told the file is gone, not sent to a path that is not there.
    await say(agent.id, 'Read it again.');
    expect(turns.at(-1)!.history[0]!.content).toContain('notes.txt (text/plain, 10 bytes): no longer stored');
  });
});
