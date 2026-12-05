import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { antigravityWindows, claudeWindows, codexWindows, CURSOR_OFF, cursorWindows, Usage, usageRuntimeOf } from '../src/server/usage.ts';
import { Store } from '../src/server/db.ts';
import { AppSettings } from '../src/server/settings.ts';
import { UsageSection } from '../src/web/SettingsDialog.tsx';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bus } from '../src/server/events.ts';
import type { Agent, RuntimeUsage, UsageReport } from '../src/server/types.ts';
import { checkedText, Runtime, UsageBody } from '../src/web/UsageDialog.tsx';
import { UsageFeed } from '../src/web/usage-feed.ts';
import { createTestApp, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());
afterEach(() => { setSystemTime(); });

test('the subscription an agent runs on comes from its kind, or the program its command starts', () => {
  expect(usageRuntimeOf({ kind: 'claude-code', config: {} })).toBe('claude');
  expect(usageRuntimeOf({ kind: 'codex', config: {} })).toBe('codex');
  expect(usageRuntimeOf({ kind: 'acp', config: { command: 'cursor-agent acp' } })).toBe('cursor');
  expect(usageRuntimeOf({ kind: 'command', config: { command: 'FOO=1 /usr/local/bin/cursor-agent -p "$KANSEI_PROMPT"' } })).toBe('cursor');
  expect(usageRuntimeOf({ kind: 'acp', config: { command: 'agy acp' } })).toBe('antigravity');
  expect(usageRuntimeOf({ kind: 'acp', config: { command: 'hermes acp' } })).toBeNull();
  expect(usageRuntimeOf({ kind: 'mcp', config: {} })).toBeNull();
  expect(usageRuntimeOf({ kind: 'openai', config: {} })).toBeNull();
});

test('Claude Code’s get_usage answer: its limits, a model’s own limit, and extra usage when it is on', () => {
  const windows = claudeWindows({
    limits: [
      { kind: 'session', percent: 1, resets_at: '2026-11-25T05:50:00.009891+00:00', scope: null },
      { kind: 'weekly_all', percent: 57, resets_at: '2026-11-27T15:00:00+00:00', scope: null },
      { kind: 'weekly_scoped', percent: 90, resets_at: '2026-11-27T15:00:00+00:00', scope: { model: { display_name: 'Fable' } } },
    ],
    spend: { enabled: true, percent: 12 },
  });
  expect(windows.map(({ label, usedPercent, minutes }) => ({ label, usedPercent, minutes }))).toEqual([
    { label: 'Session', usedPercent: 1, minutes: 300 },
    { label: 'Weekly', usedPercent: 57, minutes: 10080 },
    { label: 'Fable only', usedPercent: 90, minutes: 10080 },
    { label: 'Extra usage', usedPercent: 12, minutes: null },
  ]);
  expect(windows[0]!.resetsAt).toBe('2026-11-25T05:50:00.009Z');
  // An older Claude Code without the `limits` list.
  expect(claudeWindows({ five_hour: { utilization: 20, resets_at: null }, seven_day: { utilization: 40 }, model_scoped: [{ display_name: 'Opus', utilization: 5 }] }).map((window) => window.label))
    .toEqual(['Session', 'Weekly', 'Opus only']);
});

test('Codex’s rate limits: the five hours before the week, and other limits by name', () => {
  const windows = codexWindows({
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1795609899 }, secondary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null } },
      codex_other: { limitId: 'codex_other', limitName: 'GPT-6 Sol', primary: { usedPercent: 50, windowDurationMins: 10080 } },
    },
  });
  expect(windows.map((window) => [window.label, window.usedPercent])).toEqual([['Session', 30], ['Weekly', 10], ['GPT-6 Sol weekly', 50]]);
  expect(windows[1]!.resetsAt).toBe(new Date(1795609899 * 1000).toISOString());
});

test('Antigravity reports what remains; a window that has not started has no reset', () => {
  const windows = antigravityWindows({
    command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.86, reset_time: '2026-12-01T00:56:11Z' },
        { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-25T05:56:42Z' },
      ] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
    ] } },
  });
  expect(windows.map(({ label, usedPercent, resetsAt }) => ({ label, usedPercent, reset: !!resetsAt }))).toEqual([
    { label: 'Gemini 5-hour', usedPercent: 0, reset: true },
    { label: 'Gemini weekly', usedPercent: 14, reset: true },
    { label: 'Claude & GPT weekly', usedPercent: 0, reset: false },
  ]);
});

test('Cursor’s usage screen: the plan, each row, and the reset day', () => {
  const screen = `  Loading usage data...
────────────────
 Usage • Premium                                                                                        Resets Nov 29
 Monthly plan and on-demand usage

 Category        Current             Usage
 Included        28% used            ██████████████████████░░░░░░░░
   Auto          28% used            ██████████████████████░░░░░░░░
   API           0% used             ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░
 On-Demand       $0                  ————————————————————————————————

 No monthly limit

 Esc to close`;
  const reading = cursorWindows(screen, new Date(2026, 10, 24));
  expect(reading.plan).toBe('Premium');
  expect(reading.windows.map((window) => [window.label, window.usedPercent])).toEqual([['Included', 28], ['Auto', 28], ['API', 0]]);
  expect(new Date(reading.windows[0]!.resetsAt!).getDate()).toBe(29);
  expect(reading.windows[0]!.resetsDay).toBe(true);
  // Seen in late December, a reset in January is next year's.
  expect(new Date(cursorWindows(screen.replace('Nov 29', 'Jan 3'), new Date(2026, 11, 30)).windows[0]!.resetsAt!).getFullYear()).toBe(2027);
});

test('one reading per subscription, kept for a while, and the last good one stays when a reading fails', async () => {
  const agent = (kind: Agent['kind'], command?: string) => ({ kind, config: command ? { command } : {} }) as Agent;
  let agents = [agent('codex'), agent('claude-code'), agent('codex'), agent('acp', 'hermes acp')];
  const calls: string[] = [];
  let fail = false;
  const reading = (runtime: string) => async () => {
    calls.push(runtime);
    if (fail) throw new Error(`${runtime} is not signed in.`);
    return { plan: 'Pro', freeResets: null, windows: [{ id: 'w', label: 'Weekly', usedPercent: 10, resetsAt: null, minutes: 10080 }] };
  };
  const usage = new Usage(app.core.config.home, () => agents, { claude: reading('claude'), codex: reading('codex'), cursor: reading('cursor'), antigravity: reading('antigravity') });

  const first = await usage.report('refresh');
  expect(first.runtimes.map((runtime) => [runtime.name, runtime.plan, runtime.error])).toEqual([['Codex', 'Pro', null], ['Claude', 'Pro', null]]);
  await Promise.all([usage.report(), usage.report('refresh')]);
  expect(calls).toEqual(['codex', 'claude']);

  fail = true;
  agents = [...agents, agent('acp', 'agy acp')];
  await usage.report('open');
  await Bun.sleep(0);
  const later = await usage.report();
  expect(calls).toEqual(['codex', 'claude', 'antigravity']);
  expect(later.runtimes[2]).toMatchObject({ name: 'Antigravity', windows: [], error: 'antigravity is not signed in.' });
});

test('an old reading comes back at once while it is read anew, a restart keeps it, and the owner coming back warms it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kansei-usage-'));
  const agents = [{ kind: 'claude-code', config: {} } as Agent];
  let used = 10;
  let release = () => {};
  const reads: number[] = [];
  const readers = {
    claude: async () => {
      reads.push(used);
      await new Promise<void>((resolve) => { release = resolve; });
      return { plan: 'Max', freeResets: null, windows: [{ id: 'w', label: 'Weekly', usedPercent: used, resetsAt: null, minutes: 10080 }] };
    },
  } as unknown as ConstructorParameters<typeof Usage>[2];
  const events: UsageReport[] = [];
  const bus = new Bus();
  bus.subscribe((event) => { if (event.type === 'usage') events.push(event.data as UsageReport); });

  // Never read: the first report comes back empty and reading, and an event brings the limits.
  const usage = new Usage(home, () => agents, readers, bus);
  expect(await usage.report()).toMatchObject({ runtimes: [], refreshing: true });
  release();
  await Bun.sleep(0);
  expect(events.at(-1)!.runtimes[0]!.windows[0]!.usedPercent).toBe(10);
  expect(events.at(-1)).toMatchObject({ refreshing: false });

  // After a restart the saved reading is there; being old, it is shown at once and read again behind it.
  const age = (minutes: number) => {
    const file = join(home, 'usage', 'last.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')) as RuntimeUsage[];
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    writeFileSync(file, JSON.stringify(saved.map((value) => ({ ...value, checkedAt: at, triedAt: at }))));
  };
  age(3);
  used = 40;
  const restarted = new Usage(home, () => agents, readers, bus);
  const shown = await restarted.report();
  expect(shown).toMatchObject({ refreshing: true, runtimes: [{ windows: [{ usedPercent: 10 }] }] });
  release();
  await Bun.sleep(0);
  expect(events.at(-1)).toMatchObject({ refreshing: false, runtimes: [{ windows: [{ usedPercent: 40 }] }] });
  expect((await restarted.report()).runtimes[0]!.windows[0]!.usedPercent).toBe(40);
  expect(reads).toEqual([10, 40]);

  // The owner coming back reads only what is older than a few minutes.
  restarted.warm();
  expect(reads).toEqual([10, 40]);
  age(6);
  const warmed = new Usage(home, () => agents, readers, bus);
  warmed.warm();
  expect(reads).toEqual([10, 40, 40]);
  release();
  rmSync(home, { recursive: true, force: true });
});

test('the API lists nothing when no agent runs on a subscription it can read', async () => {
  const response = await app.api('GET', '/api/usage');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ boot: expect.any(String), seq: 1, runtimes: [], refreshing: false });
});

/** A Usage with an Antigravity agent beside a Claude one, readers that only count, and a clock the test moves. */
function onDemand(home = mkdtempSync(join(tmpdir(), 'kansei-usage-'))) {
  const agents = [{ kind: 'claude-code', config: {} }, { kind: 'acp', config: { command: 'agy acp' } }] as Agent[];
  const calls = { claude: 0, antigravity: 0 };
  const state = { fail: false, hold: null as Promise<void> | null, slowClaude: null as Promise<void> | null };
  const reader = (runtime: keyof typeof calls) => async () => {
    calls[runtime] += 1;
    if (runtime === 'antigravity' && state.hold) await state.hold;
    if (runtime === 'claude' && state.slowClaude) await state.slowClaude;
    if (runtime === 'antigravity' && state.fail) throw new Error('agy is signed out.');
    return { plan: null, freeResets: null, windows: [{ id: 'w', label: 'Weekly', usedPercent: calls[runtime], resetsAt: null, minutes: 10080 }] };
  };
  const readers = { claude: reader('claude'), antigravity: reader('antigravity') } as unknown as ConstructorParameters<typeof Usage>[2];
  let now = Date.parse('2026-12-02T09:00:00Z');
  setSystemTime(new Date(now));
  return {
    home, calls, state,
    /** A server started on this data folder. */
    start: (bus?: Bus) => new Usage(home, () => agents, readers, bus),
    wait: (minutes: number) => { now += minutes * 60_000; setSystemTime(new Date(now)); },
    settle: async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); },
    done: () => rmSync(home, { recursive: true, force: true }),
  };
}
const antigravity = (report: UsageReport) => report.runtimes.find((usage) => usage.runtime === 'antigravity');

test('Antigravity is read only for an open or a refresh: not at start, not while Kansei is used, not for a look', async () => {
  const { start, calls, wait, settle, done } = onDemand();
  const usage = start();
  for (let i = 0; i < 4; i += 1) {
    usage.warm();
    await settle();
    expect((await usage.report()).runtimes.map((runtime) => runtime.runtime)).toEqual(['claude']);
    wait(6);
  }
  expect(calls).toEqual({ claude: 4, antigravity: 0 });

  await usage.report('open');
  await settle();
  expect(antigravity(await usage.report())!.windows[0]!.usedPercent).toBe(1);
  // Hours of use later it still has not been read again, and a look gets the saved reading.
  for (let i = 0; i < 20; i += 1) { wait(10); usage.warm(); await usage.report(); await settle(); }
  expect(calls.antigravity).toBe(1);
  expect(antigravity(await usage.report())!.checkedAt).toBe('2026-12-02T09:24:00.000Z');
  await start().report();
  expect(calls.antigravity).toBe(1);
  done();
});

test('opening the dialog reads Antigravity again only after five minutes; Refresh only after one', async () => {
  const { start, calls, wait, settle, done } = onDemand();
  const usage = start();
  await usage.report('open');
  await settle();
  wait(4.9);
  await usage.report('open');
  await settle();
  expect(calls.antigravity).toBe(1);
  wait(0.2);
  // The saved reading comes back at once, and the new one behind it.
  const saved = await usage.report('open');
  expect(saved.refreshing).toBe(true);
  expect(antigravity(saved)!.windows[0]!.usedPercent).toBe(1);
  await settle();
  expect(calls.antigravity).toBe(2);

  wait(0.9);
  expect(antigravity(await usage.report('refresh'))!.windows[0]!.usedPercent).toBe(2);
  expect(calls.antigravity).toBe(2);
  wait(0.2);
  expect(antigravity(await usage.report('refresh'))!.windows[0]!.usedPercent).toBe(3);
  expect(calls.antigravity).toBe(3);
  // A refresh counts as a reading for the next open, too.
  wait(4);
  await usage.report('open');
  await settle();
  expect(calls.antigravity).toBe(3);
  done();
});

test('windows and devices that open at once, or press Refresh meanwhile, share one Antigravity reading', async () => {
  const { start, calls, state, wait, settle, done } = onDemand();
  const usage = start();
  let release = () => {};
  const hold = () => { state.hold = new Promise((resolve) => { release = resolve; }); };
  // Never read yet.
  hold();
  const first = [usage.report('open'), usage.report('open'), usage.report('refresh')] as const;
  await settle();
  release();
  expect(antigravity(await first[2])!.windows[0]!.usedPercent).toBe(1);
  expect(calls.antigravity).toBe(1);

  // Read before, and old.
  wait(10);
  hold();
  await Promise.all([usage.report('open'), usage.report('open')]);
  const refreshed = usage.report('refresh');
  await settle();
  expect(calls.antigravity).toBe(2);
  release();
  expect(antigravity(await refreshed)!.windows[0]!.usedPercent).toBe(2);
  expect(calls.antigravity).toBe(2);
  done();
});

test('after a restart the saved Antigravity reading is returned at once, and its five minutes still hold', async () => {
  const { start, calls, state, wait, settle, done } = onDemand();
  await start().report('open');
  await settle();
  wait(3);
  expect(antigravity(await start().report('open'))).toMatchObject({ windows: [{ usedPercent: 1 }], error: null });
  await settle();
  expect(calls.antigravity).toBe(1);

  // Older: still at once, though the runtime has not answered yet.
  wait(60);
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  expect(antigravity(await start().report('open'))).toMatchObject({ windows: [{ usedPercent: 1 }], checkedAt: '2026-12-02T09:00:00.000Z' });
  expect(calls.antigravity).toBe(2);
  release();
  await settle();
  done();
});

test('a failed Antigravity reading keeps the last one with its time and the error, and is not tried again at once', async () => {
  const { start, calls, state, wait, settle, done } = onDemand();
  const usage = start();
  await usage.report('open');
  await settle();
  state.fail = true;
  wait(10);
  await usage.report('open');
  await settle();
  const failed = { windows: [{ usedPercent: 1 }], error: 'agy is signed out.', checkedAt: '2026-12-02T09:00:00.000Z' };
  expect(antigravity(await usage.report())).toMatchObject(failed);
  // Neither another open nor a restart starts it over within the five minutes.
  wait(4);
  await usage.report('open');
  expect(antigravity(await start().report('open'))).toMatchObject(failed);
  await settle();
  expect(calls.antigravity).toBe(2);
  wait(2);
  state.fail = false;
  await usage.report('open');
  await settle();
  expect(antigravity(await usage.report())).toMatchObject({ error: null, windows: [{ usedPercent: 3 }] });
  done();
});

test('over the API only ?open=1 and ?refresh=1 read Antigravity', async () => {
  const { start, calls, done } = onDemand();
  const core: { usage: Usage } = app.core;
  const real = core.usage;
  core.usage = start(app.core.bus);
  try {
    for (const path of ['/api/usage', '/api/usage?open=0', '/api/usage?refresh=0', '/api/state', '/api/storage', '/api/detect']) await app.api('GET', path);
    expect((await app.api('POST', '/api/presence', {})).status).toBe(200);
    // Nor a page elsewhere, such as a Workspace page with a picture of that address.
    for (const site of ['same-site', 'cross-site', 'none']) for (const ask of ['open', 'refresh']) await app.api('GET', `/api/usage?${ask}=1`, undefined, { 'sec-fetch-site': site });
    expect(calls.antigravity).toBe(0);
    await app.api('GET', '/api/usage?open=1', undefined, { 'sec-fetch-site': 'same-origin' });
    const opened = await (await app.api('GET', '/api/usage')).json() as UsageReport;
    expect(antigravity(opened)).toMatchObject({ name: 'Antigravity', error: null });
    expect(calls.antigravity).toBe(1);
    await app.api('GET', '/api/usage?refresh=1');
    expect(calls.antigravity).toBe(1);
    setSystemTime(new Date(Date.now() + 2 * 60_000));
    await app.api('GET', '/api/usage?refresh=1');
    expect(calls.antigravity).toBe(2);
  } finally { core.usage = real; done(); }
});

test('each card says how long ago it was read, with what went wrong since', () => {
  const at = '2026-12-02T09:00:00.000Z';
  const text = (minutes: number) => checkedText(at, Date.parse(at) + minutes * 60_000);
  expect([-1, 0, 0.9, 1, 59.9, 60, 150, 24 * 60, 50 * 60].map(text)).toEqual([
    'checked just now', 'checked just now', 'checked just now', 'checked 1 min ago', 'checked 59 min ago', 'checked 1 h ago', 'checked 2 h ago', 'checked 1 day ago', 'checked 2 days ago',
  ]);
  expect(checkedText('')).toBeNull();
  const usage: RuntimeUsage = { runtime: 'antigravity', name: 'Antigravity', plan: null, freeResets: null, error: 'agy is signed out.', checkedAt: at, windows: [{ id: 'w', label: 'Weekly', usedPercent: 10, resetsAt: null, minutes: null }] };
  const html = renderToStaticMarkup(createElement(Runtime, { usage, now: Date.parse(at) + 12 * 60_000 }));
  expect(html).toContain('90%');
  expect(html).toContain('agy is signed out.');
  expect(html).toContain('checked 12 min ago');
});

/** A restarted server with a saved Antigravity reading `minutes` old, and a Claude that has never answered and is being asked. */
async function slowClaude(minutes: number) {
  const fixture = onDemand();
  const { state, start, wait, settle, home } = fixture;
  await start().report('open');
  await settle();
  // Only Antigravity's reading is saved.
  const file = join(home, 'usage', 'last.json');
  writeFileSync(file, JSON.stringify((JSON.parse(readFileSync(file, 'utf8')) as RuntimeUsage[]).filter((usage) => usage.runtime === 'antigravity')));
  wait(minutes);
  let answer = () => {};
  state.slowClaude = new Promise((resolve) => { answer = resolve; });
  const bus = new Bus();
  const events: UsageReport[] = [];
  bus.subscribe((event) => { events.push(event.data as UsageReport); });
  const usage = start(bus);
  usage.warm();
  return { ...fixture, usage, events, answer: () => answer() };
}

test('an open returns every saved reading at once while another runtime’s first reading is still being taken', async () => {
  for (const ask of ['open', 'look'] as const) {
    const { usage, calls, events, answer, settle, done } = await slowClaude(2);
    const opened = await Promise.race([usage.report(ask), Bun.sleep(500).then(() => null)]);
    expect(opened).toMatchObject({ refreshing: true, runtimes: [{ runtime: 'antigravity', windows: [{ usedPercent: 1 }] }] });
    expect(opened!.runtimes).toHaveLength(1);
    expect(calls.antigravity).toBe(1);
    answer();
    await settle();
    expect(events.at(-1)).toMatchObject({ refreshing: false, runtimes: [{ runtime: 'claude' }, { runtime: 'antigravity' }] });
    done();
  }
});

test('reports are numbered in order within one start of the server, and a later one never holds an older reading', async () => {
  const { usage, events, answer, settle, start, done } = await slowClaude(10);
  const opened = await usage.report('open');
  await settle();
  answer();
  await settle();
  const last = await usage.report();
  const sent = [...events, opened, last].sort((a, b) => a.seq - b.seq);
  expect(sent.map((report) => report.seq)).toEqual(sent.map((_, index) => index + 1));
  expect(new Set(sent.map((report) => report.boot)).size).toBe(1);
  for (const runtime of ['claude', 'antigravity'] as const) {
    const times = sent.map((report) => report.runtimes.find((reading) => reading.runtime === runtime)?.checkedAt ?? '');
    expect(times).toEqual([...times].sort());
  }
  expect(sent.at(-1)).toBe(last);
  expect(last).toMatchObject({ refreshing: false, runtimes: [{ runtime: 'claude' }, { runtime: 'antigravity', windows: [{ usedPercent: 2 }] }] });
  const restarted = await start().report();
  expect(restarted.seq).toBe(1);
  expect(restarted.boot).not.toBe(last.boot);
  done();
});

test('a refresh that waited on a slow runtime answers with what was read meanwhile', async () => {
  const { usage, calls, answer, settle, done } = await slowClaude(10);
  const refreshed = usage.report('refresh');
  await settle();
  expect(calls.antigravity).toBe(2);
  answer();
  expect(await refreshed).toMatchObject({ refreshing: false, runtimes: [{ runtime: 'claude' }, { runtime: 'antigravity', windows: [{ usedPercent: 2 }] }] });
  done();
});

const card = (runtime: RuntimeUsage['runtime'], usedPercent: number, error: string | null = null): RuntimeUsage =>
  ({ runtime, name: runtime, plan: null, freeResets: null, error, checkedAt: '2026-12-02T09:00:00.000Z', windows: [{ id: 'w', label: 'Weekly', usedPercent, resetsAt: null, minutes: null }] });

test('the web dialog: an event that came before the open’s answer is not undone by it, for any runtime', async () => {
  for (const runtime of ['claude', 'codex', 'cursor', 'antigravity'] as const) {
    let answer = (_: UsageReport) => {};
    const feed = new UsageFeed(() => new Promise((resolve) => { answer = resolve; }));
    let changes = 0;
    feed.subscribe(() => { changes += 1; });
    const html = () => renderToStaticMarkup(createElement(UsageBody, { view: feed.view, now: Date.parse('2026-12-02T09:00:30Z') }));
    const opened = feed.load('open');
    feed.heard({ boot: 'a', seq: 12, refreshing: false, runtimes: [card(runtime, 20)] });
    expect(html()).toContain('80%');
    answer({ boot: 'a', seq: 11, refreshing: true, runtimes: [card(runtime, 10)] });
    await opened;
    expect(feed.view).toMatchObject({ loading: false, error: null, report: { seq: 12, refreshing: false } });
    expect(html()).toContain('80%');
    expect(html()).not.toContain('90%');
    // An event overtaken by a later one, and a failure that kept the reading's time.
    feed.heard({ boot: 'a', seq: 14, refreshing: false, runtimes: [card(runtime, 20, 'Signed out.')] });
    feed.heard({ boot: 'a', seq: 13, refreshing: true, runtimes: [card(runtime, 20)] });
    expect(html()).toContain('Signed out.');
    expect(feed.view.report!.refreshing).toBe(false);
    // The answer first, then the event.
    feed.heard({ boot: 'a', seq: 15, refreshing: false, runtimes: [card(runtime, 40)] });
    expect(html()).toContain('60%');
    expect(changes).toBeGreaterThan(0);
  }
});

test('the web dialog: saved cards show with another runtime still being read, and nothing saved says it is asking', async () => {
  const feed = new UsageFeed(async () => ({ boot: 'a', seq: 1, refreshing: true, runtimes: [] }));
  const html = () => renderToStaticMarkup(createElement(UsageBody, { view: feed.view, now: Date.now() }));
  expect(html()).toContain('Asking each agent');
  await feed.load('open');
  expect(html()).toContain('Asking each agent');
  expect(html()).not.toContain('None of your agents');
  feed.heard({ boot: 'a', seq: 2, refreshing: true, runtimes: [card('antigravity', 10)] });
  expect(html()).toContain('90%');
  expect(html()).not.toContain('Asking each agent');
  feed.heard({ boot: 'a', seq: 3, refreshing: false, runtimes: [] });
  expect(html()).toContain('None of your agents');
  // A failed question keeps what is shown.
  const failing = new UsageFeed(async () => { throw new Error('Kansei is restarting.'); });
  failing.heard({ boot: 'a', seq: 1, refreshing: false, runtimes: [card('antigravity', 10)] });
  await failing.load('refresh');
  expect(failing.view).toMatchObject({ loading: false, error: 'Kansei is restarting.', report: { seq: 1 } });
});

test('after a restart with the clock set back, a refresh still reads, and the dialog shows it', async () => {
  for (const hours of [1, 24]) {
    const { start, calls, state, wait, settle, done } = onDemand();
    const bus = new Bus();
    let server = start(bus);
    let hold: Promise<void> | null = null;
    const feed = new UsageFeed(async (ask) => { const report = await server.report(ask); if (hold) await hold; return report; });
    bus.subscribe((event) => { feed.heard(event.data as UsageReport); });
    const shown = () => antigravity(feed.view.report!)!.windows[0]!.usedPercent;
    await feed.load('open');
    await settle();
    wait(10);
    await feed.load('refresh');
    expect([shown(), calls.antigravity]).toEqual([2, 2]);
    const before = feed.view.report!;

    wait(-60 * hours);
    server = start(bus);
    // The restarted server's saved reading, then a new one, though both its clock and its numbers are lower.
    await feed.load('refresh');
    expect([shown(), calls.antigravity]).toEqual([3, 3]);
    expect(feed.view.report!.boot).not.toBe(before.boot);
    expect(feed.view.report!.refreshing).toBe(false);
    // The minute still holds by the new clock.
    await feed.load('refresh');
    expect(calls.antigravity).toBe(3);
    wait(1.1);
    state.fail = true;
    await feed.load('refresh');
    expect(antigravity(feed.view.report!)!.error).toBe('agy is signed out.');
    // What the stopped server still had under way changes nothing.
    feed.heard({ ...before, seq: before.seq + 100 });
    expect(shown()).toBe(3);
    done();
  }
});

test('a clock set back a little does not read Antigravity again at once', async () => {
  const { start, calls, wait, settle, done } = onDemand();
  const usage = start();
  await usage.report('open');
  await settle();
  wait(-0.5);
  await usage.report('refresh');
  await usage.report('open');
  expect(calls.antigravity).toBe(1);
  done();
});

test('the web dialog across restarts: a new start always shows, an older one’s late report never does', async () => {
  const from = (boot: string, seq: number, used: number): UsageReport => ({ boot, seq, refreshing: false, runtimes: [card('claude', used)] });
  let answer = (_: UsageReport) => {};
  const make = () => new UsageFeed(() => new Promise((resolve) => { answer = resolve; }));
  const shown = (feed: UsageFeed) => [feed.view.report!.boot, feed.view.report!.runtimes[0]!.windows[0]!.usedPercent];

  // An answer of the old start that comes after the new start's event.
  let feed = make();
  feed.heard(from('a', 900, 10));
  let load = feed.load('refresh');
  feed.heard(from('b', 1, 20));
  expect(shown(feed)).toEqual(['b', 20]);
  answer(from('a', 901, 10));
  await load;
  expect(shown(feed)).toEqual(['b', 20]);
  expect(feed.view.loading).toBe(false);
  feed.heard(from('a', 902, 10));
  expect(shown(feed)).toEqual(['b', 20]);
  // The numbers of the new start count among themselves.
  feed.heard(from('b', 3, 30));
  feed.heard(from('b', 2, 20));
  expect(shown(feed)).toEqual(['b', 30]);

  // A question answered by the new start, with its event after it or before it.
  load = feed.load('refresh');
  answer(from('c', 2, 40));
  await load;
  expect(shown(feed)).toEqual(['c', 40]);
  feed.heard(from('c', 1, 30));
  feed.heard(from('b', 4, 30));
  expect(shown(feed)).toEqual(['c', 40]);

  // Two restarts while a question waits: its start is no longer remembered, but it was asked too long ago.
  feed = make();
  feed.heard(from('a', 5, 10));
  load = feed.load('open');
  feed.heard(from('b', 1, 20));
  feed.heard(from('c', 1, 30));
  answer(from('a', 6, 10));
  await load;
  expect(shown(feed)).toEqual(['c', 30]);

  // A dialog that opened during the restart has not heard of the old start at all.
  feed = make();
  load = feed.load('open');
  feed.heard(from('b', 1, 20));
  answer(from('a', 6, 10));
  await load;
  expect(shown(feed)).toEqual(['b', 20]);
});

test('reading Cursor’s usage is off by default, persists, and accepts only on or off', async () => {
  const settings = async () => ((await (await app.api('GET', '/api/state')).json()) as { settings: { cursorUsage: boolean } }).settings.cursorUsage;
  expect(await settings()).toBe(false);
  for (const cursorUsage of ['true', 1, null]) expect((await app.api('PATCH', '/api/settings', { cursorUsage })).status).toBe(400);
  expect(await settings()).toBe(false);
  expect(await (await app.api('PATCH', '/api/settings', { cursorUsage: true })).json()).toMatchObject({ cursorUsage: true });
  const reopened = new Store(app.core.config.home);
  try { expect(new AppSettings(app.core.config.home, reopened, new Bus()).value.cursorUsage).toBe(true); } finally { reopened.close(); }
  await app.api('PATCH', '/api/settings', { cursorUsage: false });
  expect(await settings()).toBe(false);
});

test('while it is off, Cursor is never read, its card says so, and an earlier reading is deleted; other runtimes are read as before', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kansei-usage-'));
  const file = join(home, 'usage', 'last.json');
  const reads: string[] = [];
  const reader = (runtime: string) => async () => {
    reads.push(runtime);
    return { plan: 'Pro', freeResets: null, windows: [{ id: 'w', label: 'Weekly', usedPercent: 10, resetsAt: null, minutes: 10080 }] };
  };
  const readers = { claude: reader('claude'), codex: reader('codex'), cursor: reader('cursor'), antigravity: reader('antigravity') };
  const agents = [{ kind: 'acp', config: { command: 'cursor-agent acp' } }, { kind: 'codex', config: {} }] as Agent[];
  // A reading an earlier Kansei left, old enough to be read again.
  mkdirSync(join(home, 'usage'));
  writeFileSync(file, JSON.stringify([{ runtime: 'cursor', name: 'Cursor', plan: 'Pro', freeResets: null, windows: [{ id: 'included', label: 'Included', usedPercent: 28, resetsAt: null, minutes: null }], error: null, checkedAt: '2026-11-25T00:00:00.000Z' }]));

  const events: UsageReport[] = [];
  const bus = new Bus();
  bus.subscribe((event) => { if (event.type === 'usage') events.push(event.data as UsageReport); });
  const usage = new Usage(home, () => agents, readers, bus);
  expect(readFileSync(file, 'utf8')).not.toContain('cursor');
  usage.warm();
  for (const report of [await usage.report('refresh'), await usage.report('open'), await usage.report()]) {
    expect(report.runtimes[0]).toMatchObject({ runtime: 'cursor', name: 'Cursor', plan: null, windows: [], error: null, off: CURSOR_OFF });
    expect(report.runtimes[1]).toMatchObject({ runtime: 'codex', plan: 'Pro' });
    expect(report.runtimes[1]!.off).toBeUndefined();
  }
  usage.allowCursor(false);
  expect(reads).toEqual(['codex']);
  expect(events.at(-1)!.runtimes.map((runtime) => [runtime.runtime, !!runtime.off])).toEqual([['cursor', true], ['codex', false]]);

  // On: read at once, for a card that is open. Off again: the card says so again, with no reading behind it.
  usage.allowCursor(true);
  expect((await usage.report('refresh')).runtimes[0]).toMatchObject({ plan: 'Pro', error: null });
  expect(reads).toEqual(['codex', 'cursor']);
  usage.allowCursor(false);
  expect(events.at(-1)!.runtimes[0]).toMatchObject({ off: CURSOR_OFF, windows: [] });
  expect(readFileSync(file, 'utf8')).not.toContain('cursor');
  await usage.report('refresh');
  expect(reads).toEqual(['codex', 'cursor']);

  // No Cursor agent: turning it on starts nothing.
  const none = new Usage(home, () => [], readers);
  none.allowCursor(true);
  expect(reads).toEqual(['codex', 'cursor']);
  rmSync(home, { recursive: true, force: true });
});

test('a reading the owner turns off and on again in the middle is dropped for a new one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kansei-usage-'));
  const turns: { signal: AbortSignal; finish(used: number): void }[] = [];
  const cursor = (_cwd: string, signal: AbortSignal) => new Promise((resolve) => {
    turns.push({ signal, finish: (used) => resolve({ plan: null, freeResets: null, windows: [{ id: 'w', label: 'Included', usedPercent: used, resetsAt: null, minutes: null }] }) });
  });
  const usage = new Usage(home, () => [{ kind: 'acp', config: { command: 'cursor-agent acp' } } as Agent], { cursor } as unknown as ConstructorParameters<typeof Usage>[2], undefined, true);
  const waiting = usage.report('refresh');
  usage.allowCursor(false);
  expect(turns[0]!.signal.aborted).toBe(true);
  usage.allowCursor(true);
  expect(turns.length).toBe(2);
  turns[0]!.finish(99);
  turns[1]!.finish(5);
  expect((await waiting).runtimes[0]!.windows[0]!.usedPercent).toBe(5);
  expect((await usage.report()).runtimes[0]!.windows[0]!.usedPercent).toBe(5);
  rmSync(home, { recursive: true, force: true });
});

test('turning Cursor on or off never asks Antigravity, and an answer from before it was turned off does not bring its limits back', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kansei-usage-'));
  const reads: string[] = [];
  const reader = (runtime: string) => async () => {
    reads.push(runtime);
    return { plan: null, freeResets: null, windows: [{ id: 'w', label: 'Weekly', usedPercent: 10, resetsAt: null, minutes: null }] };
  };
  const readers = { cursor: reader('cursor'), antigravity: reader('antigravity') } as unknown as ConstructorParameters<typeof Usage>[2];
  const agents = [{ kind: 'acp', config: { command: 'cursor-agent acp' } }, { kind: 'acp', config: { command: 'agy acp' } }] as Agent[];
  const bus = new Bus();
  const usage = new Usage(home, () => agents, readers, bus);
  const feed = new UsageFeed(() => usage.report('open'));
  bus.subscribe((event) => { if (event.type === 'usage') feed.heard(event.data as UsageReport); });

  usage.allowCursor(true);
  await Bun.sleep(0);
  const before = await usage.report();
  expect(before.runtimes.map((runtime) => runtime.runtime)).toEqual(['cursor']);
  usage.allowCursor(false);
  expect(reads).toEqual(['cursor']);
  // The same start of the server, so the later number wins.
  expect(feed.view.report!.boot).toBe(before.boot);
  expect(feed.view.report!.seq).toBeGreaterThan(before.seq);
  feed.heard(before);
  expect(feed.view.report!.runtimes[0]).toMatchObject({ runtime: 'cursor', off: CURSOR_OFF, windows: [] });

  // Opening the dialog reads Antigravity as always, and Cursor not at all.
  await feed.load('open');
  await Bun.sleep(0);
  expect(reads).toEqual(['cursor', 'antigravity']);
  expect(feed.view.report!.runtimes.map((runtime) => [runtime.runtime, !!runtime.off])).toEqual([['cursor', true], ['antigravity', false]]);
  rmSync(home, { recursive: true, force: true });
});

test('the real reading: cursor-agent is not started while it is off, is once it is on, and is stopped when it is turned off', async () => {
  const work = mkdtempSync(join(tmpdir(), 'kansei-cursor-'));
  try {
    const [bin, starts] = ['bin', 'starts'].map((name) => join(work, name)) as [string, string];
    mkdirSync(bin);
    mkdirSync(starts);
    // Each start leaves its pid. The first shows its limits once asked; a later one keeps the owner waiting.
    writeFileSync(join(bin, 'cursor-agent'), `#!/bin/sh
touch "$FAKE_STARTS/$$"
printf '→ Plan, search, build anything\n'
[ "$(ls "$FAKE_STARTS" | wc -l)" -gt 1 ] && sleep 30
printf 'Show plan and on-demand usage\n'
sleep 0.5
printf ' Usage • Premium                    Resets Nov 29\n Included        28%% used   ███\n Esc to close\n'
sleep 30
`);
    chmodSync(join(bin, 'cursor-agent'), 0o755);
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'cursor-usage.ts')], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: work, TMPDIR: work, FAKE_STARTS: starts }, stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([code, stderr]).toEqual([0, '']);
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toEqual({
      off: { starts: 0, text: [CURSOR_OFF, CURSOR_OFF], windows: [] },
      on: { starts: 1, off: null, error: null, windows: [['Included', 28]] },
      saved: true,
      forgotten: true,
      stopped: { starts: 2, waiter: true, now: true },
    });
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 60_000);

test('the switch in Settings and the card while it is off', () => {
  const switched = (cursorUsage: boolean) => renderToStaticMarkup(createElement(UsageSection, { settings: { ...app.core.settings.value, cursorUsage }, busy: false, save: () => {} }));
  expect(switched(false)).toContain('Read Cursor usage (opens Cursor’s /usage screen)');
  expect(switched(false)).not.toContain('checked');
  expect(switched(true)).toContain('checked');
  const card = renderToStaticMarkup(createElement(Runtime, {
    now: Date.now(), usage: { runtime: 'cursor', name: 'Cursor', plan: null, freeResets: null, windows: [], error: null, off: CURSOR_OFF, checkedAt: new Date().toISOString() },
  }));
  expect(card).toContain('Reading Cursor’s limits is off. To turn it on, open Settings → Usage limits');
  expect(card).not.toContain('role="alert"');
  // Never read, so it does not say when, as other cards do.
  expect(card).not.toContain('checked');
});
