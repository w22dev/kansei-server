import { afterEach, describe, expect, test } from 'bun:test';
import { AGENT_LIMIT_MESSAGE, CHECK_EVERY_MS, GRACE_MS, keyHash, polarConfig, type PolarReply } from '../src/server/licence.ts';
import { releaseDevKeyHashes } from '../src/server/dev-keys.ts';
import type { LicenceStatus, Settings } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

const KEY = 'KANSEI-PRO-1234-ABCDEF';
const ORG = polarConfig().organizationId;
const DAY = 86_400_000;

let app: TestApp;
afterEach(() => app.close());

interface Call { path: string; body: Record<string, unknown> }
/** A stand-in for Polar's customer-portal API. `answer` decides each reply; throwing means Polar cannot be reached. */
function fakePolar(answer: (call: Call) => PolarReply | 'offline'): Call[] {
  const calls: Call[] = [];
  app.core.licence.transport = async (path, body) => {
    const call = { path, body };
    calls.push(call);
    const reply = answer(call);
    if (reply === 'offline') throw new TypeError('fetch failed');
    return reply;
  };
  return calls;
}
const granted = (call: Call): PolarReply => call.path === 'activate'
  ? { status: 200, body: { id: 'act-1', label: call.body.label } }
  : call.path === 'validate'
    ? { status: 200, body: { status: 'granted', usage: 1, limit_activations: 3, customer: { email: 'owner@example.com' } } }
    : { status: 204, body: {} };

const status = async () => await (await app.api('GET', '/api/licence')).json() as LicenceStatus;
const addAgent = (name: string) => app.api('POST', '/api/agents', { name, kind: 'command', config: { command: 'cat' } });
const activate = (key = KEY) => app.api('POST', '/api/licence', { key });

describe('tests', () => {
  test('never reach the live Polar API', async () => {
    app = await createTestApp({}, { free: true });
    expect(polarConfig().api).toBe(process.env.KANSEI_POLAR_API?.trim() || 'https://api.polar.sh');
    // Without a stand-in, the helper's own one refuses every call, so nothing leaves this machine.
    const refused = await activate();
    expect(refused.status).toBe(502);
    expect((await refused.json() as { error: string }).error).toContain('Could not reach Polar');
  });
});

describe('the free version', () => {
  test('has up to two agents of any kind, and says where to upgrade for a third', async () => {
    app = await createTestApp({}, { free: true });
    const state = await (await app.api('GET', '/api/state')).json() as { licence: LicenceStatus };
    expect(state.licence).toMatchObject({ plan: 'free', limits: { agents: 2, environments: 1 }, email: null, keyEnding: null });
    expect(state.licence.upgradeUrl).toStartWith('https://');

    expect((await addAgent('One')).status).toBe(201);
    expect((await app.api('POST', '/api/agents', { name: 'Two', kind: 'mcp', config: {} })).status).toBe(201);
    const refused = await addAgent('Three');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: AGENT_LIMIT_MESSAGE, code: 'licence-limit', upgradeUrl: state.licence.upgradeUrl });
    expect(AGENT_LIMIT_MESSAGE).toBe('The free version has up to 2 agents. Upgrade to Kansei Pro for more.');
    expect(app.core.store.agents().map((agent) => agent.name)).toEqual(['One', 'Two']);
  });

  test('keeps every agent a setup already had over the limit, and adds none until there is room', async () => {
    app = await createTestApp({}, { free: true });
    for (const name of ['A', 'B', 'C']) app.core.store.createAgent({ name, kind: 'command', config: { command: 'cat' } });
    const state = await (await app.api('GET', '/api/state')).json() as { agents: { id: string; name: string }[] };
    expect(state.agents.map((agent) => agent.name)).toEqual(['A', 'B', 'C']);
    // They still work: they can be renamed and sent messages.
    expect((await app.api('PATCH', `/api/agents/${state.agents[2]!.id}`, { name: 'C2' })).status).toBe(200);
    expect((await addAgent('D')).status).toBe(403);
    // Removing one leaves two, which is still the limit.
    expect((await app.api('DELETE', `/api/agents/${state.agents[0]!.id}`)).status).toBe(200);
    expect((await addAgent('D')).status).toBe(403);
    expect((await app.api('DELETE', `/api/agents/${state.agents[1]!.id}`)).status).toBe(200);
    expect((await addAgent('D')).status).toBe(201);
  });
});

describe('a Kansei Pro key', () => {
  test('is activated for this Mac, lifts the limits, and never comes back whole', async () => {
    app = await createTestApp({}, { free: true });
    const calls = fakePolar(granted);
    const response = await activate(`  ${KEY}\n`);
    expect(response.status).toBe(200);
    const licence = await response.json() as LicenceStatus;
    expect(licence).toMatchObject({ plan: 'pro', limits: { agents: null, environments: null }, email: 'owner@example.com', keyEnding: 'ABCDEF', problem: null });
    expect(Date.parse(licence.graceUntil!) - Date.parse(licence.checkedAt!)).toBe(GRACE_MS);

    expect(calls.map((call) => call.path)).toEqual(['activate', 'validate']);
    expect(calls[0]!.body).toMatchObject({ key: KEY, organization_id: ORG });
    expect(typeof calls[0]!.body.label).toBe('string');
    expect(calls[1]!.body).toEqual({ key: KEY, organization_id: ORG, activation_id: 'act-1' });
    expect(app.events.some((event) => event.type === 'licence' && (event.data as LicenceStatus).plan === 'pro')).toBe(true);

    for (const name of ['One', 'Two', 'Three']) expect((await addAgent(name)).status).toBe(201);
    const state = JSON.stringify(await (await app.api('GET', '/api/state')).json());
    expect(state).toContain('"plan":"pro"');
    expect(state).not.toContain(KEY);
    expect(JSON.stringify(await status())).not.toContain(KEY);
  });

  test('that Polar does not know, or that is active on too many Macs, is refused plainly', async () => {
    app = await createTestApp({}, { free: true });
    fakePolar(() => ({ status: 404, body: { error: 'ResourceNotFound', detail: 'Not found' } }));
    const unknown = await activate();
    expect(unknown.status).toBe(400);
    expect((await unknown.json() as { error: string }).error).toBe('Polar does not know this key. Check that it was copied in full.');

    fakePolar((call) => call.path === 'activate'
      ? { status: 403, body: { error: 'NotPermitted', detail: 'License key activation limit already reached' } }
      : { status: 200, body: { status: 'granted', usage: 3, limit_activations: 3 } });
    const full = await activate();
    expect(full.status).toBe(400);
    expect((await full.json() as { error: string }).error).toBe('This key is already active on 3 Macs. Free one up from your Polar account.');

    fakePolar(() => 'offline');
    const offline = await activate();
    expect(offline.status).toBe(502);
    expect((await offline.json() as { error: string }).error).toContain('Could not reach Polar');

    expect((await activate('')).status).toBe(400);
    expect((await status()).plan).toBe('free');
  });

  test('is deactivated for this Mac, which frees it at Polar and goes back to free', async () => {
    app = await createTestApp({}, { free: true });
    const calls = fakePolar(granted);
    await activate();

    // Without the internet, Polar cannot be told, so nothing changes.
    fakePolar(() => 'offline');
    expect((await app.api('DELETE', '/api/licence')).status).toBe(502);
    expect((await status()).plan).toBe('pro');

    const after = fakePolar(granted);
    const response = await app.api('DELETE', '/api/licence');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ plan: 'free', keyEnding: null, email: null });
    expect(after).toEqual([{ path: 'deactivate', body: { key: KEY, organization_id: ORG, activation_id: 'act-1' } }]);
    expect(calls.length).toBe(2);
  });
});

describe('checking the key again', () => {
  const setUp = async () => {
    app = await createTestApp({}, { free: true });
    let now = Date.parse('2026-12-01T09:00:00Z');
    app.core.licence.now = () => now;
    fakePolar(granted);
    expect((await activate()).status).toBe(200);
    return { later: (ms: number) => { now += ms; } };
  };

  test('keeps Pro offline for 30 days after the last good check, then turns it off until Polar answers again', async () => {
    const { later } = await setUp();
    const checkedAt = (await status()).checkedAt;
    const offline = fakePolar(() => 'offline');

    later(10 * DAY);
    await app.core.licence.check();
    expect(offline.length).toBe(1);
    expect(await status()).toMatchObject({ plan: 'pro', checkedAt });

    later(20 * DAY + 60_000);
    await app.core.licence.check();
    const lapsed = await status();
    expect(lapsed).toMatchObject({ plan: 'free', limits: { agents: 2, environments: 1 }, checkedAt, graceUntil: null, keyEnding: 'ABCDEF' });
    expect(lapsed.problem).toContain('30 days');

    fakePolar(granted);
    await app.core.licence.check();
    expect(await status()).toMatchObject({ plan: 'pro', problem: null });
  });

  test('turns Pro off when Polar says the key is revoked or no longer active here, but not when Polar fails', async () => {
    const { later } = await setUp();
    later(2 * DAY);
    fakePolar(() => ({ status: 503, body: {} }));
    await app.core.licence.check();
    expect((await status()).plan).toBe('pro');

    fakePolar(() => ({ status: 200, body: { status: 'revoked' } }));
    await app.core.licence.check();
    const revoked = await status();
    expect(revoked.plan).toBe('free');
    expect(revoked.problem).toContain('no longer active');
    expect((await addAgent('One')).status).toBe(201);
    expect((await addAgent('Two')).status).toBe(201);
    expect((await addAgent('Three')).status).toBe(403);

    // A revoked key is not asked about again; activating it again is the way back.
    const none = fakePolar(granted);
    await app.core.licence.check();
    expect(none).toEqual([]);
    expect((await activate()).status).toBe(200);
    expect((await status()).plan).toBe('pro');

    later(2 * DAY);
    fakePolar(() => ({ status: 404, body: { error: 'ResourceNotFound' } }));
    await app.core.licence.check();
    expect((await status()).plan).toBe('free');
  });

  test('happens at most once a day, and after a failed try waits an hour before the next', async () => {
    const { later } = await setUp();
    const calls = fakePolar(() => 'offline');
    later(CHECK_EVERY_MS - 60_000);
    await app.core.licence.checkIfDue();
    expect(calls.length).toBe(0);
    later(120_000);
    await app.core.licence.checkIfDue();
    expect(calls.length).toBe(1);
    later(30 * 60_000);
    await app.core.licence.checkIfDue();
    expect(calls.length).toBe(1);
    later(31 * 60_000);
    await app.core.licence.checkIfDue();
    expect(calls.length).toBe(2);
  });
});

describe('a check that Polar is slow to answer', () => {
  /** Holds back the next "validate" reply until `release` is called with the reply to give. */
  const slowValidate = () => {
    let release!: (reply: PolarReply) => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    let held = false;
    const calls = fakePolar(granted);
    const quick = app.core.licence.transport;
    app.core.licence.transport = async (path, body) => {
      if (path !== 'validate' || held) return quick(path, body);
      held = true;
      calls.push({ path, body });
      started();
      return await new Promise<PolarReply>((resolve) => { release = resolve; });
    };
    return { calls, begun, release: (reply: PolarReply) => release(reply) };
  };

  test('does not bring Pro back after the key was deactivated while it waited', async () => {
    app = await createTestApp({}, { free: true });
    let now = Date.parse('2026-12-01T09:00:00Z');
    app.core.licence.now = () => now;
    fakePolar(granted);
    expect((await activate()).status).toBe(200);
    now += 2 * DAY;

    const slow = slowValidate();
    const checking = app.core.licence.check();
    await slow.begun;
    const deactivated = await app.api('DELETE', '/api/licence');
    expect(deactivated.status).toBe(200);
    expect((await status()).plan).toBe('free');

    // Polar now answers the check that started before: the key is good, but it is no longer this Kansei's.
    slow.release({ status: 200, body: { status: 'granted', usage: 1, limit_activations: 3, customer: { email: 'owner@example.com' } } });
    await checking;
    expect(await status()).toMatchObject({ plan: 'free', keyEnding: null, email: null, checkedAt: null });
    expect(app.core.store.setting('licence')).toBeNull();
    expect(slow.calls.map((call) => call.path)).toEqual(['validate', 'deactivate']);
  });

  test('about one key does not touch another key activated while it waited', async () => {
    app = await createTestApp({}, { free: true });
    let now = Date.parse('2026-12-01T09:00:00Z');
    app.core.licence.now = () => now;
    fakePolar(granted);
    expect((await activate('KANSEI-OLD-KEY-111111')).status).toBe(200);
    now += 2 * DAY;

    const slow = slowValidate();
    const checking = app.core.licence.check();
    await slow.begun;
    expect((await app.api('DELETE', '/api/licence')).status).toBe(200);
    expect((await activate()).status).toBe(200);

    // The old key was revoked meanwhile; that answer must not turn the new key off, nor bring the old one back.
    slow.release({ status: 200, body: { status: 'revoked' } });
    await checking;
    expect(await status()).toMatchObject({ plan: 'pro', keyEnding: 'ABCDEF', problem: null });
  });
});

describe('the dev release channel', () => {
  const channel = async () => (await (await app.api('GET', '/api/state')).json() as { settings: Settings }).settings.updateChannel;

  test('is only for Kansei\'s own keys; anyone else is offered stable and beta', async () => {
    app = await createTestApp({}, { free: true });
    expect((await status()).devBuilds).toBe(false);
    const refused = await app.api('PATCH', '/api/settings', { updateChannel: 'dev' });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toBe('Choose stable or beta.');

    // Another Pro key is still not enough.
    fakePolar(granted);
    await activate();
    expect((await status()).devBuilds).toBe(false);
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'dev' })).status).toBe(400);
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'beta' })).status).toBe(200);
  });

  test('knows only the keys the private release configuration lists, none in the public source', async () => {
    app = await createTestApp({}, { free: true });
    // licence.ts reads the list when Bun loads it (a macro); here the same function is run as it is.
    const listed = releaseDevKeyHashes();
    expect([...app.core.licence.devKeys].sort()).toEqual([...new Set(listed)].sort());
    for (const hash of listed) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('follows an own key while it gives Pro, and falls back to beta once it does not', async () => {
    app = await createTestApp({}, { free: true });
    app.core.licence.devKeys = new Set([keyHash(KEY)]);
    fakePolar(granted);
    await activate();
    expect((await status()).devBuilds).toBe(true);
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'dev' })).status).toBe(200);
    expect(await channel()).toBe('dev');
    expect(app.core.updates.info.channel).toBe('dev');

    await app.api('DELETE', '/api/licence');
    expect((await status()).devBuilds).toBe(false);
    expect(await channel()).toBe('beta');
    expect(app.core.updates.info.channel).toBe('beta');
  });
});
