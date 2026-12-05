import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { RunInput } from '../src/server/adapters/types.ts';
import { PRESENCE_MS, previewOf, type ApnsReply } from '../src/server/push.ts';
import type { Message, Notice, PromptPart, PublicAgent, PushResult, PushStatus } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

interface Sent { host: string; token: string; headers: Record<string, string>; payload: { aps: { alert: { title: string; body: string }; 'thread-id'?: string }; kansei: Record<string, string> } }

let app: TestApp;
let sent: Sent[];
/** What the stand-in for APNs answers, by host and token. Anything else is delivered. */
let refusals: Record<string, ApnsReply>;
let keyPair: CryptoKeyPair;
let pem: string;

const TOKEN = 'ab'.repeat(32);
const phone = { id: 'phone-1', name: 'iPhone', token: TOKEN, environment: 'sandbox', topic: 'com.usekansei.kansei', tag: 'env-1' };
const KEY = { keyId: 'ABCDE12345', teamId: 'TEAM123456' };

beforeEach(async () => {
  app = await createTestApp();
  sent = [];
  refusals = {};
  app.core.push.transport = async (host, token, headers, body) => {
    const refusal = refusals[`${host}:${token}`];
    if (refusal) return refusal;
    sent.push({ host, token, headers, payload: JSON.parse(body) as Sent['payload'] });
    return { status: 200, reason: '' };
  };
  keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');
  pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`;
});
afterEach(() => app.close());

const status = async () => await (await app.api('GET', '/api/push')).json() as PushStatus;
const saveKey = () => app.api('PUT', '/api/push/key', { ...KEY, key: pem });
/** The key check is a notification to a device that does not exist; the fake APNs answers it as the real one does. */
const setUp = async () => {
  refusals[`sandbox:${'0'.repeat(64)}`] = { status: 400, reason: 'BadDeviceToken' };
  expect((await saveKey()).status).toBe(200);
  expect((await app.api('POST', '/api/push/devices', phone)).status).toBe(200);
};
const create = async (name: string, turn: (input: RunInput) => Promise<void>): Promise<PublicAgent> => {
  const agent = ((await (await app.api('POST', '/api/agents', { name, kind: 'command', config: { command: 'cat' } })).json()) as { agent: PublicAgent }).agent;
  app.core.runs.adapters.command = (input) => turn(input);
  return agent;
};
const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
const settled = (id: string) => until(async () => {
  const reply = (await messagesOf(id)).filter((message) => message.role === 'agent').at(-1);
  return reply && reply.status !== 'streaming' && !app.core.runs.isBusy(id) ? reply : null;
});
const say = (id: string, text = 'go') => app.api('POST', `/api/agents/${id}/messages`, { text });

describe('the APNs key', () => {
  test('is checked with Apple, saved without being shown again, and signs each notification', async () => {
    expect(await status()).toEqual({ key: null, previews: true, devices: [], lastError: null });
    expect((await app.api('PUT', '/api/push/key', { ...KEY, key: 'not a key' })).status).toBe(400);
    expect((await app.api('PUT', '/api/push/key', { keyId: 'short', teamId: KEY.teamId, key: pem })).status).toBe(400);

    // Apple refuses a key it does not know for this team.
    refusals[`sandbox:${'0'.repeat(64)}`] = { status: 403, reason: 'InvalidProviderToken' };
    const refused = await saveKey();
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toContain('Key ID');
    expect((await status()).key).toBeNull();

    await setUp();
    const saved = await status();
    expect(saved.key).toEqual(KEY);
    expect(JSON.stringify(saved)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(await (await app.api('GET', '/api/state')).json())).not.toContain('PRIVATE KEY');

    const result = await (await app.api('POST', '/api/push/test', {})).json() as { results: PushResult[] };
    expect(result.results).toEqual([{ device: 'iPhone', ok: true, detail: 'Sent.' }]);
    const { headers, payload, host, token } = sent.at(-1)!;
    expect({ host, token }).toEqual({ host: 'sandbox', token: TOKEN });
    expect(headers).toMatchObject({ 'apns-topic': 'com.usekansei.kansei', 'apns-push-type': 'alert' });
    expect(payload).toMatchObject({ aps: { alert: { title: 'Kansei' } }, kansei: { kind: 'test', env: 'env-1' } });
    // The provider token is a JWT that Apple can check against the key's public half.
    const [head, claims, signature] = headers.authorization!.replace(/^bearer /, '').split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'ES256', kid: KEY.keyId });
    expect((JSON.parse(Buffer.from(claims, 'base64url').toString()) as { iss: string }).iss).toBe(KEY.teamId);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${claims}`))).toBe(true);

    expect((await app.api('DELETE', '/api/push/key')).status).toBe(200);
    expect((await status()).key).toBeNull();
    expect((await app.api('POST', '/api/push/test', {})).status).toBe(409);
  });

  test('can only be set on the Mac Kansei runs on', async () => {
    const outside = { host: 'my-mac.example.ts.net:8800', origin: 'https://my-mac.example.ts.net:8800' };
    await app.api('PUT', '/api/network', { publicUrl: outside.origin, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    expect((await app.api('PUT', '/api/push/key', { ...KEY, key: pem }, outside)).status).toBe(403);
    expect((await app.api('DELETE', '/api/push/key', undefined, outside)).status).toBe(403);
    // A phone on the tailnet still registers itself and reads the status.
    expect((await app.api('POST', '/api/push/devices', phone, outside)).status).toBe(200);
    expect((await (await app.api('GET', '/api/push', undefined, outside)).json() as PushStatus).devices).toMatchObject([{ id: 'phone-1', name: 'iPhone' }]);
  });
});

describe('devices', () => {
  test('register, register again under the same id, and leave', async () => {
    expect((await app.api('POST', '/api/push/devices', { ...phone, token: 'xyz' })).status).toBe(400);
    await app.api('POST', '/api/push/devices', phone);
    await app.api('POST', '/api/push/devices', { ...phone, name: 'Work iPhone' });
    // The same phone after the app was installed again: a new id, the same token.
    await app.api('POST', '/api/push/devices', { ...phone, id: 'phone-2', name: 'New iPhone' });
    expect((await status()).devices.map((device) => device.name)).toEqual(['New iPhone']);
    expect(app.events.some((event) => event.type === 'push')).toBe(true);
    expect((await (await app.api('DELETE', '/api/push/devices/phone-2')).json() as PushStatus).devices).toEqual([]);
  });

  test('a token on the other APNs host is found there, and one Apple no longer knows is forgotten', async () => {
    await setUp();
    refusals[`sandbox:${TOKEN}`] = { status: 400, reason: 'BadDeviceToken' };
    expect(((await (await app.api('POST', '/api/push/test', {})).json()) as { results: PushResult[] }).results[0]!.ok).toBe(true);
    expect(sent.at(-1)!.host).toBe('production');
    // Remembered: the next one goes straight there.
    delete refusals[`sandbox:${TOKEN}`];
    await app.api('POST', '/api/push/test', {});
    expect(sent.at(-1)!.host).toBe('production');

    refusals[`production:${TOKEN}`] = { status: 410, reason: 'Unregistered' };
    const gone = await (await app.api('POST', '/api/push/test', {})).json() as { results: PushResult[]; status: PushStatus };
    expect(gone.results[0]).toMatchObject({ ok: false });
    expect(gone.status.devices).toEqual([]);
    expect(gone.status.lastError).toContain('Open Kansei');
  });
});

describe('what is pushed', () => {
  test('a finished reply, as plain words, and a failed one', async () => {
    await setUp();
    const agent = await create('Scribe', async (input) => { input.onText('## Done\n\nI **added** the [clock](https://example.com) widget.\n\n```ts\nlet a = 1\n```'); });
    await say(agent.id);
    const reply = await settled(agent.id);
    const push = await until(() => sent.find((item) => item.payload.kansei.kind === 'reply'));
    expect(push.payload).toMatchObject({
      aps: { alert: { title: 'Scribe', body: 'Done I added the clock widget. let a = 1' }, 'thread-id': agent.id },
      kansei: { kind: 'reply', agent: agent.id, message: reply.id, env: 'env-1' },
    });
    expect(push.headers['apns-collapse-id']).toBe(reply.id);

    app.core.runs.adapters.command = async () => { throw new Error('The model is overloaded.'); };
    await say(agent.id);
    await settled(agent.id);
    expect((await until(() => sent.find((item) => item.payload.kansei.kind === 'error'))).payload.aps.alert.body).toBe('Reply failed: The model is overloaded.');
  });

  test('a question while the agent waits, then the reply in its place; a stopped turn says nothing', async () => {
    await setUp();
    const agent = await create('Asker', async (input) => {
      await input.ask({ kind: 'approval', source: 'runtime', title: 'Run `rm -rf build`', questions: [{ id: 'q', question: 'Allow?', options: [{ id: 'yes', label: 'Allow' }, { id: 'no', label: 'Deny' }] }] });
      input.onText('Removed.');
    });
    await say(agent.id);
    const question = await until(() => sent.find((item) => item.payload.kansei.kind === 'question'));
    expect(question.payload.aps.alert).toEqual({ title: 'Asker', body: 'Waiting for your decision' });
    // Nothing of what is asked, anywhere in what is sent.
    expect(JSON.stringify([question.payload, question.headers['apns-collapse-id']])).not.toContain('rm -rf');
    const reply = (await messagesOf(agent.id)).at(-1)!;
    const prompt = reply.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt')!;
    await app.api('POST', `/api/messages/${reply.id}/prompts/${prompt.id}`, { answers: { q: { options: ['yes'] } } });
    await settled(agent.id);
    const done = await until(() => sent.find((item) => item.payload.kansei.kind === 'reply'));
    expect(done.headers['apns-collapse-id']).toBe(question.headers['apns-collapse-id']!);

    sent.length = 0;
    app.core.runs.adapters.command = (input) => new Promise((resolve) => { input.signal.addEventListener('abort', () => resolve()); });
    await say(agent.id);
    await until(() => app.core.runs.liveMessage(agent.id));
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await settled(agent.id);
    expect(sent).toEqual([]);
  });

  test('nothing while the owner is using Kansei, and no words with previews off', async () => {
    await setUp();
    const agent = await create('Scribe', async (input) => { input.onText('The secret plan.'); });
    expect((await app.api('POST', '/api/presence', {})).status).toBe(200);
    await say(agent.id);
    await settled(agent.id);
    await Bun.sleep(50);
    expect(sent).toEqual([]);

    // The owner has gone: the last sign of them is older than a client's next one would be.
    const realNow = Date.now;
    Date.now = () => realNow() + PRESENCE_MS + 1;
    try {
      expect((await (await app.api('PATCH', '/api/push', { previews: false })).json() as PushStatus).previews).toBe(false);
      await say(agent.id);
      await settled(agent.id);
      expect((await until(() => sent.at(-1))).payload.aps.alert).toEqual({ title: 'Scribe', body: 'New reply' });
    } finally { Date.now = realNow; }
  });

  /** An agent that asks these prompts at once, and replies when the last is settled. */
  const asking = (name: string, ...requests: Parameters<RunInput['ask']>[0][]) => create(name, async (input) => { await Promise.all(requests.map((request) => input.ask(request))); input.onText('Done.'); });
  const approval = (title: string, code?: string) => ({ kind: 'approval' as const, source: 'runtime' as const, title, ...(code ? { code } : {}), questions: [{ id: 'decision', question: 'Allow?', options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] }] });
  const open = (id: string, count = 1) => until(async () => {
    const reply = (await messagesOf(id)).at(-1);
    const prompts = (reply?.parts ?? []).filter((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open');
    return reply && prompts.length === count ? { reply, prompts } : null;
  });
  const questions = () => sent.filter((item) => item.payload.kansei.kind === 'question');
  const notified = () => app.events.filter((event) => event.type === 'notify').map((event) => event.data as Notice).filter((notice) => notice.kind === 'question');

  test('no kind of request ever says what it asks, with previews on or off', async () => {
    await setUp();
    const secret = { kind: 'secret' as const, source: 'agent' as const, secret: 'BANK_TOKEN', title: 'Asker needs BANK_TOKEN', detail: 'PRIVATE', questions: [{ id: 'value', question: 'BANK_TOKEN', options: [], text: true, secret: true }] };
    const question = { kind: 'question' as const, source: 'agent' as const, title: 'PRIVATE question', detail: 'PRIVATE', questions: [{ id: 'q', question: 'PRIVATE', options: [{ id: 'o', label: 'PRIVATE' }] }] };
    const agent = await asking('Asker', approval('PRIVATE title', 'PRIVATE --command'), question, secret);
    for (const previews of [true, false]) {
      sent.length = 0;
      await app.api('PATCH', '/api/push', { previews });
      await say(agent.id);
      await open(agent.id, 3);
      await until(() => questions().length === 3);
      for (const { payload, headers } of questions()) {
        expect(payload.aps.alert).toEqual({ title: 'Asker', body: 'Waiting for your decision' });
        expect(JSON.stringify(payload) + headers['apns-collapse-id']).not.toMatch(/PRIVATE|BANK_TOKEN/);
      }
      await app.api('POST', `/api/agents/${agent.id}/stop`);
      await settled(agent.id);
    }
    // The same for the Mac app and the browser.
    expect(notified()).toHaveLength(6);
    expect(JSON.stringify(notified())).not.toMatch(/PRIVATE|BANK_TOKEN/);
  });

  test('each request is told of once, with its own id, whoever reads the state again or reconnects', async () => {
    await setUp();
    const agent = await asking('Asker', approval('One'), approval('Two'));
    await say(agent.id);
    const { reply, prompts } = await open(agent.id, 2);
    await until(() => questions().length === 2);
    for (let read = 0; read < 3; read += 1) { await app.api('GET', '/api/state'); await messagesOf(agent.id); app.core.announceAgent(agent.id); }
    await app.api('POST', `/api/messages/${reply.id}/prompts/${prompts[0]!.id}`, { answers: { decision: { options: ['deny'] } } });
    await Bun.sleep(50);
    expect(questions()).toHaveLength(2);
    expect(notified().map((notice) => notice.promptId)).toEqual(prompts.map((part) => part.id));
    expect(notified().every((notice) => notice.agentId === agent.id && notice.messageId === reply.id)).toBe(true);
    await app.api('POST', `/api/messages/${reply.id}/prompts/${prompts[1]!.id}`, { dismiss: true });
    await settled(agent.id);
    expect(questions()).toHaveLength(2);
  });

  test('nothing is pushed without a device or a key, also not later', async () => {
    const agent = await asking('Asker', approval('One'));
    await app.api('POST', '/api/push/devices', phone);
    await say(agent.id);
    await open(agent.id);
    await setUp();
    expect((await app.api('DELETE', `/api/push/devices/${phone.id}`)).status).toBe(200);
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await settled(agent.id);
    await say(agent.id);
    await open(agent.id);
    await app.api('POST', '/api/push/devices', phone);
    await Bun.sleep(50);
    expect(questions()).toEqual([]);
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await settled(agent.id);
  });

  test('a request made while the owner is here is pushed once they are gone, if it is still open', async () => {
    await setUp();
    app.core.push.presenceMs = 400;
    const agent = await asking('Asker', approval('One'), approval('Two'));
    await app.api('POST', '/api/presence', {});
    await say(agent.id);
    const { reply, prompts } = await open(agent.id, 2);
    // Still here: the wait begins again.
    await Bun.sleep(250);
    await app.api('POST', '/api/presence', {});
    await Bun.sleep(250);
    expect(questions()).toEqual([]);
    await app.api('POST', `/api/messages/${reply.id}/prompts/${prompts[0]!.id}`, { answers: { decision: { options: ['allow'] } } });
    await until(() => questions().length);
    await Bun.sleep(600);
    expect(questions()).toHaveLength(1);
    expect(questions()[0]!.payload.kansei).toMatchObject({ kind: 'question', agent: agent.id, message: reply.id, env: 'env-1' });
    await app.api('POST', `/api/messages/${reply.id}/prompts/${prompts[1]!.id}`, { answers: { decision: { options: ['allow'] } } });
    await settled(agent.id);

    // One settled before they leave, and one in a chat that is stopped, are old news.
    sent.length = 0;
    await app.api('POST', '/api/presence', {});
    await say(agent.id);
    await open(agent.id, 2);
    await app.api('POST', `/api/agents/${agent.id}/stop`);
    await settled(agent.id);
    await Bun.sleep(600);
    expect(questions()).toEqual([]);
  });

  test('what an agent answers the lead stays off the phone, but the lead\'s own replies reach it', async () => {
    await setUp();
    const lead = await create('Lead', async (input) => { input.onText('Noted.'); });
    const helper = await create('Helper', async (input) => { input.onText(input.agent.name === 'Helper' ? 'Report.' : 'Noted.'); });
    const helperAgent = app.core.store.agent(helper.id)!;
    app.core.runs.send(helper.id, 'Please look into it.', app.core.store.agent(lead.id)!);
    await settled(helper.id);
    await Bun.sleep(50);
    expect(sent).toEqual([]);
    app.core.runs.toLead(helperAgent, 'Here is my report.');
    await settled(lead.id);
    expect((await until(() => sent.at(-1))).payload.aps.alert).toEqual({ title: 'Lead', body: 'Noted.' });
  });
});

describe('previewOf', () => {
  test('keeps the words and cuts long text', () => {
    expect(previewOf('- one\n- two\n\n> quoted *softly*')).toBe('one two quoted softly');
    expect(previewOf('snake_case_name stays, 2 * 3 * 4 too')).toBe('snake_case_name stays, 2 * 3 * 4 too');
    const long = previewOf('word '.repeat(100));
    expect(long.length).toBeLessThanOrEqual(180);
    expect(long.endsWith('…')).toBe(true);
  });
});
