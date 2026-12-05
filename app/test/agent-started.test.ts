import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { acpTestHooks, startedTurnTiming } from '../src/server/adapters/acp.ts';
import { FOLLOW_UP_FAILED, type Message, type PromptPart } from '../src/server/types.ts';
import { messageEvents, replayWeb, shown, type Race } from './client-replay.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/**
 * Replies an ACP agent starts on its own, between Kansei's turns: Hermes does when a background job it started
 * finishes, a cron job fires or a webhook arrives. The fake agent sends authored frames in the shape Hermes sends
 * (fixtures/hermes) after its turn ends, with no prompt of Kansei's open.
 */
const FAKE_ACP = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
let app: TestApp;
const timing = { ...startedTurnTiming };

beforeAll(async () => {
  // The authored turns end with a step in words and a usage report: they end soon after. Wait less in tests.
  Object.assign(startedTurnTiming, { settleMs: 300, quietMs: 2000 });
  app = await createTestApp();
});
afterAll(() => {
  // KANSEI_RECORD_RACES=1 saves the races' events for the clients' tests (client-races.test.ts, apple/KanseiTests).
  if (process.env.KANSEI_RECORD_RACES) writeFileSync(join(import.meta.dir, 'fixtures', 'agent-started-races.json'), `${JSON.stringify(recorded, null, 1)}\n`);
  app.close();
  Object.assign(startedTurnTiming, timing);
});

const hermes = async (name: string, env = '') => (await (await app.api('POST', '/api/agents', {
  name, kind: 'acp', config: { command: `FAKE_ACP_HERMES=steer ${env} bun ${FAKE_ACP}` },
})).json()).agent as { id: string };
const send = async (agentId: string, text: string) => (await (await app.api('POST', `/api/agents/${agentId}/messages`, { text })).json()).message as Message;
const chat = (agentId: string) => app.core.store.messages(agentId, 50);
const replies = (agentId: string) => chat(agentId).filter((message) => message.role === 'agent');
const recorded: Race[] = [];
/** The web UI, fed this chat's events as the server sent them, shows the chat the server saved. */
const showsAsSaved = (name: string | null, agentId: string) => {
  const race: Race = { name: name ?? '', agentId, events: messageEvents(app.events, agentId), saved: chat(agentId).map(shown) };
  const { thread, unread } = replayWeb(race);
  expect(thread).toEqual(race.saved);
  expect(unread).toBe(true);
  if (name) recorded.push(race);
};
const idle = (agentId: string, count: number, timeoutMs = 15_000) => until(() => {
  const done = replies(agentId).filter((message) => message.status !== 'streaming');
  return done.length >= count && !app.core.runs.isBusy(agentId) ? done : null;
}, timeoutMs);

describe('a reply the agent starts on its own', () => {
  test('becomes a message of its own: streamed, saved, and announced like any reply', async () => {
    const agent = await hermes('Agent A');
    await send(agent.id, 'Run the job in the background. REPLAY:agent-started-reply');
    const [answer, followUp] = await idle(agent.id, 2);
    expect(answer!.text).toStartWith('model=default');
    expect(followUp).toMatchObject({ role: 'agent', status: 'done', text: 'Follow-up: the background job finished and printed done.' });
    // Streamed as it came, then saved, as any reply is.
    expect(app.events.some((event) => event.type === 'message.delta' && (event.data as { id: string }).id === followUp!.id)).toBe(true);
    expect(app.core.store.message(followUp!.id)!.text).toBe(followUp!.text);
    // The owner is told, as for any reply: a notification (the badge is each client's own, from the finished reply).
    expect(app.events.some((event) => event.type === 'notify' && (event.data as { messageId?: string; kind: string }).messageId === followUp!.id
      && (event.data as { kind: string }).kind === 'reply')).toBe(true);
    // How full the session is, as the agent reported it at the end of its own turn.
    expect(app.core.store.agent(agent.id)!.context).toMatchObject({ used: 15, window: 128_000 });
  }, 30_000);

  test('shows its tool calls under it, the way a reply to the owner does', async () => {
    const agent = await hermes('Tools');
    await send(agent.id, 'Check it when it is done. REPLAY:agent-started-tool');
    const [, followUp] = await idle(agent.id, 2);
    expect(followUp!.text).toStartWith('Background job finished. Let me check.');
    expect(followUp!.text).toEndWith('Follow-up: the background job printed done. Checked it with a tool.');
    expect(followUp!.activity).toEqual([{ label: 'Ran', detail: 'echo checked' }]);
  }, 30_000);

  test('a message the owner sends while it streams waits for it, and the two replies stay apart', async () => {
    const agent = await hermes('Queue');
    await send(agent.id, 'First. REPLAY:agent-started-tool:1500');
    await idle(agent.id, 1);
    // The agent's own reply has started streaming…
    const own = await until(() => replies(agent.id).find((message) => message.status === 'streaming'));
    expect(app.core.runs.isBusy(agent.id)).toBe(true);
    // …so the owner's message waits for it, as it would for any turn.
    const asked = await send(agent.id, 'Are you done? SHOW-HISTORY');
    expect(asked.status).toBe('queued');
    const [, followUp, answer] = await idle(agent.id, 3);
    expect(followUp!.id).toBe(own.id);
    expect(followUp!.text).toEndWith('Checked it with a tool.');
    expect(followUp!.text).not.toContain('model=');
    expect(answer!.text).toBe('model=default effort=default mode=accept_edits fresh=false');
    // In the order things happened: the owner's message below the reply it waited for, then its answer.
    expect(chat(agent.id).map((message) => message.id).slice(-3)).toEqual([followUp!.id, asked.id, answer!.id]);
    expect(app.core.store.message(asked.id)!.status).toBe('done');
    showsAsSaved('queued-while-streaming', agent.id);
  }, 30_000);

  test('updates for any other session are ignored', async () => {
    const agent = await hermes('Stale');
    await send(agent.id, 'STALE-UPDATE');
    await idle(agent.id, 1);
    await Bun.sleep(800);
    expect(replies(agent.id)).toHaveLength(1);
    expect(app.core.runs.isBusy(agent.id)).toBe(false);
  }, 30_000);

  test('a permission the agent asks for on its own opens its reply, and is answered there', async () => {
    const agent = await hermes('Asker');
    await send(agent.id, 'LATER-ASK');
    await idle(agent.id, 1);
    const prompt = await until(() => (replies(agent.id).at(-1)?.status === 'streaming'
      ? app.core.runs.liveMessage(agent.id)?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open') : null));
    expect(prompt).toMatchObject({ kind: 'approval', title: 'Asker: Restart the deploy.', code: 'deploy --again' });
    const replyId = app.core.runs.liveMessage(agent.id)!.id;
    await app.api('POST', `/api/messages/${replyId}/prompts/${prompt.id}`, { answers: { decision: { options: ['allow_once'] } } });
    const [, own] = await idle(agent.id, 2);
    expect(own!.text).toBe('later-permission=allow_once');
  }, 30_000);

  test('a new session lets go of the old one: what it sends afterwards does not show', async () => {
    const agent = await hermes('Fresh');
    await send(agent.id, 'REPLAY:agent-started-reply:0');
    await idle(agent.id, 1);
    expect((await app.api('POST', `/api/agents/${agent.id}/session`, { notes: false })).status).toBe(201);
    await Bun.sleep(1500);
    expect(replies(agent.id)).toHaveLength(1);
  }, 30_000);
});

describe('races with the owner\'s next message (QA on 1272b59)', () => {
  const ORDER_REPLY = 'model=default effort=default mode=accept_edits';
  const FOLLOW_UP = 'Follow-up: the background job finished and printed done.';

  test('a reply the agent starts while Kansei still saves its last turn stays apart from the answer to the message queued behind it', async () => {
    const agent = await hermes('Held');
    const { workspace } = app.core;
    const commit = workspace.commit.bind(workspace);
    const gate = Promise.withResolvers<void>();
    let held = false;
    // Saving the first turn takes a while (a large Workspace, say).
    workspace.commit = async (author, subject) => {
      if (!held) { held = true; await gate.promise; }
      return commit(author, subject);
    };
    try {
      const first = await send(agent.id, 'First. REPLAY:agent-started-reply');
      await until(() => held);
      const second = await send(agent.id, 'Second. SHOW-HISTORY');
      expect(second.status).toBe('queued');
      // The agent's own reply arrives while the first turn is still being saved.
      await Bun.sleep(700);
      // Another message would come after the turn being saved, the agent's own and the owner's second.
      expect(app.core.runs.turnsAhead(agent.id)).toBe(3);
      expect(app.core.runs.turnsAhead(agent.id, second.id)).toBe(2);
      gate.resolve();
      const [reply, followUp, answer] = await idle(agent.id, 3);
      expect(reply!.text).toBe(ORDER_REPLY);
      expect(followUp!.text).toBe(FOLLOW_UP);
      expect(answer!.text).toBe(`${ORDER_REPLY} fresh=false`);
      expect(chat(agent.id).map((message) => message.id).slice(-5)).toEqual([first.id, reply!.id, followUp!.id, second.id, answer!.id]);
      expect(app.core.store.message(second.id)!.status).toBe('done');
      // It stayed queued (the owner could still take it back) until the agent's own reply was finished.
      const at = (id: string, status: string) => app.events.findIndex((event) => event.type === 'message.upsert'
        && (event.data as Message).id === id && (event.data as Message).status === status);
      expect(at(second.id, 'done')).toBeGreaterThan(at(followUp!.id, 'done'));
      showsAsSaved('held-save', agent.id);
    } finally {
      workspace.commit = commit;
      gate.resolve();
    }
  }, 30_000);

  test('a reply the agent starts just before Kansei sends it the next message stays apart from that message\'s answer', async () => {
    const agent = await hermes('Gap');
    const first = await send(agent.id, 'First. REPLAY:agent-started-reply:0:1500');
    await idle(agent.id, 1);
    // The next turn is under way, and the agent's own reply arrives before Kansei's message reaches it.
    acpTestHooks.beforePrompt = async () => { acpTestHooks.beforePrompt = undefined; await Bun.sleep(2000); };
    try {
      const second = await send(agent.id, 'Second. SHOW-HISTORY');
      // While the agent's own reply streams, the owner's turn that waits for it still counts.
      await until(() => replies(agent.id).length === 3);
      expect(app.core.runs.turnsAhead(agent.id)).toBe(2);
      const [reply, followUp, answer] = await idle(agent.id, 3);
      expect(reply!.text).toBe(ORDER_REPLY);
      expect(followUp!.text).toBe(FOLLOW_UP);
      expect(answer!.text).toBe(`${ORDER_REPLY} fresh=false`);
      expect(chat(agent.id).map((message) => message.id).slice(-5)).toEqual([first.id, reply!.id, followUp!.id, second.id, answer!.id]);
      showsAsSaved('prompt-gap', agent.id);
    } finally {
      acpTestHooks.beforePrompt = undefined;
    }
  }, 30_000);

  test('a question the agent asks on its own waits for the owner, and dismissing it releases the queue even when the agent says nothing after', async () => {
    const agent = await hermes('Silent');
    await send(agent.id, 'LATER-ASK-SILENT');
    await idle(agent.id, 1);
    const open = () => app.core.runs.liveMessage(agent.id)?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open');
    const prompt = await until(open);
    const replyId = app.core.runs.liveMessage(agent.id)!.id;
    // Longer than the agent's own turn is given in silence: an open question keeps it going.
    await Bun.sleep(startedTurnTiming.quietMs + 300);
    expect(open()?.id).toBe(prompt.id);
    const queued = await send(agent.id, 'Normal after the dismissed prompt');
    expect(queued.status).toBe('queued');
    expect((await app.api('POST', `/api/messages/${replyId}/prompts/${prompt.id}`, { dismiss: true })).status).toBe(200);
    const [, own, answer] = await idle(agent.id, 3);
    expect(own!.id).toBe(replyId);
    expect(own).toMatchObject({ status: 'done', text: '' });
    expect(own!.parts[0]).toMatchObject({ type: 'prompt', state: 'dismissed' });
    expect(answer!.text).toBe(ORDER_REPLY);
    expect(app.core.store.message(queued.id)!.status).toBe('done');
    showsAsSaved('dismissed-question', agent.id);
  }, 30_000);
});

describe('a turn\'s end and what the agent does next, in one write (QA on 74feb2f)', () => {
  const ANSWER = 'model=default effort=default mode=accept_edits';
  const openPrompt = (agentId: string) => app.core.runs.liveMessage(agentId)?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open');

  test('words after the end of the turn are a reply of their own', async () => {
    const agent = await hermes('Together');
    await send(agent.id, 'TOGETHER-TEXT');
    const [answer, own] = await idle(agent.id, 2);
    expect(answer).toMatchObject({ status: 'done', text: ANSWER });
    expect(own).toMatchObject({ status: 'done', text: 'On its own.' });
    expect(replies(agent.id)).toHaveLength(2);
    showsAsSaved(null, agent.id);
  }, 30_000);

  for (const [kind, words] of [['ASK', ''], ['BOTH', 'On its own. ']] as const) {
    test(`a permission request after the end of the turn${words ? ', after words,' : ''} opens on the new reply and waits for the owner`, async () => {
      const agent = await hermes(`Asks ${kind}`);
      const { workspace } = app.core;
      const commit = workspace.commit.bind(workspace);
      const gate = Promise.withResolvers<void>();
      let held = false;
      // Kansei is still saving the answer, and a message of the owner's waits: neither takes the question.
      workspace.commit = async (author, subject) => {
        if (!held) { held = true; await gate.promise; }
        return commit(author, subject);
      };
      try {
        await send(agent.id, `TOGETHER-${kind}`);
        await until(() => held);
        const queued = await send(agent.id, 'Next');
        await Bun.sleep(300);
        expect(openPrompt(agent.id)).toBeUndefined();
        gate.resolve();
        const prompt = await until(() => openPrompt(agent.id));
        const [answer] = replies(agent.id);
        expect(answer).toMatchObject({ status: 'done', text: ANSWER, parts: [] });
        const ownId = app.core.runs.liveMessage(agent.id)!.id;
        expect(ownId).not.toBe(answer!.id);
        // It stays open past the silence that would end the agent's turn.
        await Bun.sleep(startedTurnTiming.quietMs + 300);
        expect(openPrompt(agent.id)?.id).toBe(prompt.id);
        expect(app.core.store.message(queued.id)!.status).toBe('queued');
        expect((await app.api('POST', `/api/messages/${ownId}/prompts/${prompt.id}`, { answers: { decision: { options: ['allow_once'] } } })).status).toBe(200);
        const [, own, next] = await idle(agent.id, 3);
        expect(own).toMatchObject({ id: ownId, status: 'done' });
        expect(own!.text).toBe(`${words}permission=allow_once`);
        expect(own!.parts).toMatchObject([{ type: 'prompt', state: 'answered' }]);
        expect(next!.text).toBe(ANSWER);
        expect(app.core.store.message(queued.id)!.status).toBe('done');
        showsAsSaved(null, agent.id);
      } finally {
        workspace.commit = commit;
        gate.resolve();
      }
    }, 30_000);
  }
});

describe('a reply of the agent\'s own that cannot be opened (QA on 848a008)', () => {
  const ANSWER = 'model=default effort=default mode=accept_edits';
  const logged = (file: string) => {
    try { return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method?: string; answered?: { outcome: string } }); } catch { return []; }
  };
  /** An agent that asks in the same write as the end of its turn, while that turn's save is held, by default with a message queued behind. */
  const heldAsk = async (name: string, kind = 'ASK', behind = true) => {
    const log = join(mkdtempSync(join(tmpdir(), 'kansei-test-')), 'log.jsonl');
    const agent = await hermes(name, `FAKE_ACP_LOG=${log}`);
    const { workspace } = app.core;
    const commit = workspace.commit.bind(workspace);
    const gate = Promise.withResolvers<void>();
    let held = false;
    workspace.commit = async (author, subject) => {
      if (!held) { held = true; await gate.promise; }
      return commit(author, subject);
    };
    await send(agent.id, `TOGETHER-${kind}`);
    await until(() => held);
    await until(() => app.core.runs.turnsAhead(agent.id) === 2);
    const queued = behind ? await send(agent.id, 'Next') : null;
    return { agent, log, queued, release: () => { workspace.commit = commit; gate.resolve(); } };
  };
  const answered = (log: string) => logged(log).find((entry) => entry.answered)?.answered;
  const cancelled = (log: string) => logged(log).some((entry) => entry.method === 'session/cancel');
  /** Nothing is left over: the agent is free, the Workspace hears of no running turn, and it answers the next message. */
  const free = async (agentId: string) => {
    await until(() => !app.core.runs.isBusy(agentId));
    expect(app.core.runs.turnsAhead(agentId)).toBe(0);
    expect(app.core.workspace.lastChange().running).toBe(false);
    expect(app.core.runs.stop(agentId)).toBe(false);
    const count = replies(agentId).length;
    await send(agentId, 'Still there?');
    expect((await idle(agentId, count + 1)).at(-1)!.text).toBe(ANSWER);
  };

  /** Each makes Kansei fail at a different point of opening the reply, for as long as it stays in place. */
  const faults: [string, (agentId: string, reply: () => boolean) => () => void][] = [
    ['its row cannot be added', (agentId, due) => {
      const { store } = app.core;
      const add = store.addMessage.bind(store);
      let failed = false;
      store.addMessage = (input) => {
        if (!failed && input.agentId === agentId && input.role === 'agent' && due()) { failed = true; throw new Error('No row.'); }
        return add(input);
      };
      return () => { store.addMessage = add; };
    }],
    ['its row is added and the queue cannot be put below it', (agentId, due) => {
      const { store } = app.core;
      const requeue = store.requeue.bind(store);
      let failed = false;
      store.requeue = (id) => {
        if (!failed && id === agentId && due()) { failed = true; throw new Error('No requeue.'); }
        return requeue(id);
      };
      return () => { store.requeue = requeue; };
    }],
    ['the agent is already working on it', (agentId, due) => {
      const { workspace } = app.core;
      const begin = workspace.beginRun.bind(workspace);
      let failed = false;
      workspace.beginRun = (options) => {
        if (!failed && app.core.runs.liveMessage(agentId) && due()) { failed = true; throw new Error('No run.'); }
        return begin(options);
      };
      return () => { workspace.beginRun = begin; };
    }],
  ];
  for (const [when, fault] of faults) {
    test(`${when}: the question is cancelled, the chat says so, and the queue goes on`, async () => {
      const { agent, log, queued, release } = await heldAsk(`Fails ${when}`);
      const undo = fault(agent.id, () => true);
      try {
        release();
        await until(() => answered(log));
        expect(answered(log)).toEqual({ outcome: 'cancelled' });
        expect(cancelled(log)).toBe(true);
        const [answer, line, after, next] = await idle(agent.id, 4);
        expect(answer).toMatchObject({ status: 'done', text: ANSWER });
        expect(line).toMatchObject({ status: 'error', error: FOLLOW_UP_FAILED, text: '' });
        // What it says next may be something new (nothing in it names the cancelled turn), so it shows.
        expect(after).toMatchObject({ status: 'done', text: 'permission=cancelled' });
        expect(next).toMatchObject({ status: 'done', text: ANSWER });
        expect(app.core.store.message(queued!.id)!.status).toBe('done');
        // In order: the line, and what came after it, above the message that waited.
        expect(chat(agent.id).map((message) => message.id)).toEqual([chat(agent.id)[0]!.id, answer!.id, line!.id, after!.id, queued!.id, next!.id]);
        showsAsSaved(null, agent.id);
      } finally {
        undo();
      }
      await free(agent.id);
      expect(replies(agent.id).filter((message) => message.error === FOLLOW_UP_FAILED)).toHaveLength(1);
    }, 30_000);

    test(`${when}, with nothing waiting behind it: the question is cancelled and the agent is free`, async () => {
      const { agent, log, release } = await heldAsk(`Alone ${when}`, 'ASK', false);
      const undo = fault(agent.id, () => true);
      try {
        release();
        await until(() => answered(log));
        expect(answered(log)).toEqual({ outcome: 'cancelled' });
        const [, line, after] = await idle(agent.id, 3);
        expect(line).toMatchObject({ status: 'error', error: FOLLOW_UP_FAILED });
        expect(after).toMatchObject({ status: 'done', text: 'permission=cancelled' });
        showsAsSaved(null, agent.id);
      } finally {
        undo();
      }
      await free(agent.id);
    }, 30_000);
  }

  test('with nothing able to be saved, open chats still see the line', async () => {
    const { agent, log, queued, release } = await heldAsk('Unsaved');
    const { store } = app.core;
    const add = store.addMessage.bind(store);
    // Every row of this agent's fails until the line has been told.
    const told = () => app.events.find((event) => event.type === 'message.upsert' && (event.data as Message).agentId === agent.id && (event.data as Message).error === FOLLOW_UP_FAILED);
    store.addMessage = (input) => {
      if (input.agentId === agent.id && input.role === 'agent' && !told()) throw new Error('Disk full.');
      return add(input);
    };
    try {
      release();
      await until(() => told());
      await until(() => answered(log));
      const [, after, next] = await idle(agent.id, 3);
      expect(after).toMatchObject({ status: 'done', text: 'permission=cancelled' });
      expect(next).toMatchObject({ status: 'done', text: ANSWER });
      expect(app.core.store.message(queued!.id)!.status).toBe('done');
    } finally {
      store.addMessage = add;
    }
    await free(agent.id);
  }, 30_000);

  test('a Kansei that cannot even look the agent up does not wait for the reply forever', async () => {
    const agent = await hermes('Lookup');
    await send(agent.id, 'First. REPLAY:agent-started-reply:0:600');
    await idle(agent.id, 1);
    const { store } = app.core;
    const find = store.agent.bind(store);
    const asked = Promise.withResolvers<void>();
    store.agent = (id) => {
      if (id === agent.id && new Error().stack?.includes('agentStarted')) { asked.resolve(); throw new Error('No read.'); }
      return find(id);
    };
    try {
      await asked.promise;
    } finally {
      store.agent = find;
    }
    const [, line] = await idle(agent.id, 2);
    expect(line).toMatchObject({ status: 'error', error: FOLLOW_UP_FAILED });
    // The line answers no message of the owner's: Retry would send one again.
    expect((await app.api('POST', `/api/messages/${line!.id}/retry`, {})).status).toBe(409);
    await free(agent.id);
  }, 30_000);

  test('Stop cancels a question that waits for its reply to open, and the queue goes on', async () => {
    for (const [kind, words] of [['ASK', null], ['BOTH', 'On its own.']] as const) {
      const { agent, log, queued, release } = await heldAsk(`Stopped ${kind}`, kind);
      try {
        expect((await (await app.api('POST', `/api/agents/${agent.id}/stop`, {})).json()).stopped).toBe(true);
        // At once, while Kansei still saves.
        await until(() => answered(log));
        expect(answered(log)).toEqual({ outcome: 'cancelled' });
        expect(cancelled(log)).toBe(true);
      } finally {
        release();
      }
      const done = await idle(agent.id, words ? 4 : 3);
      expect(done.at(-1)).toMatchObject({ status: 'done', text: ANSWER });
      // Nothing in what it says next names the stopped turn, so it shows, as a reply of its own.
      expect(done.at(-2)).toMatchObject({ status: 'done', text: 'permission=cancelled' });
      // What it had written by then is kept, as for any stopped reply; with nothing written, no reply is.
      if (words) expect(done[1]).toMatchObject({ status: 'stopped', text: words });
      expect(replies(agent.id)).toHaveLength(words ? 4 : 3);
      expect(app.core.store.message(queued!.id)!.status).toBe('done');
      await free(agent.id);
    }
  }, 40_000);

  test('Stop ends an agent\'s own reply whose question is open', async () => {
    const agent = await hermes('Stops');
    await send(agent.id, 'TOGETHER-ASK');
    const open = () => app.core.runs.liveMessage(agent.id)?.parts.some((part) => part.type === 'prompt' && part.state === 'open');
    await until(open);
    expect(app.core.runs.stop(agent.id)).toBe(true);
    const [, own, after] = await idle(agent.id, 3);
    expect(own).toMatchObject({ status: 'stopped', text: '' });
    expect(after).toMatchObject({ status: 'done', text: 'permission=deny' });
    await free(agent.id);
  }, 30_000);
});

describe('a saved session\'s history, its loading and what comes after, in one write (QA on 848a008)', () => {
  for (const [kind, words] of [['TEXT', 'After the load.'], ['ASK', 'permission=allow_once'], ['BOTH', 'After the load. permission=allow_once']] as const) {
    test(`${kind}: only what comes after the loading shows`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'kansei-test-'));
      const first = await createTestApp({}, { home });
      const { agent } = await (await first.api('POST', '/api/agents', {
        name: 'Agent A', kind: 'acp', config: { command: `FAKE_ACP_HERMES=steer FAKE_ACP_TOGETHER_LOAD=${kind} bun ${FAKE_ACP}` },
      })).json() as { agent: { id: string } };
      await first.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Hello' });
      await until(() => first.core.store.messages(agent.id, 10).some((message) => message.role === 'agent' && message.status === 'done') && !first.core.runs.isBusy(agent.id));
      first.core.stop();

      const second = await createTestApp({}, { home });
      try {
        if (kind !== 'TEXT') {
          const { live, prompt } = await until(() => {
            const live = second.core.runs.liveMessage(agent.id);
            const prompt = live?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open');
            return live && prompt ? { live, prompt } : null;
          });
          await Bun.sleep(startedTurnTiming.quietMs + 300);
          expect((await second.api('POST', `/api/messages/${live.id}/prompts/${prompt.id}`, { answers: { decision: { options: ['allow_once'] } } })).status).toBe(200);
        }
        const all = await until(() => {
          const messages = second.core.store.messages(agent.id, 10);
          return messages.length === 3 && !second.core.runs.isBusy(agent.id) ? messages : null;
        }, 15_000);
        expect(all.map((message) => message.role)).toEqual(['user', 'agent', 'agent']);
        expect(all[2]).toMatchObject({ status: 'done', text: words });
        expect(all.map((message) => message.text).join('\n')).not.toContain('REPLAYED HISTORY');
      } finally {
        second.close();
      }
    }, 30_000);
  }
});

test('in its own turn an agent may look at the Workspace, as in any turn but the one it writes its handoff notes in', async () => {
  const agent = await hermes('Looker');
  app.core.setLook(agent.id, 'workspace');
  const { looks } = app.core;
  const look = looks.look.bind(looks);
  looks.look = (async () => ({ space: 'main', path: '/', width: 800, height: 600, description: 'The Workspace.', png: Buffer.from('png') })) as unknown as typeof looks.look;
  try {
    await send(agent.id, 'TOGETHER-ASK');
    await until(() => app.core.runs.isAsking(agent.id));
    const ownId = app.core.runs.liveMessage(agent.id)!.id;
    const token = app.core.mcpUrl(app.core.store.agent(agent.id)!).split('/').at(-1)!;
    const { result } = await app.mcp(token, 'tools/call', { name: 'look_at_workspace', arguments: {} });
    expect(result.isError ?? false).toBe(false);
    expect(app.core.runs.stop(agent.id)).toBe(true);
    const [answer, own] = await idle(agent.id, 2);
    // The step is in the agent's own reply.
    expect(own).toMatchObject({ id: ownId, activity: [{ label: 'Looked at the Workspace', detail: 'main space, 800×600' }] });
    expect(answer!.activity.some((step) => step.label === 'Looked at the Workspace')).toBe(false);
  } finally {
    looks.look = look;
  }
  let seen = null as boolean | null;
  const acp = app.core.runs.adapters.acp!;
  app.core.runs.adapters.acp = (async () => { seen = app.core.runs.isHandingOff(agent.id); throw new Error('No notes.'); }) as typeof acp;
  try {
    app.core.runs.newSession(agent.id, true);
    await until(() => !app.core.runs.isBusy(agent.id));
  } finally {
    app.core.runs.adapters.acp = acp;
  }
  expect(seen).toBe(true);
}, 30_000);

test('what the agent changes in its own turn shows on the Workspace page when that turn ends', async () => {
  const agent = await hermes('Editor');
  const told = () => app.events.filter((event) => event.type === 'workspace.changed').map((event) => event.data as { paths: string[] }).filter(({ paths }) => paths.includes('later.js'));
  // Another agent at work, which is not writing, does not hold it back any longer.
  const other = await hermes('Searcher');
  await send(other.id, 'STEPS[{"grep":8000}]STEPS');
  await send(agent.id, 'Build it in the background. LATER-EDIT:later.js:1500');
  await until(() => replies(agent.id).length === 2);
  await until(() => app.core.workspace.lastChange().held?.includes('later.js'));
  expect(app.core.runs.isBusy(agent.id)).toBe(true);
  expect(told()).toEqual([]);
  const [, own] = await idle(agent.id, 2);
  expect(own!.text).toBe('edited later');
  expect(own!.commit).not.toBeNull();
  await until(() => told().length === 1, 3000);
  expect(app.core.runs.isBusy(other.id)).toBe(true);
}, 30_000);

test('after a restart Kansei reconnects to the saved session: its history is not shown again, and a reply it starts then is', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kansei-test-'));
  const first = await createTestApp({}, { home });
  const { agent } = await (await first.api('POST', '/api/agents', {
    name: 'Agent A', kind: 'acp', config: { command: `FAKE_ACP_HERMES=steer FAKE_ACP_AFTER_LOAD=agent-started-reply bun ${FAKE_ACP}` },
  })).json() as { agent: { id: string } };
  await first.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Hello' });
  await until(() => first.core.store.messages(agent.id, 10).some((message) => message.role === 'agent' && message.status === 'done') && !first.core.runs.isBusy(agent.id));
  first.core.stop();

  const second = await createTestApp({}, { home });
  try {
    const own = await until(() => second.core.store.messages(agent.id, 10).find((message) => message.role === 'agent' && message.status === 'done' && message.text.startsWith('Follow-up')), 15_000);
    expect(own.text).toBe('Follow-up: the background job finished and printed done.');
    const texts = second.core.store.messages(agent.id, 10).map((message) => message.text).join('\n');
    expect(texts).not.toContain('REPLAYED HISTORY');
  } finally {
    second.close();
  }
}, 30_000);
