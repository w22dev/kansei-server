import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AcpConnection } from '../src/server/adapters/acp-client.ts';
import { acpAdapter, acpTestHooks, startedTurnTiming } from '../src/server/adapters/acp.ts';
import { FOLLOW_UP_FAILED, type Message, type PromptPart } from '../src/server/types.ts';
import { messageEvents, replayWeb, shown } from './client-replay.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';
import { ScriptedAgent } from './scripted-agent.ts';

/**
 * THE RULE of the reply router (`Link` in src/server/adapters/acp.ts): everything an ACP agent says or asks lands in
 * exactly one reply, is never merged into a finished one and never dropped, and the agent is never left busy with
 * nothing to Stop.
 */
const REPLY_FAILED = "Couldn't finish the agent's reply.";
const timing = { ...startedTurnTiming };
let app: TestApp;
const agents: ScriptedAgent[] = [];

beforeAll(async () => {
  Object.assign(startedTurnTiming, { settleMs: 150, quietMs: 700, toolMs: 700 });
  app = await createTestApp();
});
afterAll(() => {
  app.close();
  for (const agent of agents) agent.close();
  Object.assign(startedTurnTiming, timing);
});

async function scripted(name: string): Promise<{ id: string; agent: ScriptedAgent }> {
  const agent = new ScriptedAgent(`router-${name}`);
  agents.push(agent);
  const { agent: { id } } = await (await app.api('POST', '/api/agents', { name, kind: 'acp', config: { command: agent.command } })).json() as { agent: { id: string } };
  return { id, agent };
}
const send = async (id: string, text: string) => (await (await app.api('POST', `/api/agents/${id}/messages`, { text })).json()).message as Message;
const chat = (id: string) => app.core.store.messages(id, 100);
const replies = (id: string) => chat(id).filter((message) => message.role === 'agent');
const openPrompt = (id: string) => {
  const live = app.core.runs.liveMessage(id);
  const part = live?.parts.find((each): each is PromptPart & { at: number } => each.type === 'prompt' && each.state === 'open');
  return live && part ? { messageId: live.id, part } : null;
};
const answer = (id: string, allow = true) => {
  const open = openPrompt(id);
  const question = open?.part.questions[0];
  if (open && question) app.core.runs.answer(open.messageId, open.part.id, allow ? { [question.id]: { options: [question.options[0]!.id] } } : null);
  return Boolean(open);
};
const prompted = (agent: ScriptedAgent) => until(() => agent.prompt);
const free = (id: string) => until(() => !app.core.runs.isBusy(id));
/** A first turn of Kansei's, so the session is open. */
async function begin(name: string) {
  const { id, agent } = await scripted(name);
  await send(id, 'Hello');
  await prompted(agent);
  await agent.write([agent.say('Hi.'), agent.end()]);
  await free(id);
  return { id, agent };
}
/** Nothing is left over, the web UI shows the chat as saved, and the agent answers the next message. */
async function works(id: string, agent: ScriptedAgent) {
  await free(id);
  expect(app.core.runs.turnsAhead(id)).toBe(0);
  expect(app.core.runs.stop(id)).toBe(false);
  expect(app.core.runs.isAsking(id)).toBe(false);
  expect(chat(id).filter((message) => /queued|unread|streaming/.test(message.status))).toEqual([]);
  expect(replayWeb({ name: '', agentId: id, events: messageEvents(app.events, id), saved: [] }).thread).toEqual(chat(id).map(shown));
  await send(id, 'Still there?');
  await prompted(agent);
  await agent.write([agent.say('Yes.'), agent.end()]);
  await free(id);
  expect(chat(id).at(-1)).toMatchObject({ role: 'agent', status: 'done', text: 'Yes.' });
}

describe('after a reply of the agent\'s own is cancelled', () => {
  test('what is provably the rest of it (its message, its tool call) stays in it, and anything else is a new reply', async () => {
    const { id, agent } = await begin('Cancel');
    await agent.write([agent.say('Working', 'm1'), agent.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Build', kind: 'execute', status: 'in_progress' })]);
    await until(() => app.core.runs.liveMessage(id)?.activity.length);
    expect(app.core.runs.stop(id)).toBe(true);
    await until(() => agent.cancels);
    const late = agent.ask('Run the build?', 't1'), fresh = agent.ask('Deploy?', 't2');
    await agent.write([agent.say(' on it.', 'm1'), agent.say('A job finished.', 'm2'), late, agent.say(' Bye.', 'm1'), agent.say(' It worked.', 'm2'), fresh]);
    // The stopped turn's question is answered as cancelled; the new one is asked in the new reply.
    await until(() => agent.requests.get(late.id)!.answers.length);
    expect(agent.requests.get(late.id)!.answers).toEqual([{ outcome: { outcome: 'cancelled' } }]);
    const open = await until(() => openPrompt(id));
    expect(open.part.title).toBe('Cancel: Deploy?');
    answer(id);
    await free(id);
    expect(agent.requests.get(fresh.id)!.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow_once' } }]);
    const [, stopped, next] = replies(id);
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped!.text.replace(/\s+/g, ' ')).toBe('Working on it. Bye.');
    expect(next).toMatchObject({ status: 'done', text: 'A job finished. It worked.' });
    expect(replies(id)).toHaveLength(3);
    await works(id, agent);
  }, 20_000);

  test('words ACP cannot tell apart (no messageId) show as a new reply, and the owner\'s next message waits for them', async () => {
    const { id, agent } = await begin('Nameless');
    await agent.write([agent.say('Working')]);
    await until(() => app.core.runs.liveMessage(id));
    app.core.runs.stop(id);
    await until(() => agent.cancels);
    const queued = await send(id, 'Next');
    await agent.write([agent.say('The backup failed.')]);
    await prompted(agent);
    await agent.write([agent.say('Answer.'), agent.end()]);
    await free(id);
    expect(replies(id).map(({ status, text }) => [status, text])).toEqual([['done', 'Hi.'], ['stopped', 'Working'], ['done', 'The backup failed.'], ['done', 'Answer.']]);
    expect(chat(id).findIndex((message) => message.id === queued.id)).toBe(chat(id).findIndex((message) => message.text === 'Answer.') - 1);
    await works(id, agent);
  }, 20_000);

  test('a turn that ignores the cancel goes on showing', async () => {
    const { id, agent } = await begin('Ignores');
    await agent.write([agent.say('One', 'm1')]);
    await until(() => app.core.runs.liveMessage(id));
    app.core.runs.stop(id);
    // Longer than Kansei waits for it at most.
    const started = Date.now();
    let said = 'One';
    for (let n = 2; Date.now() - started < startedTurnTiming.quietMs + 500; n += 1) {
      await agent.write([agent.say(` ${n}`, 'm1')]);
      said += ` ${n}`;
      await Bun.sleep(60);
    }
    await free(id);
    const [, stopped, more] = replies(id);
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(more).toMatchObject({ status: 'done' });
    expect(`${stopped!.text} ${more!.text}`).toBe(said);
    await works(id, agent);
  }, 20_000);

  test('stopped before it opened, it keeps what it had said and takes no more but its own', async () => {
    const { id, agent } = await begin('Waits');
    const { workspace } = app.core;
    const commit = workspace.commit.bind(workspace);
    const gate = Promise.withResolvers<void>();
    let held = false;
    workspace.commit = async (author, subject) => { if (author === 'Waits' && !held) { held = true; await gate.promise; } return commit(author, subject); };
    try {
      await send(id, 'Again');
      await prompted(agent);
      await agent.write([agent.say('Answer.'), agent.end(), agent.say('First', 'm1')]);
      await until(() => held && app.core.runs.turnsAhead(id) === 2);
      app.core.runs.stop(id);
      await until(() => agent.cancels);
      await agent.write([agent.say(' kept.', 'm1'), agent.say('Second.', 'm2')]);
      await Bun.sleep(startedTurnTiming.settleMs * 2);
    } finally {
      workspace.commit = commit;
      gate.resolve();
    }
    await free(id);
    expect(replies(id).map(({ status, text }) => [status, text]).slice(1)).toEqual([['done', 'Answer.'], ['stopped', 'First kept.'], ['done', 'Second.']]);
    await works(id, agent);
  }, 20_000);

  test('one that could not be opened is let go of whole; what comes after it is not', async () => {
    const { id, agent } = await begin('Lost');
    const { store } = app.core;
    const add = store.addMessage.bind(store);
    let failed = false;
    store.addMessage = (input) => { if (!failed && input.agentId === id && input.role === 'agent') { failed = true; throw new Error('No row.'); } return add(input); };
    try {
      await agent.write([agent.say('Lost', 'm1')]);
      await until(() => agent.cancels);
      await agent.write([agent.say(' too.', 'm1'), agent.say('Kept.', 'm2')]);
      await until(() => replies(id).length === 3);
    } finally {
      store.addMessage = add;
    }
    await free(id);
    expect(replies(id).slice(1).map(({ status, text, error }) => [status, text, error])).toEqual([['error', '', FOLLOW_UP_FAILED], ['done', 'Kept.', null]]);
    await works(id, agent);
  }, 20_000);
});

test('what an agent said just before its program ended still shows', async () => {
  const { id, agent } = await begin('Exits');
  const { workspace } = app.core;
  const commit = workspace.commit.bind(workspace);
  const gate = Promise.withResolvers<void>();
  workspace.commit = async (author, subject) => { if (author === 'Exits') await gate.promise; return commit(author, subject); };
  try {
    await send(id, 'Again');
    await prompted(agent);
    await agent.write([agent.say('Answer.'), agent.end(), agent.say('Last words.')]);
    await until(() => app.core.runs.turnsAhead(id) === 2);
    agent.exit();
    await Bun.sleep(200);
  } finally {
    workspace.commit = commit;
    gate.resolve();
  }
  await free(id);
  expect(replies(id).at(-1)).toMatchObject({ status: 'done', text: 'Last words.' });
}, 20_000);

test('a reply left behind by a connection that closed, and one from the next connection, both show', async () => {
  const { id, agent } = await begin('Twice');
  const { workspace } = app.core;
  const commit = workspace.commit.bind(workspace);
  const gate = Promise.withResolvers<void>();
  workspace.commit = async (author, subject) => { if (author === 'Twice') await gate.promise; return commit(author, subject); };
  try {
    await send(id, 'Again');
    await prompted(agent);
    await agent.write([agent.say('Answer.'), agent.end(), agent.say('Before.')]);
    await until(() => app.core.runs.turnsAhead(id) === 2);
    agent.exit();
    await until(() => !agent.connected);
    await Bun.sleep(100);
    agent.load = (loaded) => [loaded, agent.say('After.')];
    await attach(id);
    await until(() => app.core.runs.turnsAhead(id) === 3);
  } finally {
    workspace.commit = commit;
    gate.resolve();
  }
  await free(id);
  expect(replies(id).slice(1).map((message) => message.text)).toEqual(['Answer.', 'Before.', 'After.']);
  await works(id, agent);
}, 20_000);

test('a program that ends while the owner\'s message waits for its reply: Kansei reconnects, and keeps the session', async () => {
  const { id, agent } = await begin('Dies');
  const session = app.core.store.agent(id)!.sessionId;
  const gate = Promise.withResolvers<void>();
  acpTestHooks.beforePrompt = () => { acpTestHooks.beforePrompt = undefined; return gate.promise; };
  try {
    await send(id, 'Again');
    await agent.write([agent.say('On my own.')]);
    await until(() => app.core.runs.turnsAhead(id) === 2);
    gate.resolve();
    await until(() => app.core.runs.liveMessage(id)?.text === 'On my own.');
    let loads = 0;
    agent.load = (loaded) => { loads += 1; return [loaded]; };
    agent.exit();
    expect((await prompted(agent)).text).toContain('Again');
    expect(loads).toBe(1);
    await agent.write([agent.say('Answer.'), agent.end()]);
  } finally {
    acpTestHooks.beforePrompt = undefined;
    gate.resolve();
  }
  await free(id);
  expect(app.core.store.agent(id)!.sessionId).toBe(session);
  expect(replies(id).slice(1).map((message) => message.text)).toEqual(['On my own.', 'Answer.']);
  await works(id, agent);
}, 20_000);

test('the same when its saved session could not be loaded: Kansei reconnects to the new one, with its instructions', async () => {
  const { id, agent } = await begin('Dies new');
  const before = agent.sessions.length;
  const gate = Promise.withResolvers<void>();
  agent.exit();
  await until(() => !agent.connected);
  await Bun.sleep(100);
  agent.load = ({ id: load }) => [{ jsonrpc: '2.0', id: load, error: { code: -32000, message: 'no such session' } }];
  acpTestHooks.beforePrompt = () => { acpTestHooks.beforePrompt = undefined; return gate.promise; };
  const loads: string[] = [];
  const request = AcpConnection.prototype.request;
  try {
    await send(id, 'Again');
    const created = await until(() => agent.sessions[before]);
    await agent.write([agent.say('On my own.')]);
    const shows = () => app.core.runs.liveMessage(id)?.text === 'On my own.';
    await until(() => shows() || app.core.runs.turnsAhead(id) === 2);
    gate.resolve();
    await until(shows);
    agent.load = (loaded) => [loaded];
    AcpConnection.prototype.request = function (this: AcpConnection, method: string, params: any, ...rest: any[]) {
      if (method === 'session/load') loads.push(params.sessionId);
      return (request as any).call(this, method, params, ...rest);
    } as typeof request;
    agent.exit();
    const { text } = await prompted(agent);
    expect(loads).toEqual([created]);
    expect(app.core.store.agent(id)!.sessionId).toBe(created);
    // It has been told nothing yet: what a new session is told, which has the chat so far.
    expect(text).toContain('Hello');
    expect(text.trimEnd()).toEndWith('Again');
    await agent.write([agent.say('Answer.'), agent.end()]);
  } finally {
    AcpConnection.prototype.request = request;
    acpTestHooks.beforePrompt = undefined;
    gate.resolve();
  }
  await free(id);
  expect(replies(id).slice(1).map((message) => message.text)).toEqual(['On my own.', 'Answer.']);
  await works(id, agent);
}, 20_000);

test('a new session is open from its answer on: words and a question in the same read show', async () => {
  const { id, agent } = await begin('Eager');
  app.core.dropSession(app.core.store.agent(id)!);
  await until(() => !agent.connected);
  let asked: { id: number };
  agent.create = (created) => [created, agent.say('Straight away.'), asked = agent.ask('Really?', 't1')];
  await send(id, 'Next');
  await until(() => openPrompt(id));
  answer(id);
  await until(() => agent.requests.get(asked.id)!.answers.length);
  agent.create = (created) => [created];
  await prompted(agent);
  await agent.write([agent.say('Answer.'), agent.end()]);
  await free(id);
  expect(replies(id).slice(1).map((message) => message.text)).toEqual(['Straight away.', 'Answer.']);
  await works(id, agent);
}, 20_000);

test('two replies left behind by a connection that closed both come before one from the next connection', async () => {
  const { id, agent } = await begin('Order');
  const { workspace } = app.core;
  const commit = workspace.commit.bind(workspace);
  const gate = Promise.withResolvers<void>();
  workspace.commit = async (author, subject) => { if (author === 'Order') await gate.promise; return commit(author, subject); };
  try {
    await send(id, 'Again');
    await prompted(agent);
    await agent.write([agent.say('Answer.'), agent.end(), agent.say('One.', 'm1')]);
    await until(() => app.core.runs.turnsAhead(id) === 2);
    app.core.runs.stop(id);
    await until(() => agent.cancels);
    await agent.write([agent.say('Two.', 'm2')]);
    await Bun.sleep(60);
    agent.exit();
    await until(() => !agent.connected);
    await until(() => app.core.runs.turnsAhead(id) === 3);
    agent.load = (loaded) => [loaded, agent.say('Three.')];
    await attach(id);
    await until(() => app.core.runs.turnsAhead(id) === 4);
  } finally {
    workspace.commit = commit;
    gate.resolve();
  }
  await free(id);
  expect(replies(id).slice(1).map((message) => message.text)).toEqual(['Answer.', 'One.', 'Two.', 'Three.']);
  await works(id, agent);
}, 20_000);

test('a question asked while its session loads waits for the load, and is asked', async () => {
  const { id, agent } = await begin('Loads');
  agent.exit();
  await until(() => !agent.connected);
  let ask: { id: number };
  agent.load = (loaded) => { const request = agent.ask('Deploy?', 't1'); ask = request; return [agent.say('HISTORY'), request, loaded]; };
  await attach(id);
  await until(() => openPrompt(id));
  answer(id);
  await free(id);
  expect(agent.requests.get(ask!.id)!.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow_once' } }]);
  expect(chat(id).map((message) => message.text).join()).not.toContain('HISTORY');
  await works(id, agent);
}, 20_000);

function attach(id: string): Promise<void> {
  const { core } = app;
  const agent = core.store.agent(id)!;
  return acpAdapter.attach!({
    agent, cwd: core.workspace.root, mcpUrl: core.mcpUrl(agent),
    onSession: (sessionId) => { core.store.updateAgent(id, { sessionId }); },
    agentStarted: (sessionId, turn) => core.runs.agentStarted(id, sessionId, turn),
  });
}

describe('a request shows only in the chat of the session it names', () => {
  /** Every card in every chat, saved or being written. */
  const cards = () => app.core.store.agents().flatMap((agent) => [
    ...chat(agent.id).flatMap((message) => message.parts), ...app.core.runs.liveMessage(agent.id)?.parts ?? [],
  ]).flatMap((part) => (part.type === 'prompt' ? [`${part.title} ${part.state}`] : []));
  const CANCELLED = [{ outcome: { outcome: 'cancelled' } }];
  const answers = (agent: ScriptedAgent, request: { id: number }) => agent.requests.get(request.id)!.answers;
  /** It is answered as cancelled, at once, and shows in no chat. */
  async function rejected(agent: ScriptedAgent, ...requests: { id: number }[]) {
    for (const request of requests) await until(() => answers(agent, request).length, 1000);
    for (const request of requests) expect(answers(agent, request)).toEqual(CANCELLED);
    expect(cards().filter((card) => card.includes('STALE'))).toEqual([]);
  }
  /** A session that is loaded again, with what the test writes before the load is answered. */
  async function reload(name: string, load: (agent: ScriptedAgent, loaded: any) => any[]) {
    const { id, agent } = await begin(name);
    agent.exit();
    await until(() => !agent.connected);
    await Bun.sleep(60);
    agent.load = (loaded) => load(agent, loaded);
    return { id, agent };
  }

  test('one that names another session, or none, is rejected: between turns, in a turn, and in the agent\'s own reply', async () => {
    const other = await begin('Other');
    const { id, agent } = await begin('Strict');
    // Another session, another agent's current one, and none at all.
    const stale = () => [agent.ask('STALE a', 't1', 'gone'), agent.ask('STALE b', 't2', other.agent.sessionId), agent.ask('STALE c', 't3', null)];
    const idle = stale();
    await agent.write(idle);
    await rejected(agent, ...idle);
    expect(app.core.runs.isBusy(id)).toBe(false);
    expect(app.core.runs.isBusy(other.id)).toBe(false);

    await send(id, 'Work');
    await prompted(agent);
    const inTurn = stale(), real = agent.ask('Really?', 't4');
    await agent.write([...inTurn, real]);
    await rejected(agent, ...inTurn);
    // Its own is asked, and only that.
    expect((await until(() => openPrompt(id))).part.title).toBe('Strict: Really?');
    answer(id);
    await agent.write([agent.say('Done.'), agent.end()]);
    await free(id);
    expect(replies(id).at(-1)!.parts).toHaveLength(1);

    await agent.write([agent.say('On my own.', 'm1')]);
    await until(() => app.core.runs.liveMessage(id));
    const inOwn = stale();
    await agent.write(inOwn);
    await rejected(agent, ...inOwn);
    await works(id, agent);
    await works(other.id, other.agent);
  }, 20_000);

  test('a load that waits for the answer to its question: the question is asked, answered, and the load goes on', async () => {
    const { id, agent } = await reload('Gated', (self, loaded) => {
      const request = self.ask('Deploy?', 't1');
      self.onAnswer = (answered) => { if (answered === request.id) void self.write([self.say('HISTORY two.'), loaded, self.say('Deployed.')]); };
      return [self.say('HISTORY one.'), request];
    });
    const attached = attach(id);
    const open = await until(() => openPrompt(id));
    expect(open.part.title).toBe('Gated: Deploy?');
    // It stays open as long as the owner takes, with the load waiting, and holds the owner's next message.
    const queued = await send(id, 'Next');
    await Bun.sleep(startedTurnTiming.quietMs + 300);
    expect(openPrompt(id)?.part.id).toBe(open.part.id);
    expect(app.core.store.message(queued.id)!.status).toBe('queued');
    answer(id);
    await attached;
    await prompted(agent);
    await agent.write([agent.say('Answer.'), agent.end()]);
    await free(id);
    // What it sent before the load was answered is history; what came after is at work, in the reply that asked.
    expect(chat(id).map((message) => message.text)).toEqual(['Hello', 'Hi.', 'Deployed.', 'Next', 'Answer.']);
    expect(replies(id)[1]!.parts).toMatchObject([{ type: 'prompt', state: 'answered' }]);
    await works(id, agent);
  }, 20_000);

  test('the same when the owner\'s message is what makes Kansei load it', async () => {
    const { id, agent } = await reload('Gated turn', (self, loaded) => {
      const request = self.ask('Deploy?', 't1');
      self.onAnswer = (answered) => { if (answered === request.id) void self.write([loaded]); };
      return [self.say('HISTORY'), request];
    });
    const session = app.core.store.agent(id)!.sessionId;
    await send(id, 'Next');
    await until(() => openPrompt(id));
    answer(id);
    expect((await prompted(agent)).text).toContain('Next');
    await agent.write([agent.say('Answer.'), agent.end()]);
    await free(id);
    expect(app.core.store.agent(id)!.sessionId).toBe(session);
    expect(replies(id).map((message) => message.text)).toEqual(['Hi.', '', 'Answer.']);
    await works(id, agent);
  }, 20_000);

  test('Stop while a load waits for its answer: the question is closed and the owner\'s message goes on', async () => {
    const { id, agent } = await reload('Gated stop', (self, loaded) => {
      const request = self.ask('Deploy?', 't1');
      self.onAnswer = (answered) => { if (answered === request.id) void self.write([loaded]); };
      return [request];
    });
    await send(id, 'Next');
    await until(() => openPrompt(id));
    expect(app.core.runs.stop(id)).toBe(true);
    await prompted(agent);
    expect(app.core.runs.isAsking(id)).toBe(false);
    await agent.write([agent.say('Answer.'), agent.end()]);
    await works(id, agent);
  }, 20_000);

  test('before the session is asked for, and while it loads for another or none: rejected, without waiting for the load', async () => {
    const early: { id: number }[] = [];
    let done: () => void = () => {};
    const { id, agent } = await reload('Handshake', (self, loaded) => {
      early.push(self.ask('STALE load', 't2', 'gone'), self.ask('STALE none', 't3', null), self.cursor('STALE cursor', 't4'));
      done = () => { void self.write([loaded]); };
      return early.slice(-3);
    });
    agent.onRequest = (method) => {
      if (method !== 'initialize') return;
      const request = agent.ask('STALE early', 't1');
      early.push(request);
      void agent.write([request]);
    };
    const attached = attach(id);
    await until(() => early.length === 4);
    await until(() => early.every((request) => answers(agent, request).length), 1000);
    // All of them, with the load not answered yet.
    const [first, second, third, cursor] = early;
    await rejected(agent, first!, second!, third!);
    expect(answers(agent, cursor!)).toEqual([{ outcome: { outcome: 'skipped', reason: 'The owner did not answer.' } }]);
    expect(app.core.runs.isBusy(id)).toBe(false);
    agent.onRequest = () => {};
    done();
    await attached;
    await works(id, agent);
  }, 20_000);

  test('a load that fails withdraws what it asked, and the old session can ask nothing more on that connection', async () => {
    const late: { id: number }[] = [];
    let asked: { id: number };
    let refuse: () => void = () => {};
    const { id, agent } = await reload('Refused', (self, loaded) => {
      asked = self.ask('Deploy?', 't1');
      const old = self.sessionId;
      refuse = () => {
        // In one piece with the refusal, so nothing else has run: the old session, by name, then by none.
        late.push(self.ask('STALE after', 't1', old), self.ask('STALE none', 't2', null), self.cursor('STALE cursor', 't3'));
        void self.write([{ jsonrpc: '2.0', id: loaded.id, error: { code: -32000, message: 'no such session' } }, ...late]);
      };
      return [asked];
    });
    await send(id, 'Next');
    const open = await until(() => openPrompt(id));
    refuse();
    await until(() => answers(agent, asked!).length);
    expect(answers(agent, asked!)).toEqual(CANCELLED);
    await rejected(agent, late[0]!, late[1]!);
    await until(() => answers(agent, late[2]!).length);
    expect(() => app.core.runs.answer(open.messageId, open.part.id, { decision: { options: ['allow_once'] } })).toThrow();
    // Kansei starts a new session on the same connection, as it did before. The old one is not it.
    await prompted(agent);
    const old = agent.sessions[0]!;
    const stale = agent.ask('STALE old', 't1', old), cursor = agent.cursor('STALE cursor 2', 't9'), real = agent.ask('Really?', 't1');
    await agent.write([stale, cursor, real]);
    await rejected(agent, stale);
    await until(() => answers(agent, cursor).length);
    expect(answers(agent, cursor)[0]!.outcome.outcome).toBe('skipped');
    expect((await until(() => openPrompt(id))).part.title).toBe('Refused: Really?');
    answer(id);
    await agent.write([agent.say('Answer.'), agent.end()]);
    await free(id);
    expect(cards().filter((card) => card.startsWith('Refused: '))).toEqual(['Refused: Deploy? expired', 'Refused: Really? answered']);
    await works(id, agent);
  }, 20_000);

  test('a load that fails with no turn waiting closes the card, and leaves the agent free', async () => {
    let refuse: () => void = () => {};
    const { id, agent } = await reload('Refused alone', (self, loaded) => {
      refuse = () => { void self.write([{ jsonrpc: '2.0', id: loaded.id, error: { code: -32000, message: 'no such session' } }]); };
      return [self.ask('Deploy?', 't1')];
    });
    const attached = attach(id);
    await until(() => openPrompt(id));
    refuse();
    await attached;
    await free(id);
    expect(app.core.runs.isAsking(id)).toBe(false);
    expect(cards().filter((card) => card.startsWith('Refused alone'))).toEqual(['Refused alone: Deploy? expired']);
    agent.load = (loaded) => [loaded];
    await works(id, agent);
  }, 20_000);

  test('a program that ends while its load waits for an answer closes the card, and the next connection asks again', async () => {
    const { id, agent } = await reload('Drops', (self) => [self.ask('Deploy?', 't1')]);
    void attach(id);
    const first = await until(() => openPrompt(id));
    agent.exit();
    await free(id);
    expect(() => app.core.runs.answer(first.messageId, first.part.id, { decision: { options: ['allow_once'] } })).toThrow();
    agent.load = (loaded) => [agent.ask('Deploy?', 't1'), loaded];
    await attach(id);
    await until(() => openPrompt(id));
    answer(id);
    await free(id);
    expect(cards().filter((card) => card.startsWith('Drops'))).toEqual(['Drops: Deploy? expired', 'Drops: Deploy? answered']);
    await works(id, agent);
  }, 20_000);

  test('a session that ends (a new session, a cleared chat) closes its card, and its late requests show nowhere', async () => {
    for (const loading of [true, false]) {
      const { id, agent } = loading ? await reload('Retired loading', (self) => [self.ask('Deploy?', 't1')]) : await begin('Retired');
      const old = agent.sessionId;
      if (loading) void attach(id); else await agent.write([agent.ask('Deploy?', 't1')]);
      const open = await until(() => openPrompt(id));
      app.core.dropSession(app.core.store.agent(id)!);
      await free(id);
      expect(app.core.runs.isAsking(id)).toBe(false);
      expect(() => app.core.runs.answer(open.messageId, open.part.id, { decision: { options: ['allow_once'] } })).toThrow();
      // On the next connection, which is to a new session.
      await send(id, 'Fresh');
      await prompted(agent);
      expect(agent.sessionId).not.toBe(old);
      const stale = agent.ask('STALE retired', 't1', old);
      await agent.write([stale]);
      await rejected(agent, stale);
      await agent.write([agent.say('Answer.'), agent.end()]);
      await works(id, agent);
    }
  }, 30_000);

  test('a question that waits for its reply to open goes with its session, and is never asked', async () => {
    const { id, agent } = await begin('Never');
    const { workspace } = app.core;
    const commit = workspace.commit.bind(workspace);
    const gate = Promise.withResolvers<void>();
    workspace.commit = async (author, subject) => { if (author === 'Never') await gate.promise; return commit(author, subject); };
    try {
      await send(id, 'Again');
      await prompted(agent);
      await agent.write([agent.say('Answer.'), agent.end(), agent.ask('STALE waits', 't1')]);
      await until(() => app.core.runs.turnsAhead(id) === 2);
      app.core.dropSession(app.core.store.agent(id)!);
    } finally {
      workspace.commit = commit;
      gate.resolve();
    }
    await free(id);
    expect(cards().filter((card) => card.includes('STALE'))).toEqual([]);
    await works(id, agent);
  }, 20_000);

  test('Cursor\'s own questions, which name no session, are asked in Kansei\'s turn, and otherwise only with a tool call of the session', async () => {
    const { id, agent } = await begin('Cursor');
    const idle = agent.cursor('STALE idle', 't1');
    await agent.write([idle]);
    await until(() => answers(agent, idle).length, 1000);
    expect(answers(agent, idle)).toEqual([{ outcome: { outcome: 'skipped', reason: 'The owner did not answer.' } }]);
    await send(id, 'Work');
    await prompted(agent);
    const request = agent.cursor('Which?', 't2');
    await agent.write([request]);
    const open = await until(() => openPrompt(id));
    app.core.runs.answer(open.messageId, open.part.id, { q: { options: ['a'] } });
    await until(() => answers(agent, request).length);
    expect(answers(agent, request)[0]!.outcome).toEqual({ outcome: 'answered', answers: [{ questionId: 'q', selectedOptionIds: ['a'] }] });
    await agent.write([agent.update({ sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Ask', kind: 'other', status: 'completed' }), agent.end()]);
    await free(id);
    const known = agent.cursor('And now?', 't3');
    await agent.write([known]);
    const again = await until(() => openPrompt(id));
    app.core.runs.answer(again.messageId, again.part.id, { q: { options: ['a'] } });
    await free(id);
    expect(answers(agent, known)[0]!.outcome.outcome).toBe('answered');
    expect(cards().filter((card) => card.includes('STALE'))).toEqual([]);
    await works(id, agent);
  }, 20_000);

  test('Kansei stops while a load waits for an answer: nothing is left', async () => {
    const { id, agent } = await begin('Teardown');
    const second = await createTestApp();
    const gated = new ScriptedAgent('router-Teardown2');
    agents.push(gated);
    try {
      const { agent: made } = await (await second.api('POST', '/api/agents', { name: 'T', kind: 'acp', config: { command: gated.command } })).json() as { agent: { id: string } };
      await second.api('POST', `/api/agents/${made.id}/messages`, { text: 'Hello' });
      await prompted(gated);
      await gated.write([gated.say('Hi.'), gated.end()]);
      await until(() => !second.core.runs.isBusy(made.id));
      gated.exit();
      await until(() => !gated.connected);
      gated.load = () => [gated.ask('Deploy?', 't1')];
      second.core.runs.attachAll();
      await until(() => second.core.runs.isAsking(made.id));
    } finally {
      second.close();
    }
    await until(() => !gated.connected);
    await works(id, agent);
  }, 20_000);
});

describe('a reply of Kansei\'s that fails', () => {
  type Undo = () => void;
  /** Each makes Kansei fail once at a point of the turn. `said`: the agent had answered by then. */
  const faults: [string, boolean, (id: string) => Undo][] = [
    ['its row cannot be added', false, (id) => {
      const { store } = app.core, add = store.addMessage.bind(store);
      let failed = false;
      store.addMessage = (input) => { if (!failed && input.agentId === id && input.role === 'agent') { failed = true; throw new Error('No row.'); } return add(input); };
      return () => { store.addMessage = add; };
    }],
    ['the queue cannot be put below it', false, (id) => {
      const { store } = app.core, requeue = store.requeue.bind(store);
      let failed = false;
      store.requeue = (agentId) => { if (!failed && agentId === id) { failed = true; throw new Error('No requeue.'); } return requeue(agentId); };
      return () => { store.requeue = requeue; };
    }],
    ['the message it answers cannot be marked', false, (id) => {
      const { store } = app.core, update = store.updateMessage.bind(store);
      let failed = false;
      store.updateMessage = (messageId, patch) => {
        const message = store.message(messageId);
        if (!failed && message?.agentId === id && message.role === 'user' && patch.status === 'done') { failed = true; throw new Error('No mark.'); }
        return update(messageId, patch);
      };
      return () => { store.updateMessage = update; };
    }],
    ['the agent is already working on it', false, (id) => {
      const { workspace } = app.core, begin = workspace.beginRun.bind(workspace);
      let failed = false;
      workspace.beginRun = (options) => { if (!failed && app.core.runs.liveMessage(id)) { failed = true; throw new Error('No run.'); } return begin(options); };
      return () => { workspace.beginRun = begin; };
    }],
    ['it cannot be saved', true, (id) => {
      const { store } = app.core, update = store.updateMessage.bind(store);
      let failed = false;
      store.updateMessage = (messageId, patch) => {
        const message = store.message(messageId);
        if (!failed && message?.agentId === id && message.role === 'agent' && patch.status === 'done') { failed = true; throw new Error('No save.'); }
        return update(messageId, patch);
      };
      return () => { store.updateMessage = update; };
    }],
    ['the agent cannot be updated', true, (id) => {
      const { store } = app.core, update = store.updateAgent.bind(store);
      let failed = false;
      store.updateAgent = (agentId, patch) => { if (!failed && agentId === id && 'systemHash' in patch) { failed = true; throw new Error('No agent.'); } return update(agentId, patch); };
      return () => { store.updateAgent = update; };
    }],
  ];
  for (const [when, said, fault] of faults) {
    test(`${when}: the chat says so, the agent is free, and the queue goes on`, async () => {
      const { id, agent } = await begin(`Fails ${faults.findIndex((each) => each[0] === when)}`);
      // Two messages wait behind a turn under way: the first one's turn fails.
      await send(id, 'First');
      await prompted(agent);
      const failing = await send(id, 'Fails'), next = await send(id, 'Next');
      const tells = app.events.length;
      const turn = agent.prompts.length;
      await agent.write([agent.say('First answer.')]);
      const undo = fault(id);
      try {
        // A turn that fails at its end is the one under way; one that fails at its start, the next.
        await agent.write([agent.end()]);
        await until(() => replies(id).some((message) => message.error === REPLY_FAILED));
      } finally {
        undo();
      }
      for (const text of said ? ['Fails answer.', 'Next answer.'] : ['Next answer.']) {
        await prompted(agent);
        await agent.write([agent.say(text), agent.end()]);
        await until(() => replies(id).some((message) => message.status === 'done' && message.text === text));
      }
      await free(id);
      expect(replies(id).slice(1).map(({ status, text, error }) => [status, text, error])).toEqual(said
        ? [['error', 'First answer.', REPLY_FAILED], ['done', 'Fails answer.', null], ['done', 'Next answer.', null]]
        : [['done', 'First answer.', null], ['error', '', REPLY_FAILED], ['done', 'Next answer.', null]]);
      expect(agent.prompts.length - turn).toBe(said ? 2 : 1);
      for (const message of [failing, next]) expect(app.core.store.message(message.id)!.status).toBe('done');
      // In order: each message, then what became of it.
      expect(chat(id).slice(2).map((message) => message.role)).toEqual(['user', 'agent', 'user', 'agent', 'user', 'agent']);
      expect(app.core.workspace.lastChange().running).toBe(false);
      // The owner is told of it, as of any reply that failed.
      const line = replies(id).find((message) => message.error === REPLY_FAILED)!;
      expect(app.events.slice(tells).some((event) => event.type === 'notify' && (event.data as { messageId?: string }).messageId === line.id)).toBe(true);
      await works(id, agent);
    }, 20_000);
  }

  test('it can be retried, like any reply that failed', async () => {
    const { id, agent } = await begin('Retries');
    const undo = faults[0]![2](id);
    let line: Message;
    try {
      await send(id, 'Again');
      line = await until(() => replies(id).find((message) => message.error === REPLY_FAILED));
    } finally {
      undo();
    }
    await free(id);
    expect((await app.api('POST', `/api/messages/${line.id}/retry`, {})).status).toBe(200);
    expect((await prompted(agent)).text).toContain('Again');
    await agent.write([agent.say('Answer.'), agent.end()]);
    await free(id);
    expect(replies(id).at(-1)).toMatchObject({ id: line.id, status: 'done', text: 'Answer.', error: null });
    await works(id, agent);
  }, 20_000);

  test('while nothing can be saved, the agent is free and open chats see the line', async () => {
    const { id, agent } = await begin('Full');
    const { store } = app.core;
    const add = store.addMessage.bind(store), update = store.updateMessage.bind(store);
    await send(id, 'First');
    await prompted(agent);
    const queued = await send(id, 'Second');
    store.addMessage = (input) => { if (input.agentId === id) throw new Error('Disk full.'); return add(input); };
    store.updateMessage = (messageId, patch) => { if (store.message(messageId)?.agentId === id) throw new Error('Disk full.'); return update(messageId, patch); };
    const lines = () => app.events.filter((event) => event.type === 'message.upsert' && (event.data as Message).agentId === id && (event.data as Message).error === REPLY_FAILED);
    try {
      await agent.write([agent.say('Answer.'), agent.end()]);
      await until(() => lines().length === 2);
      await free(id);
      expect(app.core.runs.turnsAhead(id)).toBe(0);
      expect((lines()[0]!.data as Message).text).toBe('Answer.');
      // The message that waited does not go on looking as if it still did.
      expect(app.events.some((event) => event.type === 'message.upsert' && (event.data as Message).id === queued.id && (event.data as Message).status === 'done')).toBe(true);
    } finally {
      Object.assign(store, { addMessage: add, updateMessage: update });
    }
    await send(id, 'Still there?');
    await prompted(agent);
    await agent.write([agent.say('Yes.'), agent.end()]);
    await free(id);
    // Saved now that it can be: the reply that failed, and that the message behind it was picked up.
    expect(replies(id)[1]).toMatchObject({ status: 'error', text: 'Answer.', error: REPLY_FAILED });
    expect(app.core.store.message(queued.id)!.status).toBe('done');
    expect(chat(id).at(-1)).toMatchObject({ role: 'agent', status: 'done', text: 'Yes.' });
  }, 20_000);

  test('handoff notes: the mark says so, the old session is over, and the next message starts the new one', async () => {
    const { id, agent } = await begin('Notes');
    const undo = faults[3]![2](id);
    let mark: Message;
    try {
      mark = app.core.runs.newSession(id, true);
      await until(() => app.core.store.message(mark.id)!.status === 'error');
    } finally {
      undo();
    }
    await free(id);
    expect(app.core.store.message(mark.id)).toMatchObject({ role: 'session', status: 'error', error: REPLY_FAILED, text: '' });
    expect(app.core.store.agent(id)!.sessionId).toBeNull();
    await works(id, agent);
  }, 20_000);
});

/** Random orders of everything that can happen on a connection, checked against a reference model of THE RULE. */
describe('a form that names no session', () => {
  const answers = (agent: ScriptedAgent, request: { id: number }) => agent.requests.get(request.id)!.answers;
  const DECLINED = [{ action: 'decline' }];
  const everywhere = () => JSON.stringify(app.core.store.agents().flatMap((agent) => [chat(agent.id), app.core.runs.liveMessage(agent.id)?.parts ?? []]));
  /** It is declined at once, and shows in no chat. */
  async function declined(agent: ScriptedAgent, ...requests: { id: number }[]) {
    for (const request of requests) await until(() => answers(agent, request).length, 1000);
    for (const request of requests) expect(answers(agent, request)).toEqual(DECLINED);
    expect(everywhere()).not.toContain('STALE');
  }
  /** It is asked in this chat, and its answer reaches the agent, once. */
  async function taken(id: string, agent: ScriptedAgent, title: string, scope: Record<string, unknown> = {}) {
    const request = agent.form(title, scope);
    await agent.write([request]);
    expect((await until(() => openPrompt(id), 2000)).part.title).toBe(title);
    expect(answers(agent, request)).toEqual([]);
    answer(id);
    await until(() => answers(agent, request).length);
    expect(answers(agent, request)).toEqual([{ action: 'accept', content: { answer: 'red' } }]);
  }
  async function reconnect(agent: ScriptedAgent) {
    agent.exit();
    await until(() => !agent.connected);
    await Bun.sleep(60);
  }
  const finish = async (id: string, agent: ScriptedAgent) => { await agent.write([agent.say('Answer.'), agent.end()]); await free(id); };

  test('is asked in the turn of Kansei\'s whose prompt the agent is answering, like one that names it; with none, it is declined', async () => {
    const { id, agent } = await begin('Plain form');
    const idle = agent.form('STALE idle', {});
    await agent.write([idle]);
    await declined(agent, idle);
    expect(app.core.runs.isBusy(id)).toBe(false);

    await send(id, 'Ask me');
    await prompted(agent);
    await taken(id, agent, 'No session');
    await taken(id, agent, 'Null session', { sessionId: null });
    await taken(id, agent, 'Its session', { sessionId: agent.sessionId });
    await taken(id, agent, 'No session again');
    // After the answer to the prompt, even in the same read.
    const late = agent.form('STALE late', {});
    await agent.write([agent.say('Answer.'), agent.end(), late]);
    await free(id);
    await declined(agent, late);
    expect(replies(id).at(-1)!.parts.map((part) => (part.type === 'prompt' ? `${part.title} ${part.state}` : part.type))).toEqual(['No session answered', 'Null session answered', 'Its session answered', 'No session again answered']);

    // In a reply the agent started itself, only one that names the session.
    await agent.write([agent.say('On my own.', 'm1')]);
    await until(() => app.core.runs.liveMessage(id));
    const own = agent.form('STALE own', {});
    await agent.write([own]);
    await declined(agent, own);
    await taken(id, agent, 'Its session, own reply', { sessionId: agent.sessionId });
    await works(id, agent);
  }, 20_000);

  test('that is open when the turn is stopped, or its program ends, is closed and can no longer be answered', async () => {
    const { id, agent } = await begin('Plain form ends');
    for (const how of ['stop', 'exit'] as const) {
      await send(id, 'Ask me');
      await prompted(agent);
      const request = agent.form(`Open at ${how}`, {});
      await agent.write([agent.say('Working.'), request]);
      const open = await until(() => openPrompt(id));
      if (how === 'stop') {
        app.core.runs.stop(id);
        await until(() => answers(agent, request).length);
        expect(answers(agent, request)).toEqual(DECLINED);
        const late = agent.form('STALE after Stop', {});
        await agent.write([late]);
        await declined(agent, late);
        await agent.write([agent.end('cancelled')]);
      } else agent.exit();
      await free(id);
      const question = open.part.questions[0]!;
      expect(() => app.core.runs.answer(open.messageId, open.part.id, { [question.id]: { options: [question.options[0]!.id] } })).toThrow();
      await works(id, agent);
    }
  }, 20_000);

  test('is declined with another session in sight: one it names itself, or one anything else on the connection named', async () => {
    const other = await begin('Plain form other');
    const { id, agent } = await begin('Plain form wrong');
    await send(id, 'Ask me');
    await prompted(agent);
    await send(other.id, 'Ask me too');
    await prompted(other.agent);
    await taken(id, agent, 'Before');
    const wrong = ['gone', other.agent.sessionId, '', 7, false, {}].map((sessionId) => agent.form('STALE wrong', { sessionId }));
    // It belongs to a request of Kansei's, which Kansei cannot match with its prompt.
    const scoped = agent.form('STALE request', { requestId: 1 });
    await agent.write([scoped, ...wrong]);
    await declined(agent, scoped, ...wrong);
    // This program has more than one session now, so a form that names none could be any session's.
    const unclear = agent.form('STALE unclear', {});
    await agent.write([unclear]);
    await declined(agent, unclear);
    await taken(id, agent, 'Named', { sessionId: agent.sessionId });
    await finish(id, agent);
    // The other chat's agent is not touched by it.
    await taken(other.id, other.agent, 'In the other chat');
    await finish(other.id, other.agent);
    // Words of another session count too, and a new connection starts afresh.
    await reconnect(agent);
    await send(id, 'Again');
    await prompted(agent);
    await taken(id, agent, 'On a new connection');
    await agent.write([{ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE words' } } } }]);
    const after = agent.form('STALE after', {});
    await agent.write([after]);
    await declined(agent, after);
    await finish(id, agent);
    await works(id, agent);
    await works(other.id, other.agent);
  }, 20_000);

  test('is declined while Kansei connects: before a session, while it loads, and before the prompt goes; then asked', async () => {
    const { id, agent } = await begin('Plain form loads');
    await reconnect(agent);
    const early: { id: number }[] = [];
    const form = () => { const request = agent.form('STALE early', {}); early.push(request); return request; };
    agent.onRequest = (method) => { if (method === 'initialize') void agent.write([form()]); };
    agent.load = (loaded) => [form(), loaded, form()];
    await send(id, 'Ask me');
    await prompted(agent);
    await declined(agent, ...early);
    expect(early.length).toBe(3);
    await taken(id, agent, 'After the load');
    await finish(id, agent);

    // The same for a new session on a new connection.
    agent.load = (loaded) => [loaded];
    app.core.dropSession(app.core.store.agent(id)!);
    await until(() => !agent.connected);
    early.length = 0;
    agent.create = (created) => [form(), created, form()];
    await send(id, 'Ask me again');
    await prompted(agent);
    await declined(agent, ...early);
    expect(early.length).toBe(3);
    await taken(id, agent, 'In the new session');
    await finish(id, agent);
    agent.onRequest = () => {};
    agent.create = (created) => [created];
    await works(id, agent);
  }, 20_000);

  test('is declined once a load has failed on the connection, as it could be the old session\'s; the next connection asks it', async () => {
    const { id, agent } = await begin('Plain form refused');
    await reconnect(agent);
    agent.load = ({ id: load }) => [{ jsonrpc: '2.0', id: load, error: { code: -32000, message: 'no such session' } }];
    await send(id, 'Ask me');
    await prompted(agent);
    const unclear = agent.form('STALE unclear', {});
    await agent.write([unclear]);
    await declined(agent, unclear);
    await taken(id, agent, 'Named', { sessionId: agent.sessionId });
    await finish(id, agent);
    agent.load = (loaded) => [loaded];
    await reconnect(agent);
    await send(id, 'Again');
    await prompted(agent);
    await taken(id, agent, 'On the next connection');
    await finish(id, agent);
    await works(id, agent);
  }, 20_000);

  test('is declined while a reply the agent started is unfinished, as it could be that one\'s', async () => {
    const { id, agent } = await begin('Plain form unsure');
    const asked: string[] = [];
    const gate = Promise.withResolvers<void>();
    acpTestHooks.beforePrompt = () => { acpTestHooks.beforePrompt = undefined; return gate.promise; };
    app.core.runs.release(app.core.store.agent(id)!);
    await until(() => !agent.connected);
    // A turn of Kansei's that does not let the agent's reply go first: that reply comes after it.
    let started = 0;
    const ran = acpAdapter({
      agent: app.core.store.agent(id)!, cwd: app.core.workspace.root, mcpUrl: 'http://127.0.0.1:9/none', prompt: 'Ask me', system: '', history: [], attachments: [], notes: '',
      signal: new AbortController().signal, onSession: () => {}, onUsage: () => {}, onText: () => {}, onActivity: () => {}, onPart: () => {}, setSteer: () => {},
      ask: async (request: { title: string }) => { asked.push(request.title); return { q1: { options: ['o1'] } }; },
      agentFirst: async () => false,
      agentStarted: () => { started += 1; return 'started'; },
    } as any);
    ran.catch(() => {});
    try {
      await until(() => agent.open);
      await Bun.sleep(100);
      await agent.write([agent.say('On my own.')]);
      await until(() => started);
      gate.resolve();
      await prompted(agent);
      const unclear = agent.form('STALE unclear', {}), named = agent.form('Named', { sessionId: agent.sessionId });
      await agent.write([unclear, named]);
      await declined(agent, unclear);
      await until(() => answers(agent, named).length);
      expect(answers(agent, named)).toEqual([{ action: 'accept', content: { answer: 'red' } }]);
      expect(asked).toEqual(['Named']);
    } finally {
      acpTestHooks.beforePrompt = undefined;
      gate.resolve();
      await agent.write([agent.end()]);
      await ran.catch(() => {});
      acpAdapter.release!(id);
    }
  }, 20_000);

  test('nothing else may leave its session out: a permission, or a plan between turns', async () => {
    const { id, agent } = await begin('Plain permission');
    await send(id, 'Work');
    await prompted(agent);
    const permission = agent.ask('STALE permission', 't1', null);
    await agent.write([permission]);
    await until(() => answers(agent, permission).length, 1000);
    expect(answers(agent, permission)).toEqual([{ outcome: { outcome: 'cancelled' } }]);
    // It names no session, so it says nothing of another: a form is still clear.
    await taken(id, agent, 'Form');
    await finish(id, agent);
    const cursor = agent.cursor('STALE cursor', 't2');
    await agent.write([cursor]);
    await until(() => answers(agent, cursor).length, 1000);
    expect(answers(agent, cursor)[0]!.outcome.outcome).toBe('skipped');
    expect(everywhere()).not.toContain('STALE');
    await works(id, agent);
  }, 20_000);
});

describe('the id of a new session that cannot be saved', () => {
  /** Saving a session's id fails, `times` times, for one agent. Gives back how often it did. */
  function failSave(id: string, times = 1, meanwhile: () => void = () => {}) {
    const { store } = app.core, update = store.updateAgent;
    const failed: string[] = [];
    store.updateAgent = function (this: typeof store, agentId, patch) {
      if (agentId === id && patch.sessionId && failed.length < times) {
        failed.push(patch.sessionId);
        meanwhile();
        throw new Error('The session could not be saved.');
      }
      return update.call(this, agentId, patch);
    };
    return { failed, restore: () => { store.updateAgent = update; } };
  }
  const sent = (agent: ScriptedAgent, text: string) => agent.prompts.filter((prompt) => prompt.trimEnd().endsWith(text)).length;

  for (const stop of [false, true]) {
    test(`the chat says so, the agent is free, and the next message runs once${stop ? ', with Stop pressed meanwhile' : ''}`, async () => {
      const { id, agent } = await scripted(stop ? 'Unsaved stop' : 'Unsaved');
      const before = agent.sessions.length;
      const save = failSave(id, 1, () => { if (stop) expect(app.core.runs.stop(id)).toBe(true); });
      let asked: { id: number };
      const said = [agent.sessions.length];
      try {
        // What it says in the same read is of a session Kansei does not have.
        agent.create = (created) => (said.pop() === undefined ? [created] : [created, agent.say('STALE words'), asked = agent.ask('STALE card', 't1')]);
        await send(id, 'First');
        await send(id, 'Next');
        await until(() => save.failed.length);
        const prompt = await until(() => agent.prompt, 5000);
        expect(prompt.text.trimEnd()).toEndWith('Next');
        // The new session, not the one that could not be saved.
        expect(app.core.store.agent(id)!.sessionId).toBe(agent.sessionId);
        expect(agent.sessions.slice(before)).toEqual([save.failed[0]!, agent.sessionId]);
        const late = agent.ask('STALE late', 't1', save.failed[0]!);
        await agent.write([late]);
        await until(() => agent.requests.get(late.id)!.answers.length);
        expect(agent.requests.get(late.id)!.answers).toEqual([{ outcome: { outcome: 'cancelled' } }]);
        expect(agent.requests.get(asked!.id)!.answers.filter((answer) => answer.outcome?.outcome !== 'cancelled')).toEqual([]);
        await agent.write([agent.say('Answer.'), agent.end()]);
        await free(id);
      } finally {
        save.restore();
      }
      const [first, second, ...more] = replies(id);
      expect(more).toEqual([]);
      if (stop) expect(first!).toMatchObject({ status: 'stopped', error: null, text: '' });
      else expect(first).toMatchObject({ status: 'error', error: 'The session could not be saved.', text: '' });
      expect(second).toMatchObject({ status: 'done', text: 'Answer.' });
      expect([sent(agent, 'First'), sent(agent, 'Next')]).toEqual([0, 1]);
      expect(JSON.stringify(chat(id))).not.toContain('STALE');
      await works(id, agent);
    }, 20_000);
  }

  test('after a saved session that could not be loaded, with the words of neither session in the chat', async () => {
    const { id, agent } = await begin('Unsaved again');
    agent.exit();
    await until(() => !agent.connected);
    await Bun.sleep(100);
    const save = failSave(id);
    try {
      agent.load = (loaded) => [{ jsonrpc: '2.0', id: loaded.id, error: { code: -32000, message: 'no such session' } }];
      await send(id, 'Next');
      const prompt = await prompted(agent);
      expect(save.failed.length).toBe(1);
      expect(prompt.text.trimEnd()).toEndWith('Next');
      expect(app.core.store.agent(id)!.sessionId).toBe(agent.sessionId);
      expect(agent.sessionId).not.toBe(save.failed[0]!);
      await agent.write([agent.say('Answer.'), agent.end()]);
      await free(id);
    } finally {
      save.restore();
    }
    agent.load = (loaded) => [loaded];
    expect(sent(agent, 'Next')).toBe(1);
    expect(replies(id).slice(1).map((message) => [message.status, message.text])).toEqual([['done', 'Answer.']]);
    await works(id, agent);
  }, 20_000);

  test('every time: each message says so, and nothing is left waiting', async () => {
    const { id, agent } = await scripted('Unsaved always');
    const save = failSave(id, 3);
    try {
      for (const text of ['One', 'Two', 'Three']) await send(id, text);
      await until(() => save.failed.length === 3);
      await free(id);
    } finally {
      save.restore();
    }
    expect(replies(id).map((message) => message.error)).toEqual(Array(3).fill('The session could not be saved.'));
    expect(agent.prompts).toEqual([]);
    expect(app.core.store.agent(id)!.sessionId).toBeNull();
    await works(id, agent);
  }, 20_000);
});

describe('a request of Kansei\'s is settled once', () => {
  const cases: [string, Record<string, unknown>, () => void, string | null][] = [
    ['answered', { result: { ok: 1 } }, () => {}, null],
    ['answered, and its callback throws', { result: { ok: 1 } }, () => { throw new Error('Callback.'); }, 'Callback.'],
    ['answered, and its callback throws something else', { result: { ok: 1 } }, () => { throw 'Odd.'; }, 'Odd.'],
    ['refused', { error: { code: -1, message: 'Refused.' } }, () => {}, 'Refused.'],
    ['refused, and its callback throws', { error: { code: -1, message: 'Refused.' } }, () => { throw new Error('Callback.'); }, 'Refused.'],
  ];
  for (const [name, answer, callback, error] of cases) {
    test(name, async () => {
      const agent = new ScriptedAgent(`settle ${name}`);
      const connection = new AcpConnection(agent.command, process.cwd(), process.env as Record<string, string>);
      const noted: string[] = [];
      connection.onNotification = (method) => { noted.push(method); };
      try {
        await until(() => agent.connected);
        let request = 0, called = 0;
        agent.onRequest = (method, id) => { if (method === 'test') request = id; };
        const settled = connection.request('test', {}, () => { called += 1; callback(); }).then(() => null, (cause: Error) => cause.message);
        const other = connection.request('test/other', {}).then(() => 'answered', (cause: Error) => cause.message);
        await until(() => request);
        // Twice, and something after it in the same read: the agent is still listened to.
        await agent.write([{ jsonrpc: '2.0', id: request, ...answer }, { jsonrpc: '2.0', id: request, ...answer }, { jsonrpc: '2.0', method: 'after', params: {} }]);
        expect(await Promise.race([settled, Bun.sleep(3000).then(() => 'never settled')])).toBe(error as any);
        await until(() => noted.includes('after'), 3000);
        await agent.write([{ jsonrpc: '2.0', id: request + 1, result: {} }]);
        expect(await Promise.race([other, Bun.sleep(3000).then(() => 'never settled')])).toBe('answered');
        expect(called).toBe(1);
      } finally {
        connection.close();
        agent.close();
      }
    }, 10_000);
  }
});

describe('in any order (seeded)', () => {
  const SEEDS = Number(process.env.KANSEI_ROUTER_SEEDS ?? 36), FIRST = Number(process.env.KANSEI_ROUTER_SEED ?? 1), AT_ONCE = 12;
  const request = AcpConnection.prototype.request;
  const models = new Map<string, Model>();
  const byAgent = new Map<string, { model: Model; shown: (token: string) => boolean }>();
  /** What is known of each connection: how many sessions Kansei asked for on it, and those the agent named. */
  const connections = new WeakMap<AcpConnection, { sessions: number; named: Set<unknown> }>();

  interface Said { token: string; asked: boolean; at: number; what: 'history' | 'answer' | 'own' | 'foreign'; maybe?: boolean; epoch: number; ids: string[]; write: number; restOf: number[] }

  /**
   * The reference model. It is told, in the order Kansei reads and does them: each thing the agent says (a token of its
   * own), each prompt sent and answered, each cancel, each load. An epoch is a stretch of the conversation that a reply
   * may not cross: a prompt being answered, or the time between two of them, cut where a reply was cancelled, a session
   * loaded or ended. What names no session, another one or one that ended (`foreign`) belongs nowhere.
   */
  class Model {
    said: Said[] = [];
    epoch = 0;
    live = true;
    answering: number | null = null;
    write = 0;
    /** The ids of what replies that were cancelled had said, with the epochs they said it in. */
    cancelled = new Map<string, number[]>();
    /** Tokens a reply that could not be opened took with it, and their ids. */
    lost = new Set<string>();
    lostIds = new Set<string>();
    failures = 0;
    cancels: number[] = [];
    /** Answers the owner stopped: what those ask after that is refused, and not shown. */
    stopped = new Map<number, number>();
    /** Prompts whose connection ended before they were answered: Kansei says so, and does not send them again. */
    died = 0;
    /** The session Kansei saved last, and any other it went back to. */
    saved: string | null = null;
    strayed: string[] = [];
    /** Sessions that ended. */
    ended = new Set<string>();
    loads = 0;
    /** Forms that name no session, by what they say: where they were asked, if that could only be one turn. */
    unnamed = new Map<string, 'asked' | 'either' | 'declined'>();
    log: string[] = [];

    note(line: string) { this.log.push(line); }
    /** The stretch now: what is asked while a session loads opens the reply that goes on once it has. */
    get now() { return this.live ? this.epoch : this.epoch + 1; }
    read(sessionId: string, method: string, params: any) {
      const update = params.update ?? {};
      const text: string = method === 'session/update' ? update.content?.text ?? update.title ?? '' : params.toolCall?.title ?? params.title ?? params.message ?? '';
      const ids = [update.messageId, update.toolCallId, params.toolCall?.toolCallId].filter(Boolean) as string[];
      for (const token of text.match(/#\d+#/g) ?? []) {
        if (foreign.has(token)) continue;
        const ended = this.ended.has(sessionId) || (method.startsWith('cursor/') && this.answering === null);
        const what = ended ? 'foreign' : !this.live && method === 'session/update' ? 'history' : this.answering !== null ? 'answer' : 'own';
        const restOf = what === 'own' ? ids.flatMap((id) => this.cancelled.get(id) ?? []) : [];
        const epoch = this.now;
        this.said.push({ token, asked: method !== 'session/update', at: this.said.length, what, epoch, ids, write: writeOf.get(token) ?? -1, restOf });
        if (ids.some((id) => this.lostIds.has(id))) this.lost.add(token);
        this.note(`read ${token} ${what} epoch=${epoch} ids=${ids}`);
      }
    }
    /** A form that names no session: asked only if it can be of no other session and no other reply (see THE RULE). */
    readUnnamed(token: string, one: boolean, shown: (token: string) => boolean) {
      const asked = one && this.live && this.answering !== null;
      // A reply of the agent's own that is not in the chat may be one that still has to open.
      const unfinished = this.said.some((said) => said.what === 'own' && !shown(said.token));
      this.unnamed.set(token, !asked ? 'declined' : unfinished ? 'either' : 'asked');
      if (!asked) { foreign.add(token); }
      else this.said.push({ token, asked: true, maybe: unfinished, at: this.said.length, what: 'answer', epoch: this.now, ids: [], write: writeOf.get(token) ?? -1, restOf: [] });
      this.note(`read ${token} names no session: ${this.unnamed.get(token)}`);
    }
    prompt() { this.epoch += 1; this.answering = this.epoch; this.note('prompt'); }
    answered() { this.answering = null; this.epoch += 1; this.note('answered'); }
    cancel() {
      for (const said of this.said) if (said.what === 'own' && said.epoch === this.now) for (const id of said.ids) this.cancelled.set(id, [...this.cancelled.get(id) ?? [], this.epoch]);
      this.cancels.push(this.said.length);
      this.epoch += 1;
      this.note('cancel');
    }
    loading() {
      if (!this.live) this.epoch += 1;
      this.live = false;
      this.note('loading');
      return ++this.loads;
    }
    /** The load is answered, or its connection ended (`ok` false: it failed, and what it asked is withdrawn). */
    loaded(load: number, ok: boolean) {
      if (load !== this.loads) return;
      this.live = true;
      this.epoch += 1;
      if (!ok) this.cut();
      this.note(ok ? 'loaded' : 'load failed');
    }
    cut() { this.cancels.push(this.said.length); this.epoch += 1; }
    /** The session ended: what waited to be shown goes with it. */
    end(sessionId: string, shown: (token: string) => boolean) {
      this.ended.add(sessionId);
      for (const said of this.said) if (said.what === 'own' && !shown(said.token)) this.lost.add(said.token);
      this.loads += 1;
      if (!this.live) this.epoch += 1;
      this.live = true;
      this.cut();
      this.note('session ended');
    }
    /** A reply of the agent's own could not be opened: what waited for it goes with it. `shown` is in the chat already. */
    fail(shown: (token: string) => boolean) {
      this.failures += 1;
      const waiting = this.said.filter((said) => said.what === 'own' && !shown(said.token) && !this.lost.has(said.token));
      // Only the first reply that waits: what came after it was cancelled is another.
      // (A question may be missing because it was answered as cancelled, so words say which reply it is.)
      const words = waiting.filter((said) => !said.asked);
      const first = Math.min(...(words.length ? words : waiting).map((said) => said.epoch));
      for (const said of waiting) if (said.epoch === first || said.restOf.includes(first)) { this.lost.add(said.token); for (const id of said.ids) this.lostIds.add(id); }
      this.note('own reply failed to open');
    }
  }
  const writeOf = new Map<string, number>();
  const UNSAVED = 'The session could not be saved.';
  /** What names no session of the chat it came for, of every seed. */
  const foreign = new Set<string>();
  let nextToken = 1, nextWrite = 1;

  beforeAll(() => {
    acpTestHooks.read = (sessionId, method, params: any, { agentId, connection }) => {
      const at = connections.get(connection) ?? { sessions: 0, named: new Set<unknown>() };
      connections.set(connection, at);
      const named = params.sessionId;
      if (named !== undefined && named !== null) at.named.add(named);
      const owner = byAgent.get(agentId);
      if (method === 'elicitation/create' && (named === undefined || named === null) && owner) {
        owner.model.readUnnamed(params.message, at.sessions === 1 && [...at.named].every((each) => each === sessionId), owner.shown);
      } else models.get(sessionId.split('/')[0]!)?.read(sessionId, method, params);
    };
    acpTestHooks.cancelled = (sessionId) => models.get(sessionId.split('/')[0]!)?.cancel();
    AcpConnection.prototype.request = function (this: AcpConnection, method: string, params: any, answered?: (ok: boolean, result: any) => void) {
      if (method === 'session/new' || method === 'session/load') {
        const at = connections.get(this) ?? { sessions: 0, named: new Set<unknown>() };
        at.sessions += 1;
        connections.set(this, at);
      }
      const model = models.get(String(params.sessionId ?? '').split('/')[0]!);
      if (!model || (method !== 'session/prompt' && method !== 'session/load')) return request.call(this, method, params, answered) as any;
      if (model.saved !== null && params.sessionId !== model.saved) model.strayed.push(`${method} ${params.sessionId}, not ${model.saved}`);
      const load = method === 'session/prompt' ? (model.prompt(), 0) : model.loading();
      let done = false;
      const over = (ok: boolean) => { if (!done) { done = true; if (method === 'session/prompt') model.answered(); else model.loaded(load, ok); } };
      const answer = request.call(this, method, params, (ok, result) => { over(ok); answered?.(ok, result); });
      // The connection ended instead.
      answer.catch(() => { if (!done && method === 'session/prompt') model.died += 1; over(false); });
      return answer as any;
    } as typeof request;
  });
  afterAll(() => {
    acpTestHooks.read = undefined;
    acpTestHooks.cancelled = undefined;
    AcpConnection.prototype.request = request;
  });

  /** Everything a reply shows that a token can be in. */
  const contents = (message: Pick<Message, 'text' | 'activity' | 'parts'>) => [
    message.text, ...message.activity.map((step) => step.detail ?? ''), ...message.parts.map((part) => ('title' in part ? String(part.title) : '')),
  ].join(' ').match(/#\d+#/g) ?? [] as string[];

  async function run(seed: number): Promise<void> {
    // mulberry32
    let state = seed * 0x9e3779b1 >>> 0;
    const random = () => { state = state + 0x6d2b79f5 >>> 0; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const chance = (p: number) => random() < p;

    const { id, agent } = await begin(`Seed ${seed}`);
    const model = new Model();
    models.set(agent.name, model);
    const { store, runs } = app.core;
    const requestTokens = new Map<number, string>();
    const inChat = (token: string) => [...replies(id), ...(runs.liveMessage(id) ? [runs.liveMessage(id)!] : [])].some((message) => contents(message).includes(token));
    byAgent.set(id, { model, shown: inChat });

    // Save failures, each once when armed.
    let armed = null as 'open' | 'run' | 'finish' | null, fired = 0;
    // A new session's id that cannot be saved, when armed. `unsaved` counts those that must end the turn: with a saved
    // session as the turn began, Kansei starts another.
    let unsavable = false, unsaved = 0, unsaves = 0;
    const updateAgent = store.updateAgent;
    store.updateAgent = function (this: typeof store, agentId, patch) {
      if (unsavable && agentId === id && patch.sessionId) {
        unsavable = false;
        unsaves += 1;
        if (store.agent(id)!.sessionId === null) unsaved += 1;
        model.ended.add(patch.sessionId);
        model.note(`session ${patch.sessionId} not saved`);
        throw new Error(UNSAVED);
      }
      if (agentId === id && patch.sessionId) model.saved = patch.sessionId;
      return updateAgent.call(this, agentId, patch);
    };
    const opened = new Set<string>();
    const add = store.addMessage, update = store.updateMessage;
    store.addMessage = function (this: typeof store, input) {
      if (armed === 'open' && input.agentId === id && input.role === 'agent') {
        armed = null;
        fired += 1;
        if (new Error().stack?.includes('runDeferred')) model.fail(inChat);
        throw new Error(`Seed ${seed}: no row.`);
      }
      return add.call(this, input);
    };
    store.updateMessage = function (this: typeof store, messageId, patch) {
      if (armed === 'finish' && /done|stopped/.test(patch.status ?? '')) {
        const message = store.message(messageId);
        if (message?.agentId === id && message.role === 'agent') { armed = null; fired += 1; throw new Error(`Seed ${seed}: no save.`); }
      }
      return update.call(this, messageId, patch);
    };
    // Just after the turn has become the running one.
    const announce = app.core.announceAgent;
    app.core.announceAgent = function (this: typeof app.core, agentId) {
      const live = agentId === id ? runs.liveMessage(id) : null;
      const fresh = live && !opened.has(live.id);
      if (live) opened.add(live.id);
      if (fresh && armed === 'run') {
        armed = null;
        fired += 1;
        if (new Error().stack?.includes('runDeferred')) model.fail(inChat);
        throw new Error(`Seed ${seed}: no run.`);
      }
      return announce.call(this, agentId);
    };
    // Saving takes a while, sometimes.
    const commit = app.core.workspace.commit;
    app.core.workspace.commit = async function (this: typeof app.core.workspace, author, subject) {
      if (author === `Seed ${seed}` && chance(0.4)) await Bun.sleep(pick([50, 200, 400]));
      return commit.call(this, author, subject);
    };

    let messageId = `m-${seed}`, toolCallId = `t-${seed}`, ids = 0, owners = 0;
    const write = (messages: any[], together: boolean) => {
      if (!agent.open) { // Never sent, so never asked.
        for (const message of messages) if (message.method && message.id) agent.requests.delete(message.id);
        return Promise.resolve();
      }
      const number = nextWrite++;
      for (const token of JSON.stringify(messages).match(/#\d+#/g) ?? []) writeOf.set(token, together ? number : -1);
      return agent.write(messages, together ? [] : Array.from({ length: 1 + Math.floor(random() * 3) }, random));
    };
    const token = () => `#${nextToken++}#`;
    const words = () => {
      if (chance(0.3)) messageId = `m-${seed}-${ids += 1}`;
      return agent.say(token(), chance(0.4) ? undefined : messageId);
    };
    const tool = () => {
      toolCallId = `t-${seed}-${ids += 1}`;
      return [
        agent.update({ sessionUpdate: 'tool_call', toolCallId, title: token(), kind: 'execute', status: 'in_progress' }),
        ...(chance(0.7) ? [agent.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })] : []),
      ];
    };
    const ask = () => {
      const shown = token();
      const message = agent.ask(shown, chance(0.3) ? toolCallId : `t-${seed}-${ids += 1}`);
      requestTokens.set(message.id, shown);
      return message;
    };
    /** A question that names another session, an older one of its own, another chat's current one, or none. */
    const stray = (session?: string) => {
      const shown = token();
      foreign.add(shown);
      const others = [null, 'gone', ...agent.sessions.filter((each) => each !== agent.sessionId), ...agents.filter((each) => each !== agent).slice(-3).map((each) => each.sessionId)];
      const message = agent.ask(shown, chance(0.4) ? toolCallId : `t-${seed}-${ids += 1}`, session ?? pick(others));
      strays.set(message.id, shown);
      return message;
    };
    const strays = new Map<number, string>();
    const unnamed = new Map<number, string>();
    /** A form, most of them without a session. */
    const form = (named = chance(0.3)) => {
      const shown = token();
      const message = agent.form(shown, named ? { sessionId: agent.sessionId } : {});
      (named ? requestTokens : unnamed).set(message.id, shown);
      return message;
    };
    // This program is not clearly of one session while strays name others, so some never send one.
    const strict = seed % 2 === 0;
    let mixed = 0; // the connection that has had a load refused
    const cursor = () => {
      const shown = token();
      const message = agent.cursor(shown, `t-${seed}-${ids += 1}`);
      requestTokens.set(message.id, shown);
      return message;
    };
    const some = (): any[] => (chance(agent.prompt && strict ? 0.5 : 0.15) ? [form()] : !strict && chance(0.12) ? [stray()] : mixed !== agent.connection && chance(0.05) ? [cursor()] : usual());
    const usual = (): any[] => [...Array(Math.floor(random() * 3) + 1)].flatMap(() => { const r = random(); return r < 0.65 ? [words()] : r < 0.8 ? tool() : r < 0.9 ? [ask()] : [agent.update({ sessionUpdate: 'usage_update', used: 100, size: 1000 })]; });
    const end = (reason?: string) => (agent.prompt ? [...(chance(0.5) ? some() : []), agent.end(reason), ...(chance(0.6) ? some() : [])] : []);
    agent.onCancel = () => { if (agent.prompt) void write(end('cancelled'), chance(0.5)); };
    // A load is answered at once, or only when a question asked meanwhile is, or refused.
    let refuse = false;
    const gates = new Map<number, () => void>();
    agent.onAnswer = (request) => { const go = gates.get(request); gates.delete(request); go?.(); };
    agent.load = (loaded) => {
      const before = [agent.say(token()), ...(chance(0.5) ? [ask()] : []), ...(chance(0.3) ? [strict ? form(false) : stray()] : [])];
      if (refuse) {
        refuse = false;
        const { connection } = agent;
        mixed = connection;
        const refused = { jsonrpc: '2.0', id: loaded.id, error: { code: -32000, message: 'no such session' } };
        agent.open = false;
        if (chance(0.5)) return [...before, refused, form(false), stray(agent.sessionId)];
        setTimeout(() => { if (agent.connection === connection) void agent.write([refused, stray(agent.sessionId)]); }, pick([30, 200]));
        return before;
      }
      if (chance(0.4)) {
        const gate = ask(), { connection } = agent;
        gates.set(gate.id, () => { if (agent.connection === connection) void write([agent.say(token()), loaded, ...(chance(0.6) ? usual() : [])], chance(0.5)); });
        return [...before, gate];
      }
      return [...before, loaded, ...(chance(0.6) ? some() : [])];
    };
    // What it says as a new session opens comes with its answer, in one piece.
    agent.create = (created) => [...(chance(0.2) ? [form(false)] : []), created, ...(chance(0.5) ? [...usual(), ...(chance(0.3) ? [form(false)] : [])] : [])];
    agent.onRequest = (method) => { if (method === 'initialize' && chance(0.3)) void agent.write([strict ? form(false) : stray(agent.sessionId)]); };

    const steps: string[] = [];
    try {
      for (let step = 0; step < 26; step += 1) {
        const r = random();
        let did = 'wait';
        if (r < 0.34) { did = 'say'; await write(some(), chance(0.5)); }
        else if (r < 0.50) { did = 'end'; await write(end(), chance(0.6)); }
        else if (r < 0.60 && owners < 5) { did = 'owner'; owners += 1; await send(id, `Owner ${seed}-${owners}.`); }
        else if (r < 0.69) {
          const epoch = model.answering;
          did = `stop=${runs.stop(id)}`;
          if (epoch !== null && !model.stopped.has(epoch)) model.stopped.set(epoch, model.said.length);
        }
        else if (r < 0.77) { did = `answer=${answer(id, chance(0.6))}`; }
        else if (r < 0.85) { did = 'fault'; armed ??= pick(['open', 'run', 'finish'] as const); }
        else if (!agent.prompt && model.live && agent.connected && !chat(id).some((message) => message.role === 'user' && message.status === 'queued') && !runs.answering(id)) {
          if (chance(0.4) && !runs.isBusy(id)) { // Kansei ends no session of a busy agent's.
            did = 'end session';
            unsavable ||= chance(0.4);
            model.end(agent.sessionId, inChat);
            agent.open = false;
            app.core.dropSession(store.agent(id)!);
            await until(() => !agent.connected);
          } else {
            did = 'reconnect';
            refuse = chance(0.2);
            unsavable ||= refuse && chance(0.4);
            agent.exit();
            await until(() => !agent.connected);
            await Bun.sleep(40);
            void attach(id);
          }
        }
        steps.push(did);
        model.note(`step ${did}`);
        await Bun.sleep(pick([0, 0, 0, 5, 30, 120, 300]));
      }
      // Then it all runs out: every prompt is answered and every question too.
      let since = Date.now();
      armed = null;
      agent.onCancel = () => {};
      refuse = false;
      unsavable = false;
      await until(() => {
        if (agent.prompt) { void agent.write([agent.end()]); since = Date.now(); }
        if (answer(id)) since = Date.now();
        if (runs.isBusy(id)) since = Date.now();
        return Date.now() - since > startedTurnTiming.settleMs + 250;
      }, 20_000).catch(() => { throw new Error(`does not come to rest: busy=${runs.isBusy(id)} live=${runs.liveMessage(id)?.id} ahead=${runs.turnsAhead(id)} asking=${runs.isAsking(id)} prompt=${JSON.stringify(agent.prompt)?.slice(0, 60)} open=${openPrompt(id)?.part.title}`); });
      check();
      agent.load = (loaded) => [loaded];
      agent.create = (created) => [created];
      agent.onRequest = () => {};
      models.delete(agent.name);
      await works(id, agent);
    } catch (error) {
      const view = chat(id).map((message) => `${message.seq} ${message.role} ${message.status} ${message.error ?? ''} ${message.text} ${contents(message)}`);
      throw new Error(`Seed ${seed} (KANSEI_ROUTER_SEED=${seed} KANSEI_ROUTER_SEEDS=1): ${error instanceof Error ? error.message : error}\n${model.log.join('\n')}\n--\n${view.join('\n')}`);
    } finally {
      models.delete(agent.name);
      armed = null;
      unsavable = false;
      agent.close();
    }

    function check() {
      const all = replies(id).slice(1);
      const places = new Map<string, Message[]>();
      for (const message of all) for (const each of contents(message)) places.set(each, [...(places.get(each) ?? []), message]);
      const fail = (why: string) => { throw new Error(why); };
      const placed = (said: Said) => places.get(said.token)?.[0] ?? null;

      for (const said of model.said) {
        const at = places.get(said.token) ?? [];
        // In one reply at most, once; history in none.
        if (at.length > 1) fail(`${said.token} is in ${at.length} places`);
        if (/history|foreign/.test(said.what) && at.length) fail(`${said.token} is ${said.what}, and shows`);
        if (/history|foreign/.test(said.what) || at.length) continue;
        // Never dropped, but with a reply the chat says could not be shown.
        if (model.lost.has(said.token)) continue;
        // A question of a cancelled reply, or on a connection that has gone, is answered as cancelled, not shown.
        const asked = [...requestTokens, ...unnamed].find(([, shown]) => shown === said.token);
        if (asked) {
          const { answers, connection } = agent.requests.get(asked[0])!;
          if (said.maybe && answers.length === 1 && answers[0]!.action === 'decline') continue;
          if ((connection !== agent.connection || !agent.connected) && !answers.length) continue;
          if (said.what === 'answer' && said.at >= (model.stopped.get(said.epoch) ?? Infinity) && answers.length === 1 && answers[0]!.outcome?.optionId !== 'allow_once' && answers[0]!.action !== 'accept') continue;
          if ((/cancelled|skipped/.test(answers[0]?.outcome?.outcome) || answers[0]?.action === 'decline') && (said.restOf.length || model.cancels.some((at) => at > said.at) || connection !== agent.connection)) continue;
        }
        fail(`${said.token} (${said.what}, epoch ${said.epoch}) is nowhere`);
      }
      // Never in a reply of another stretch: all that a reply shows is of one epoch (or provably the rest of it).
      for (const message of all) {
        const inside = model.said.filter((said) => placed(said) === message);
        if (!inside.length) continue;
        const epochs = (said: Said) => [said.epoch, ...said.restOf];
        if (!epochs(inside[0]!).some((epoch) => inside.every((said) => epochs(said).includes(epoch)))) fail(`a reply crosses a boundary: ${inside.map((said) => `${said.token}@${epochs(said)}`)}`);
        if (new Set(inside.map((said) => said.what)).size > 1) fail('a reply of the agent\'s own and an answer are one');
      }
      // An answer is one reply, and so is what came in one piece.
      for (const said of model.said) {
        const next = model.said[said.at + 1];
        if (!next || next.epoch !== said.epoch || next.what !== said.what || !placed(said) || !placed(next) || said.restOf.length || next.restOf.length) continue;
        if ((said.what === 'answer' || (said.write >= 0 && said.write === next.write)) && placed(said) !== placed(next)) fail(`${said.token} and ${next.token} are in two replies`);
      }
      // In the order it was said.
      const order = model.said.filter((said) => !said.restOf.length && placed(said)).map((said) => placed(said)!.seq);
      if (order.some((seq, index) => index > 0 && seq < order[index - 1]!)) fail(`out of order: ${order}`);
      // Kansei only ever prompts and loads the session it saved last.
      if (model.strayed.length) fail(`went to another session: ${model.strayed}`);
      // Every question is answered, once (a connection that has gone cannot be told).
      for (const [request, { answers, connection }] of agent.requests) {
        if (answers.length > 1 || (!answers.length && connection === agent.connection && agent.connected)) fail(`request ${requestTokens.get(request)} has ${answers.length} answers`);
      }
      // What belongs to no session of this chat shows in no chat at all, and was answered as cancelled, once.
      const everywhere = new Set(store.agents().flatMap((each) => [...chat(each.id), ...(runs.liveMessage(each.id) ? [runs.liveMessage(each.id)!] : [])]).flatMap(contents));
      for (const [request, shown] of strays) {
        if (everywhere.has(shown)) fail(`${shown} is another session's, and shows`);
        const { answers, connection } = agent.requests.get(request) ?? { answers: [], connection: 0 };
        if (!answers.length ? connection === agent.connection && agent.connected : answers.length > 1 || answers[0]!.outcome?.outcome !== 'cancelled') fail(`${shown} was answered ${JSON.stringify(answers)}`);
      }
      // A form that names no session is asked where it can only be one turn's, and otherwise declined and shown nowhere.
      for (const [request, shown] of unnamed) {
        if (model.unnamed.get(shown) !== 'declined') continue;
        if (everywhere.has(shown)) fail(`${shown} names no session, and shows`);
        const { answers, connection } = agent.requests.get(request) ?? { answers: [], connection: 0 };
        if (!answers.length ? connection === agent.connection && agent.connected : answers.length > 1 || answers[0]!.action !== 'decline') fail(`${shown} was answered ${JSON.stringify(answers)}`);
      }
      // No card is left that looks as if it could be answered.
      if (all.some((message) => message.parts.some((part) => part.type === 'prompt' && part.state === 'open')) || runs.isAsking(id)) fail('a card is still open');
      // Every failure is a line in the chat, and nothing else is.
      const lines = all.filter((message) => message.error === FOLLOW_UP_FAILED || message.error === REPLY_FAILED);
      if (lines.length !== fired) fail(`${fired} failures, ${lines.length} lines`);
      // A session that could not be saved ends its turn with that error, unless Stop was pressed or the save of the line failed too.
      const unopened = all.filter((message) => message.error === UNSAVED);
      const without = all.filter((message) => message.status === 'stopped' || lines.includes(message)).length;
      if (unopened.length > unsaves || unopened.length + without < unsaved) fail(`${unsaved} to ${unsaves} sessions not saved, ${unopened.length} errors`);
      const ended = all.filter((message) => message.error === 'The agent stopped.');
      if (ended.length > model.died) fail(`${model.died} prompts lost their connection, ${ended.length} errors`);
      const errors = all.filter((message) => message.error && ![lines, unopened, ended].some((known) => known.includes(message)));
      if (errors.length) fail(`errors: ${errors.map((message) => message.error)}`);
      // Every message of the owner's reached the agent at most once, and has one reply.
      for (let n = 1; n <= owners; n += 1) {
        const reached = agent.prompts.filter((text) => text.trimEnd().endsWith(`Owner ${seed}-${n}.`)).length;
        if (reached > 1) fail(`owner ${n} reached the agent ${reached} times`);
      }
      const own = new Set(model.said.filter((said) => said.what === 'own').map((said) => placed(said)?.id));
      const answers = all.filter((message) => !own.has(message.id) && message.error !== FOLLOW_UP_FAILED);
      if (answers.length !== owners) fail(`${owners} messages, ${answers.length} answers`);
      if (agent.prompts.length - 1 > owners) fail('the agent was prompted more often than the owner wrote');
    }
  }

  for (let from = FIRST; from < FIRST + SEEDS; from += AT_ONCE) {
    const seeds = Array.from({ length: Math.min(AT_ONCE, FIRST + SEEDS - from) }, (_, index) => from + index);
    test(`seeds ${seeds[0]} to ${seeds.at(-1)} keep the rule`, async () => {
      const { store } = app.core;
      const { addMessage, updateMessage, updateAgent } = store, { announceAgent } = app.core, { commit } = app.core.workspace;
      try {
        const results = await Promise.allSettled(seeds.map(run));
        const failed = results.flatMap((result) => (result.status === 'rejected' ? [String(result.reason)] : []));
        if (failed.length) throw new Error(`${failed.length} of ${seeds.length} seeds break the rule:\n${failed.join('\n\n')}`);
      } finally {
        Object.assign(store, { addMessage, updateMessage, updateAgent });
        app.core.announceAgent = announceAgent;
        app.core.workspace.commit = commit;
      }
    }, 90_000);
  }
});
