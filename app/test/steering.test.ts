import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { createTestApp as createApp, until, type TestApp } from './helpers.ts';

/** The fake runtimes here run as "command" agents, which would not steer: these ones do. */
async function createTestApp() {
  const app = await createApp();
  app.core.steers = () => true;
  return app;
}

test('owner follow-ups steer the active turn and explicit or declined follow-ups stay queued', async () => {
  const app = await createTestApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    const offered: string[] = [];
    const reads: (() => void)[] = [];
    runs.adapters.command = async ({ prompt, setSteer, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        setSteer?.((text, _files, read) => {
          offered.push(text);
          if (text === 'Use blue') reads.push(read);
          return text === 'Use blue';
        });
        await release.promise;
        // The model reads what it took at its next step.
        for (const read of reads) read();
      }
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', {
      name: 'Steering test', kind: 'command', config: { command: 'true' },
    })).json();
    const send = async (text: string, queue = false) => {
      const response = await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue });
      expect(response.status).toBe(201);
    };
    await send('First task');
    await until(() => prompts.length === 1);
    await send('Use blue');
    await send('Separate task', true);
    await send('Turn already ended at runtime');
    expect(offered).toEqual(['Use blue', 'Turn already ended at runtime']);
    expect(prompts).toHaveLength(1);
    // What the running turn took waits to be read; what waits for a turn of its own says it is queued.
    const waiting = () => Object.fromEntries(store.messages(agent.id, 20).filter(({ role }) => role === 'user').map(({ text, status }) => [text, status]));
    await until(() => waiting()['Turn already ended at runtime'] === 'queued');
    expect(waiting()).toEqual({ 'First task': 'done', 'Use blue': 'unread', 'Separate task': 'queued', 'Turn already ended at runtime': 'queued' });
    // Ahead of a new message: the running turn and the two that get turns of their own, not what the turn took.
    expect(runs.turnsAhead(agent.id)).toBe(3);

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts.map((prompt) => prompt.split('\n\n').at(-1))).toEqual([
      'First task', 'Separate task', 'Turn already ended at runtime',
    ]);
    const messages = store.messages(agent.id, 20);
    expect(messages.every(({ status }) => status === 'done')).toBe(true);
    // The reply answers the message that steered it, so it goes below it. A message that waited sits just above its own reply.
    expect(messages.map(({ role, text }) => (role === 'user' ? text : 'reply'))).toEqual([
      'First task', 'Use blue', 'reply', 'Separate task', 'reply', 'Turn already ended at runtime', 'reply',
    ]);
    expect(messages.filter(({ role }) => role === 'agent')).toHaveLength(3);
  } finally {
    release.resolve();
    app.close();
  }
});

test('a steering message the agent reads moves above the rest of the reply, which answers it', async () => {
  const app = await createTestApp();
  const steered = Promise.withResolvers<() => void>();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    runs.adapters.command = async ({ setSteer, onText, onActivity }) => {
      onText('Starting on it.');
      onActivity({ label: 'Ran', detail: 'build' });
      setSteer?.((_text, _attachments, read) => {
        steered.resolve(read);
        return true;
      });
      await release.promise;
      onText('Blue it is.');
    };
    const { agent } = await (await app.api('POST', '/api/agents', {
      name: 'Reading test', kind: 'command', config: { command: 'true' },
    })).json();
    const send = async (text: string, queue = false) => {
      expect((await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue })).status).toBe(201);
    };
    await send('First task');
    await until(() => runs.liveMessage(agent.id)?.activity.length === 1);
    await send('Use blue');
    const read = await steered.promise;
    await send('Separate task', true);
    const chat = () => store.messages(agent.id, 20).map(({ role, text, status }) => `${role === 'agent' ? 'reply' : text}:${status}${role === 'agent' && text ? `:${text}` : ''}`);
    expect(chat()).toEqual(['First task:done', 'reply:streaming', 'Use blue:unread', 'Separate task:queued']);

    // The model reads it at its next step: what it wrote before stays a reply of its own, and it goes on below the message.
    read();
    expect(chat()).toEqual(['First task:done', 'reply:done:Starting on it.', 'Use blue:done', 'reply:streaming', 'Separate task:queued']);
    expect(store.messages(agent.id, 20)[1]!.activity).toEqual([{ label: 'Ran', detail: 'build' }]);
    expect(runs.liveMessage(agent.id)).toMatchObject({ text: '', activity: [] });

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(chat().slice(0, 5)).toEqual(['First task:done', 'reply:done:Starting on it.', 'Use blue:done', 'reply:done:Blue it is.', 'Separate task:done']);
  } finally {
    release.resolve();
    app.close();
  }
});

test('the owner can cancel a queued message, and the agent skips it', async () => {
  const app = await createTestApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    runs.adapters.command = async ({ prompt, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) await release.promise;
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', {
      name: 'Cancel test', kind: 'command', config: { command: 'true' },
    })).json();
    const send = async (text: string) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue: true })).json()).message;
    const first = await send('First task');
    await until(() => runs.isBusy(agent.id) && !!runs.liveMessage(agent.id));
    const dropped = await send('Never mind this');
    await send('Keep this');
    expect(dropped.status).toBe('queued');

    // Only a message the agent has not picked up can be taken back.
    expect((await app.api('POST', `/api/messages/${first.id}/cancel`, {})).status).toBe(409);
    expect((await app.api('POST', `/api/messages/${dropped.id}/cancel`, {})).status).toBe(200);
    expect(store.message(dropped.id)).toBeNull();
    expect((await app.api('POST', `/api/messages/${dropped.id}/cancel`, {})).status).toBe(404);

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts.map((prompt) => prompt.split('\n\n').at(-1))).toEqual(['First task', 'Keep this']);
    expect(store.messages(agent.id, 20).map(({ role, text }) => (role === 'user' ? text : 'reply'))).toEqual(['First task', 'reply', 'Keep this', 'reply']);
  } finally {
    release.resolve();
    app.close();
  }
});

test('a queued message can be sent into the running turn now, and then gets no turn of its own', async () => {
  const app = await createTestApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    const steered: string[] = [];
    runs.adapters.command = async ({ prompt, setSteer, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        setSteer?.((text, _files, read) => { steered.push(text); read(); return true; });
        await release.promise;
      }
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Send now test', kind: 'command', config: { command: 'true' } })).json();
    const send = async (text: string) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue: true })).json()).message;
    await send('First task');
    await until(() => !!runs.liveMessage(agent.id));
    const queued = await send('Do this now');
    expect(runs.turnsAhead(agent.id)).toBe(2);

    expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(200);
    // It no longer stands ahead of a new message: only the running turn does.
    expect(runs.turnsAhead(agent.id)).toBe(1);
    expect(store.message(queued.id)!.status).toBe('done');
    expect(steered.at(-1)).toContain('Do this now');

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts).toHaveLength(1);
  } finally {
    release.resolve();
    app.close();
  }
});

test('the server says when a running turn can take a queued message now, and refuses send now otherwise', async () => {
  const app = await createTestApp();
  const starting = Promise.withResolvers<{ open(files: boolean): void; close(): void }>();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    let accept = true;
    runs.adapters.command = async ({ setSteer, onText }) => {
      const steer = (_text: string, _files: unknown[], read: () => void) => { if (accept) read(); return accept; };
      starting.resolve({ open: (files) => setSteer?.(steer, { files }), close: () => setSteer?.(null) });
      await release.promise;
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Capability test', kind: 'command', config: { command: 'true' } })).json();
    const shown = async () => ((await (await app.api('GET', '/api/state')).json()).agents as { id: string; sendNow: string }[]).find(({ id }) => id === agent.id)!.sendNow;
    /** What the agent list was last told, as each client hears it. */
    const announced = () => app.events.filter((event) => event.type === 'agent.upsert' && (event.data as { id: string }).id === agent.id).at(-1)?.data as { sendNow: string } | undefined;
    const sendNow = (id: string) => app.api('POST', `/api/messages/${id}/send-now`, {});
    const queue = async (text: string, attachments: string[] = []) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, attachments, queue: true })).json()).message;
    expect(agent.sendNow).toBe('none');

    await queue('First task');
    const runtime = await starting.promise;
    // Working, but its runtime has not said it takes input yet: nothing can be sent now.
    const early = await queue('Early');
    expect(await shown()).toBe('none');
    const refused = await sendNow(early.id);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain('cannot take a message at this point');
    expect(store.message(early.id)!.status).toBe('queued');

    // A runtime that takes text only: a message with files waits for its own turn.
    runtime.open(false);
    expect(await shown()).toBe('text');
    expect(announced()?.sendNow).toBe('text');
    const { attachment } = await (await app.upload(agent.id, 'note.txt', 'hello', 'text/plain')).json();
    const withFile = await queue('With a file', [attachment.id]);
    const fileRefused = await sendNow(withFile.id);
    expect(fileRefused.status).toBe(409);
    expect((await fileRefused.json()).error).toContain('takes only text');
    expect(store.message(withFile.id)!.status).toBe('queued');

    // One that takes files too.
    runtime.open(true);
    expect(await shown()).toBe('all');
    expect(announced()?.sendNow).toBe('all');
    expect((await sendNow(early.id)).status).toBe(200);
    expect(store.message(early.id)!.status).toBe('done');

    // The runtime stops taking input partway through the turn: "Send now" goes again.
    runtime.close();
    expect(await shown()).toBe('none');
    expect(announced()?.sendNow).toBe('none');
    expect((await sendNow(withFile.id)).status).toBe(409);

    // A runtime that says it takes input but turns a message down is not offered it again this turn.
    runtime.open(true);
    accept = false;
    const turnedDown = await queue('Turned down');
    const response = await sendNow(turnedDown.id);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('could not take the message now');
    expect(store.message(turnedDown.id)!.status).toBe('queued');
    expect(await shown()).toBe('none');
    expect(announced()?.sendNow).toBe('none');

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(await shown()).toBe('none');
  } finally {
    release.resolve();
    app.close();
  }
});

test('a message from another agent waiting in the queue cannot be edited or sent now, only removed', async () => {
  const app = await createTestApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    runs.adapters.command = async ({ setSteer, onText }) => { setSteer?.(() => true); await release.promise; onText('Done'); };
    const create = async (name: string) => (await (await app.api('POST', '/api/agents', { name, kind: 'command', config: { command: 'true' } })).json()).agent;
    const kit = await create('Agent A');
    const security = await create('Security');
    await app.api('POST', `/api/agents/${kit.id}/messages`, { text: 'First task' });
    await until(() => !!runs.liveMessage(kit.id));
    const { message: peer } = runs.send(kit.id, 'Please check the login form', store.agent(security.id)!);
    expect(peer.role).toBe('peer');
    expect(peer.status).toBe('queued');

    const edit = await app.api('POST', `/api/messages/${peer.id}/cancel`, { edit: true });
    expect(edit.status).toBe(409);
    expect((await edit.json()).error).toContain('cannot be edited');
    expect(store.message(peer.id)!.status).toBe('queued');
    expect((await app.api('POST', `/api/messages/${peer.id}/send-now`, {})).status).toBe(409);

    const removed = await app.api('POST', `/api/messages/${peer.id}/cancel`, {});
    expect(removed.status).toBe(200);
    expect(store.message(peer.id)).toBeNull();
  } finally {
    release.resolve();
    app.close();
  }
});

test('editing a queued message takes it back and keeps its files to send again', async () => {
  const app = await createTestApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    runs.adapters.command = async ({ onText }) => { await release.promise; onText('Done'); };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Edit test', kind: 'command', config: { command: 'true' } })).json();
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
    await until(() => !!runs.liveMessage(agent.id));
    const { attachment } = await (await app.upload(agent.id, 'note.txt', 'hello', 'text/plain')).json();
    const queued = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'With a file', attachments: [attachment.id], queue: true })).json()).message;

    const response = await app.api('POST', `/api/messages/${queued.id}/cancel`, { edit: true });
    expect(response.status).toBe(200);
    const { message } = await response.json();
    expect(message.text).toBe('With a file');
    expect(message.attachments.map((file: { id: string }) => file.id)).toEqual([attachment.id]);
    expect(store.message(queued.id)).toBeNull();
    // The file is unsent again, so it can go with the edited message.
    const again = await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Edited', attachments: [attachment.id], queue: true });
    expect(again.status).toBe(201);
  } finally {
    release.resolve();
    app.close();
  }
});

test('a message sent while the runtime is still starting goes into the turn once it can take input', async () => {
  const app = await createTestApp();
  const started = Promise.withResolvers<() => void>();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    const steered: string[] = [];
    runs.adapters.command = async ({ prompt, setSteer, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        // Still starting: no way to steer yet.
        await new Promise<void>((resolve) => started.resolve(resolve));
        setSteer?.((text, _files, read) => { steered.push(text); read(); return true; });
        await release.promise;
      }
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Starting test', kind: 'command', config: { command: 'true' } })).json();
    const send = async (text: string, queue = false) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue })).json()).message;
    await send('First task');
    const ready = await started.promise;
    const early = await send('Use blue');
    const queued = await send('Do this too', true);
    expect(early.status).toBe('unread');
    // A queued message cannot be sent now until the runtime takes input: the owner is not shown "Send now" yet.
    expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(409);
    expect(store.message(queued.id)!.status).toBe('queued');
    expect(steered).toEqual([]);

    ready();
    await until(() => steered.length === 1);
    expect(steered[0]).toContain('Use blue');
    expect(store.message(early.id)!.status).toBe('done');
    // Now it can.
    expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(200);
    expect(steered[1]).toContain('Do this too');
    expect(store.message(queued.id)!.status).toBe('done');

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts).toHaveLength(1);
  } finally {
    release.resolve();
    app.close();
  }
});

test('a message sent after the runtime stopped taking input gets the next turn', async () => {
  const app = await createTestApp();
  const ending = Promise.withResolvers<() => void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    runs.adapters.command = async ({ prompt, setSteer, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        setSteer?.(() => true);
        onText('Done');
        // The runtime's turn is over, but Kansei is still finishing it.
        setSteer?.(null);
        await new Promise<void>((resolve) => ending.resolve(resolve));
      }
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Ending test', kind: 'command', config: { command: 'true' } })).json();
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
    const end = await ending.promise;
    const late = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Use blue' })).json()).message;
    expect(late.status).toBe('unread');

    end();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts.map((prompt) => prompt.split('\n\n').at(-1))).toEqual(['First task', 'Use blue']);
    expect(store.message(late.id)!.status).toBe('done');
  } finally {
    app.close();
  }
});

test('an agent whose runtime cannot steer queues what is sent while it works, and offers no send now', async () => {
  const app = await createApp();
  const release = Promise.withResolvers<void>();
  try {
    const { runs, store } = app.core;
    const prompts: string[] = [];
    runs.adapters.command = async ({ prompt, onText }) => {
      prompts.push(prompt);
      if (prompts.length === 1) await release.promise;
      onText('Done');
    };
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Plain test', kind: 'command', config: { command: 'true' } })).json();
    expect(agent.steers).toBe(false);
    expect(agent.sendNow).toBe('none');
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
    await until(() => !!runs.liveMessage(agent.id));
    const next = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Next task' })).json()).message;
    expect(next.status).toBe('queued');
    expect((await app.api('POST', `/api/messages/${next.id}/send-now`, {})).status).toBe(409);
    expect(store.message(next.id)!.status).toBe('queued');

    release.resolve();
    await until(() => !runs.isBusy(agent.id));
    expect(prompts).toHaveLength(2);
  } finally {
    release.resolve();
    app.close();
  }
});

describe('a follow-up the agent never confirms reading', () => {
  /** A runtime that takes input into its turn but never says its model read it, and ends its turn on `release`. */
  function silentRuntime(app: TestApp, release: Promise<void>) {
    const prompts: string[] = [];
    app.core.runs.adapters.command = async ({ prompt, setSteer, onText, signal }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        setSteer?.(() => true);
        await Promise.race([release, new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))]);
      }
      onText('Done');
    };
    return prompts;
  }
  async function sentNowAndUnread(app: TestApp) {
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
    await until(() => !!app.core.runs.liveMessage(agent.id));
    const queued = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Change of plan', queue: true })).json()).message;
    expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(200);
    expect(app.core.store.message(queued.id)!.status).toBe('unread');
    return { agent, queued };
  }

  test('is not delivered when the CLI ends its turn without confirming, and the owner can send it again', async () => {
    const app = await createTestApp();
    const release = Promise.withResolvers<void>();
    try {
      const prompts = silentRuntime(app, release.promise);
      const { agent, queued } = await sentNowAndUnread(app);
      release.resolve();
      await until(() => !app.core.runs.isBusy(agent.id));
      const after = app.core.store.message(queued.id)!;
      expect(after.status).toBe('error');
      expect(after.error).toBe('Not delivered: Agent A ended its turn without confirming it read this.');
      expect(prompts).toHaveLength(1);

      const resent = await app.api('POST', `/api/messages/${queued.id}/resend`, {});
      expect(resent.status).toBe(200);
      await until(() => prompts.length === 2 && !app.core.runs.isBusy(agent.id));
      expect(prompts[1]).toContain('Change of plan');
      const messages = app.core.store.messages(agent.id, 20);
      expect(messages.find(({ id }) => id === queued.id)).toMatchObject({ status: 'done', error: null });
      // It went to the end of the chat, with its own reply below it.
      expect(messages.map(({ role, text }) => (role === 'user' ? text : 'reply'))).toEqual(['First task', 'reply', 'Change of plan', 'reply']);
      // Only once.
      expect((await app.api('POST', `/api/messages/${queued.id}/resend`, {})).status).toBe(409);
    } finally {
      release.resolve();
      app.close();
    }
  });

  test('is not delivered when the owner stops the turn first', async () => {
    const app = await createTestApp();
    const release = Promise.withResolvers<void>();
    try {
      silentRuntime(app, release.promise);
      const { agent, queued } = await sentNowAndUnread(app);
      await app.api('POST', `/api/agents/${agent.id}/stop`, {});
      await until(() => !app.core.runs.isBusy(agent.id));
      expect(app.core.store.message(queued.id)).toMatchObject({ status: 'error', error: 'Not delivered: Agent A was stopped before it confirmed reading this.' });
    } finally {
      release.resolve();
      app.close();
    }
  });

  test('is not delivered after Kansei restarts, and the owner can send it again', async () => {
    const first = await createTestApp();
    const release = Promise.withResolvers<void>();
    const home = mkdtempSync(join(tmpdir(), 'kansei-restart-'));
    try {
      silentRuntime(first, release.promise);
      const { agent, queued } = await sentNowAndUnread(first);
      // Kansei dies mid-turn: the data folder is as it was at that moment.
      first.core.store.db.exec('pragma wal_checkpoint(truncate)');
      cpSync(first.core.config.home, home, { recursive: true });
    } finally {
      release.resolve();
      first.close();
    }
    const app = await createApp({}, { home });
    app.core.steers = () => true;
    try {
      const [queued] = app.core.store.messages(app.core.store.agents()[0]!.id, 20).filter(({ text }) => text === 'Change of plan');
      expect(queued).toMatchObject({ status: 'error', error: 'Not delivered: Kansei stopped before the agent confirmed reading this.' });
      const prompts: string[] = [];
      app.core.runs.adapters.command = async ({ prompt, onText }) => { prompts.push(prompt); onText('Done'); };
      expect((await app.api('POST', `/api/messages/${queued!.id}/resend`, {})).status).toBe(200);
      await until(() => prompts.length === 1 && !app.core.runs.isBusy(queued!.agentId));
      expect(prompts[0]).toContain('Change of plan');
      expect(app.core.store.message(queued!.id)).toMatchObject({ status: 'done', error: null });
    } finally {
      app.close();
    }
  });

  test('a queued message that a restart left behind is not delivered either, and can be sent again', async () => {
    const first = await createTestApp();
    const release = Promise.withResolvers<void>();
    const home = mkdtempSync(join(tmpdir(), 'kansei-restart-'));
    try {
      silentRuntime(first, release.promise);
      const { agent } = await (await first.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
      await first.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
      await until(() => !!first.core.runs.liveMessage(agent.id));
      await first.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Next task', queue: true });
      first.core.store.db.exec('pragma wal_checkpoint(truncate)');
      cpSync(first.core.config.home, home, { recursive: true });
    } finally {
      release.resolve();
      first.close();
    }
    const app = await createApp({}, { home });
    try {
      const [next] = app.core.store.messages(app.core.store.agents()[0]!.id, 20).filter(({ text }) => text === 'Next task');
      expect(next).toMatchObject({ status: 'error', error: 'Not delivered: Kansei stopped before the agent picked this up.' });
      expect((await app.api('POST', `/api/messages/${next!.id}/resend`, {})).status).toBe(200);
    } finally {
      app.close();
    }
  });
});

describe('a message is delivered at most once', () => {
  /**
   * A runtime whose turns each hold until the test ends them. Steering is taken into every turn; `acknowledge` says
   * whether its model then confirms reading it. Every delivery of a message's text is counted: as a turn's prompt, or
   * as input steered into a turn.
   */
  function countingRuntime(app: TestApp) {
    const deliveries: { how: 'turn' | 'steer'; text: string }[] = [];
    const ends: (() => void)[] = [];
    const runtime = { acknowledge: false, deliveries, end: () => ends.shift()?.() };
    app.core.runs.adapters.command = async ({ prompt, setSteer, onText, signal }) => {
      deliveries.push({ how: 'turn', text: prompt });
      setSteer?.((text, _files, read) => {
        deliveries.push({ how: 'steer', text });
        if (runtime.acknowledge) read();
        return true;
      });
      await new Promise<void>((resolve) => { ends.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }); });
      onText('Done');
    };
    return runtime;
  }
  const count = (runtime: { deliveries: { text: string }[] }, text: string) => runtime.deliveries.filter((delivery) => delivery.text.includes(text)).length;

  test('Resend while the agent works, then Send now: the CLI gets the message once', async () => {
    const app = await createTestApp();
    const runtime = countingRuntime(app);
    try {
      const { runs, store } = app.core;
      const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
      const post = async (text: string, queue = true) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue })).json()).message;
      await post('First task', false);
      await until(() => runs.sendNowFor(store.agent(agent.id)!) === 'all');
      // Sent into the first turn, which ends without confirming it: not delivered.
      const message = await post('Change of plan');
      expect((await app.api('POST', `/api/messages/${message.id}/send-now`, {})).status).toBe(200);
      runtime.end();
      await until(() => store.message(message.id)!.status === 'error' && !runs.isBusy(agent.id));

      // Another turn is under way when the owner sends it again, then sends it into that turn now.
      runtime.acknowledge = true;
      await post('Second task', false);
      await until(() => runs.sendNowFor(store.agent(agent.id)!) === 'all');
      const before = count(runtime, 'Change of plan');
      expect((await app.api('POST', `/api/messages/${message.id}/resend`, {})).status).toBe(200);
      expect(store.message(message.id)!.status).toBe('queued');
      expect(runs.turnsAhead(agent.id)).toBe(2);
      expect((await app.api('POST', `/api/messages/${message.id}/send-now`, {})).status).toBe(200);
      expect(store.message(message.id)!.status).toBe('done');
      expect(runs.turnsAhead(agent.id)).toBe(1);
      // End this turn, and any turn that follows it, until the agent is idle.
      await until(() => { runtime.end(); return !runs.isBusy(agent.id); });
      await Bun.sleep(100);
      expect(count(runtime, 'Change of plan') - before).toBe(1);
      expect(runtime.deliveries.filter(({ how, text }) => how === 'turn' && text.includes('Change of plan'))).toHaveLength(0);
    } finally {
      for (let i = 0; i < 5; i++) runtime.end();
      app.close();
    }
  });

  test('Resend before the turn that lost the message has finished: one delivery, by the Resend', async () => {
    const app = await createTestApp();
    const runtime = countingRuntime(app);
    try {
      const { runs, store } = app.core;
      const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
      const post = async (text: string, queue = true) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, queue })).json()).message;
      await post('First task', false);
      await until(() => runs.sendNowFor(store.agent(agent.id)!) === 'all');
      const message = await post('Change of plan');
      expect((await app.api('POST', `/api/messages/${message.id}/send-now`, {})).status).toBe(200);
      const before = count(runtime, 'Change of plan');
      // The turn ends; the owner sends the message again as soon as it says it was not delivered, before Kansei has
      // finished with that turn (and so before the message's first place in the queue comes up).
      runtime.end();
      await until(() => store.message(message.id)!.status === 'error');
      expect((await app.api('POST', `/api/messages/${message.id}/resend`, {})).status).toBe(200);
      await until(() => count(runtime, 'Change of plan') > before);
      runtime.end();
      await until(() => !runs.isBusy(agent.id));
      await Bun.sleep(100);
      expect(count(runtime, 'Change of plan') - before).toBe(1);
      expect(store.message(message.id)!.status).toBe('done');
    } finally {
      for (let i = 0; i < 5; i++) runtime.end();
      app.close();
    }
  });

  test('a message sent while Kansei is still saving a finished turn gets a turn of its own', async () => {
    const app = await createTestApp();
    const saving = Promise.withResolvers<void>();
    const prompts: string[] = [];
    try {
      const { runs, store, workspace } = app.core;
      runs.adapters.command = async ({ prompt, setSteer, onText }) => { prompts.push(prompt); setSteer?.(() => true); onText('Done'); };
      // Kansei saves the Workspace after the runtime is done with the turn: hold it there.
      const commit = workspace.commit.bind(workspace);
      let held = false;
      workspace.commit = async (...args) => { if (!held) { held = true; await saving.promise; } return commit(...args); };
      const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
      await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
      await until(() => held);
      // Nothing can be sent into the finished turn any more.
      expect(runs.sendNowFor(store.agent(agent.id)!)).toBe('none');
      const late = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Late follow-up' })).json()).message;
      expect(late.status).toBe('queued');
      saving.resolve();
      await until(() => prompts.length === 2 && !runs.isBusy(agent.id));
      expect(prompts[1]).toContain('Late follow-up');
      expect(store.message(late.id)!.status).toBe('done');
    } finally {
      saving.resolve();
      app.close();
    }
  });

  test('Send now that the runtime turns down leaves one delivery, in a turn of its own', async () => {
    const app = await createTestApp();
    const deliveries: string[] = [];
    const ends: (() => void)[] = [];
    try {
      const { runs, store } = app.core;
      runs.adapters.command = async ({ prompt, setSteer, onText }) => {
        deliveries.push(prompt);
        setSteer?.((text) => { deliveries.push(text); return false; });
        await new Promise<void>((resolve) => ends.push(resolve));
        onText('Done');
      };
      const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'command', config: { command: 'true' } })).json();
      await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'First task' });
      await until(() => runs.sendNowFor(store.agent(agent.id)!) === 'all');
      const message = (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Change of plan', queue: true })).json()).message;
      expect((await app.api('POST', `/api/messages/${message.id}/send-now`, {})).status).toBe(409);
      ends.shift()!();
      await until(() => ends.length === 1);
      ends.shift()!();
      await until(() => !runs.isBusy(agent.id));
      // One offer the runtime refused, then its own turn: delivered once.
      expect(deliveries.filter((text) => text.includes('Change of plan'))).toHaveLength(2);
      expect(store.message(message.id)!.status).toBe('done');
    } finally {
      for (const end of ends) end();
      app.close();
    }
  });
});

describe('Hermes over ACP', () => {
  const FAKE_ACP = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
  /** A Hermes agent (the fake ACP agent, saying it is Hermes) whose turn holds until it is steered or stopped. */
  async function hermes(mode: 'steer' | 'refuse' | 'nosteer') {
    const app = await createTestApp();
    const { agent } = await (await app.api('POST', '/api/agents', { name: 'Agent A', kind: 'acp', config: { command: `FAKE_ACP_HERMES=${mode} bun ${FAKE_ACP}` } })).json();
    const sendNow = async () => ((await (await app.api('GET', '/api/state')).json()).agents as { id: string; sendNow: string }[]).find(({ id }) => id === agent.id)!.sendNow;
    const queue = async (text: string, attachments: string[] = []) => (await (await app.api('POST', `/api/agents/${agent.id}/messages`, { text, attachments, queue: true })).json()).message;
    const replies = () => app.core.store.messages(agent.id, 20).filter(({ role }) => role === 'agent');
    await queue('HOLD-FOR-STEER');
    await until(() => app.core.runs.liveMessage(agent.id)?.activity.length);
    return { app, agent, sendNow, queue, replies };
  }

  test('offers send now for text once its turn has started, and the steer reaches the turn', async () => {
    const { app, agent, sendNow, queue, replies } = await hermes('steer');
    try {
      expect(await until(async () => (await sendNow()) === 'text')).toBe(true);
      const { attachment } = await (await app.upload(agent.id, 'note.txt', 'hello', 'text/plain')).json();
      const withFile = await queue('With a file', [attachment.id]);
      expect((await app.api('POST', `/api/messages/${withFile.id}/send-now`, {})).status).toBe(409);
      const queued = await queue('Change of plan');
      expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(200);
      await until(() => !app.core.runs.isBusy(agent.id), 15_000);
      expect(replies().map(({ text }) => text).join(' ')).toContain('steered=true');
      expect(await sendNow()).toBe('none');
    } finally {
      app.close();
    }
  });

  test('stops offering send now for the turn once Hermes refuses a steer', async () => {
    const { app, agent, sendNow, queue } = await hermes('refuse');
    try {
      await until(async () => (await sendNow()) === 'text');
      const queued = await queue('Change of plan');
      const response = await app.api('POST', `/api/messages/${queued.id}/send-now`, {});
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('Agent A could not take the message now. It stays queued and goes as soon as Agent A finishes.');
      expect(app.core.store.message(queued.id)!.status).toBe('queued');
      expect(await sendNow()).toBe('none');
    } finally {
      await app.api('POST', `/api/agents/${agent.id}/stop`, {});
      app.close();
    }
  });

  test('never offers send now when Hermes does not take /steer', async () => {
    const { app, agent, sendNow, queue } = await hermes('nosteer');
    try {
      await Bun.sleep(200);
      expect(await sendNow()).toBe('none');
      const queued = await queue('Change of plan');
      expect((await app.api('POST', `/api/messages/${queued.id}/send-now`, {})).status).toBe(409);
      expect(app.core.store.message(queued.id)!.status).toBe('queued');
    } finally {
      await app.api('POST', `/api/agents/${agent.id}/stop`, {});
      app.close();
    }
  });
});
