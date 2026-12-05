import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { RunInput } from '../src/server/adapters/types.ts';
import type { AgentState, Message, PromptPart, PublicAgent } from '../src/server/types.ts';
import { withHeard } from '../src/web/store.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/** What the agent list is told of an agent that waits for the owner: the events a connected client hears, not only what it reads. */

let app: TestApp;
beforeEach(async () => { app = await createTestApp(); });
afterEach(() => app.close());

const create = async (name: string, kind = 'command') =>
  ((await (await app.api('POST', '/api/agents', { name, kind, config: kind === 'command' ? { command: 'cat' } : {} })).json()) as { agent: PublicAgent }).agent;
const say = (id: string) => app.api('POST', `/api/agents/${id}/messages`, { text: 'go' });
/** Every state the list was told of, in order. A connected client shows the last. */
const told = (id: string) => app.events.filter((event) => event.type === 'agent.upsert' && (event.data as PublicAgent).id === id).map((event) => event.data as PublicAgent);
const shown = (id: string): AgentState | undefined => told(id).at(-1)?.state;
const read = async (id: string) => ((await (await app.api('GET', '/api/state')).json()) as { agents: PublicAgent[] }).agents.find((agent) => agent.id === id)!;
const messagesOf = (id: string): Message[] => app.core.store.messages(id, 100);
const prompts = (id: string, count = 1) => until(async () => {
  const live = app.core.runs.liveMessage(id);
  const found = [...messagesOf(id).filter((message) => message.id !== live?.id), ...(live ? [live] : [])]
    .flatMap((message) => message.parts.map((part) => ({ messageId: message.id, part })))
    .filter((each): each is { messageId: string; part: PromptPart & { at: number } } => each.part.type === 'prompt' && each.part.state === 'open');
  return found.length === count ? found : null;
});
const settle = ({ messageId, part }: { messageId: string; part: PromptPart }, body: unknown) => app.api('POST', `/api/messages/${messageId}/prompts/${part.id}`, body);
const allow = { answers: { decision: { options: ['allow'] } } };
const deny = { answers: { decision: { options: ['deny'] } } };
const approval = { kind: 'approval' as const, source: 'runtime' as const, title: 'Run it', questions: [{ id: 'decision', question: 'Allow?', options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] }] };
const run = (turn: (input: RunInput) => Promise<void>) => { app.core.runs.adapters.command = turn; };
const idle = (id: string) => until(() => !app.core.runs.isBusy(id));

describe('while a request is open', () => {
  test('the list is told the agent waits, as soon as it is open, and works again after the answer', async () => {
    let go = () => {};
    const more = new Promise<void>((resolve) => { go = resolve; });
    const agent = await create('Agent A');
    run(async (input) => { await input.ask(approval); await more; });
    await say(agent.id);
    const [open] = await prompts(agent.id);
    expect(told(agent.id).map(({ state }) => state).slice(-2)).toEqual(['working', 'asking']);
    // The turn is still under way: whatever guards a busy agent still holds.
    expect(told(agent.id).at(-1)!.busy).toBe(true);
    expect(app.core.runs.isBusy(agent.id)).toBe(true);
    expect((await app.api('POST', `/api/agents/${agent.id}/clear`, {})).status).toBe(409);
    // A message meanwhile queues as behind any turn, and does not hide what is open.
    await say(agent.id);
    expect(messagesOf(agent.id).filter((message) => message.status === 'queued')).toHaveLength(1);
    expect(shown(agent.id)).toBe('asking');
    await settle(open!, allow);
    expect(shown(agent.id)).toBe('working');
    run(async () => {});
    go();
    await idle(agent.id);
    expect(shown(agent.id)).toBe('idle');
  });

  for (const [how, body] of [['allowed', allow], ['denied', deny], ['dismissed', { dismiss: true }]] as const) {
    test(`${how}, the last of several puts it back, and not before`, async () => {
      const agent = await create('Agent A');
      const other = await create('AGY');
      let held = () => {};
      const ends = new Promise<void>((resolve) => { held = resolve; });
      run(async (input) => { await Promise.all([input.ask(approval), input.ask(approval)]); await ends; });
      await say(agent.id);
      await say(other.id);
      const [first, second] = await prompts(agent.id, 2);
      await prompts(other.id, 2);
      expect([shown(agent.id), shown(other.id)]).toEqual(['asking', 'asking']);
      await settle(first!, body);
      expect([shown(agent.id), (await read(agent.id)).state]).toEqual(['asking', 'asking']);
      await settle(second!, body);
      // The other agent's are its own.
      expect([shown(agent.id), shown(other.id)]).toEqual(['working', 'asking']);
      expect((await read(agent.id)).state).toBe('working');
      held();
      await app.api('POST', `/api/agents/${other.id}/stop`);
      await Promise.all([idle(agent.id), idle(other.id)]);
      expect([shown(agent.id), shown(other.id)]).toEqual(['idle', 'idle']);
    });
  }

  test('a timeout, a runtime that withdraws, and Stop put it back too', async () => {
    const agent = await create('Agent A');
    const withdraw = new AbortController();
    const states: (AgentState | undefined)[] = [];
    run(async (input) => {
      await input.ask(approval, { timeoutMs: 60 });
      states.push(shown(agent.id));
      const asked = input.ask(approval, { signal: withdraw.signal });
      states.push(shown(agent.id));
      withdraw.abort();
      await asked;
      states.push(shown(agent.id));
      await input.ask(approval);
    });
    await say(agent.id);
    await until(() => states.length === 3);
    await prompts(agent.id);
    expect(states).toEqual(['working', 'asking', 'working']);
    expect(shown(agent.id)).toBe('asking');
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await idle(agent.id);
    expect(shown(agent.id)).toBe('idle');
    expect(messagesOf(agent.id).at(-1)!.parts.map((part) => part.type === 'prompt' && part.state)).toEqual(['expired', 'expired', 'expired']);
    expect(messagesOf(agent.id).at(-1)!.status).toBe('stopped');
  });

  test('a turn that fails while it waits shows the failure', async () => {
    const agent = await create('Agent A');
    run(async (input) => { void input.ask(approval); throw new Error('Gone.'); });
    await say(agent.id);
    await idle(agent.id);
    expect(shown(agent.id)).toBe('error');
    expect(told(agent.id).some(({ state }) => state === 'asking')).toBe(true);
  });

  test('a request already withdrawn, or made by a turn the owner stopped, is neither shown nor told', async () => {
    const agent = await create('Agent A');
    const gone = new AbortController();
    gone.abort();
    const outcomes: unknown[] = [];
    run(async (input) => {
      outcomes.push(await input.ask(approval, { signal: gone.signal }));
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
      // As a tool call over MCP would, which knows nothing of the turn's signal.
      outcomes.push(await app.core.runs.ask(agent.id, approval));
    });
    await say(agent.id);
    await until(() => outcomes.length === 1);
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await idle(agent.id);
    expect(outcomes).toEqual([null, null]);
    expect(told(agent.id).some(({ state }) => state === 'asking')).toBe(false);
    expect(app.events.some((event) => event.type === 'notify' && (event.data as { kind: string }).kind === 'question')).toBe(false);
    expect(messagesOf(agent.id).flatMap((message) => message.parts)).toEqual([]);
  });

  test("Kansei's own tools and Claude Code's permission requests count alike", async () => {
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    for (const [name, args] of [
      ['permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } }], ['request_approval', { action: 'Delete it' }],
      ['ask_user', { questions: [{ question: 'Which?' }] }], ['request_secret', { name: 'MY_KEY', description: 'For it' }],
    ] as const) {
      const call = app.mcp(agent.token, 'tools/call', { name, arguments: args });
      const [open] = await prompts(agent.id);
      expect(shown(agent.id)).toBe('asking');
      await settle(open!, { dismiss: true });
      await call;
      expect(shown(agent.id)).toBe('idle');
    }
  });
});

describe('what is kept', () => {
  test("an external app's request counts until it is answered: over a restart, and however much was said since", async () => {
    const agent = await create('Muse', 'mcp');
    const { token } = app.core.store.agent(agent.id)!;
    await app.mcp(token, 'tools/call', { name: 'request_approval', arguments: { action: 'Publish' } });
    expect(shown(agent.id)).toBe('asking');
    for (let count = 0; count < 40; count += 1) await app.mcp(token, 'tools/call', { name: 'post_reply', arguments: { text: `Update ${count}` } });
    expect([shown(agent.id), (await read(agent.id)).state]).toEqual(['asking', 'asking']);

    const { home } = app.core.config;
    app.core.stop();
    app = await createTestApp({}, { home });
    expect((await read(agent.id)).state).toBe('asking');
    // Known already: a restart tells nobody again.
    expect(app.events.filter((event) => event.type === 'notify')).toEqual([]);
    const [open] = await prompts(agent.id);
    await settle(open!, deny);
    expect(shown(agent.id)).toBe('waiting');
    expect((await read(agent.id)).state).toBe('waiting');
  });

  test('a restart closes what a turn asked: history, not a request', async () => {
    const agent = await create('Agent A');
    run(async (input) => { await input.ask(approval); });
    await say(agent.id);
    const [open] = await prompts(agent.id);
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await idle(agent.id);
    // As it would be found after Kansei was cut off in the middle of the turn.
    app.core.store.updateMessage(open!.messageId, { parts: [open!.part], status: 'streaming' });
    const { home } = app.core.config;
    app.core.stop();
    app = await createTestApp({}, { home });
    expect((await read(agent.id)).state).not.toBe('asking');
    expect(messagesOf(agent.id).at(-1)!.parts[0]).toMatchObject({ state: 'expired' });
    expect((await settle(open!, allow)).status).toBe(409);
  });

  test('clearing a chat or removing an agent leaves nothing waiting', async () => {
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const call = () => app.mcp(agent.token, 'tools/call', { name: 'permission_prompt', arguments: { tool_name: 'Bash', input: { command: 'ls' } } });
    const first = call();
    await prompts(agent.id);
    expect((await app.api('POST', `/api/agents/${agent.id}/clear`, {})).status).toBe(200);
    expect(JSON.parse((await first).result.content[0].text).behavior).toBe('deny');
    expect([shown(agent.id), (await read(agent.id)).state]).toEqual(['idle', 'idle']);

    const second = call();
    await prompts(agent.id);
    expect((await app.api('DELETE', `/api/agents/${agent.id}`)).status).toBe(200);
    expect(JSON.parse((await second).result.content[0].text).behavior).toBe('deny');
    expect(app.core.runs.isAsking(agent.id)).toBe(false);
  });
});

describe('a client that connects', () => {
  const agent = (id: string, state: AgentState) => ({ id, state }) as PublicAgent;

  test('keeps what it heard while it read the state, which may be older', () => {
    const state = [agent('a', 'working'), agent('b', 'asking'), agent('c', 'idle')];
    expect(withHeard(state, new Map())).toEqual(state);
    expect(withHeard(state, new Map<string, PublicAgent | null>([['a', agent('a', 'asking')], ['c', null], ['d', agent('d', 'idle')]])))
      .toEqual([agent('a', 'asking'), agent('b', 'asking'), agent('d', 'idle')]);
  });

  test('reads every agent that waits, at once', async () => {
    const agents = [await create('Agent A'), await create('AGY'), await create('Iris')];
    run(async (input) => { if (input.agent.name !== 'Iris') await input.ask(approval); else await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve())); });
    for (const { id } of agents) await say(id);
    await Promise.all(agents.slice(0, 2).map(({ id }) => prompts(id)));
    await until(() => app.core.runs.liveMessage(agents[2]!.id));
    expect(await Promise.all(agents.map(async ({ id }) => (await read(id)).state))).toEqual(['asking', 'asking', 'working']);
    for (const { id } of agents) await app.api('POST', `/api/agents/${id}/stop`);
    await Promise.all(agents.map(({ id }) => idle(id)));
    expect(agents.map(({ id }) => shown(id))).toEqual(['idle', 'idle', 'idle']);
  });
});
