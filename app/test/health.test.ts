import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { HealthStatus, PublicAgent } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const ZONE = 'Asia/Tokyo';
const device = { id: 'phone-1', name: 'iPhone', timeZone: ZONE };
/** A Tokyo local time (UTC+9, no daylight saving) as an ISO instant. */
const tokyo = (date: string, hour = 0, minute = 0) => new Date(Date.parse(`${date}T00:00:00Z`) + (hour - 9) * 3_600_000 + minute * 60_000).toISOString();
const upload = async (batches: unknown[]) => app.api('POST', '/api/health', { device, batches });
const create = async (name: string, config: Record<string, unknown>) =>
  ((await (await app.api('POST', '/api/agents', { name, kind: 'mcp', config })).json()) as { agent: PublicAgent }).agent;
const call = async (token: string, name: string, args: unknown = {}) => {
  const result = (await app.mcp(token, 'tools/call', { name, arguments: args })).result as { content: { text: string }[]; isError: boolean };
  return { text: result.content[0]!.text, isError: result.isError };
};
const toolNames = async (token: string) => ((await app.mcp(token, 'tools/list')).result.tools as { name: string }[]).map((tool) => tool.name);

describe('Apple Health', () => {
  test('starts empty, and agents without access do not get the tools', async () => {
    expect(await (await app.api('GET', '/api/health')).json()).toEqual({ devices: [], types: [] });
    const plain = await create('Dots', {});
    expect(plain.config.health).toBeUndefined();
    expect(await toolNames(app.core.store.agent(plain.id)!.token)).not.toContain('health_overview');
  });

  test('an upload is saved, announced, and a window sent again replaces what was there', async () => {
    const day = '2026-11-20';
    const steps = (values: number[]) => ({ type: 'steps', from: tokyo(day), to: tokyo(day, 24), items: values.map((value, hour) => ({ start: tokyo(day, 8 + hour), value })) });
    const response = await upload([
      steps([1000, 2000, 500]),
      { type: 'heart_rate', from: tokyo(day), to: tokyo(day, 24), items: [{ start: tokyo(day, 9), avg: 70, min: 55, max: 120 }, { start: tokyo(day, 10), avg: 80, min: 60, max: 150 }] },
      { type: 'weight', from: tokyo(day), to: tokyo(day, 24), items: [{ start: tokyo(day, 7), avg: 70.24, min: 70.24, max: 70.24 }] },
    ]);
    expect(response.status).toBe(200);
    const status = await response.json() as HealthStatus;
    expect(status.devices).toMatchObject([{ id: 'phone-1', name: 'iPhone' }]);
    expect(status.types.map((info) => [info.type, info.count])).toEqual([['steps', 3], ['heart_rate', 2], ['weight', 1]]);
    expect(app.events.findLast((event) => event.type === 'health')?.data).toEqual(status);

    // The phone sends the day again after the Watch synced: the old buckets go, the new ones stay.
    await upload([steps([1500, 2500])]);
    expect(app.core.health.status().types.find((info) => info.type === 'steps')?.count).toBe(2);
  });

  test('bad uploads are refused whole', async () => {
    const before = app.core.health.status();
    const day = '2026-11-21';
    const bad = [
      { type: 'blood_type', from: tokyo(day), to: tokyo(day, 24), items: [] },
      { type: 'steps', from: tokyo(day, 24), to: tokyo(day), items: [] },
      { type: 'steps', from: tokyo(day), to: tokyo(day, 24), items: [{ start: tokyo(day, 30), value: 5 }] },
      { type: 'steps', from: tokyo(day), to: tokyo(day, 24), items: [{ start: tokyo(day, 3), value: 'many' }] },
      { type: 'sleep', from: tokyo(day), to: tokyo(day, 24), items: [{ id: 'x', start: tokyo(day, 1), end: tokyo(day, 2), stage: 'dreaming' }] },
    ];
    for (const batch of bad) {
      // A good batch in front of a bad one is not saved either.
      const response = await upload([{ type: 'steps', from: tokyo(day), to: tokyo(day, 24), items: [{ start: tokyo(day, 9), value: 9 }] }, batch]);
      expect(response.status).toBe(400);
    }
    expect((await app.api('POST', '/api/health', { batches: [] })).status).toBe(400);
    expect(app.core.health.status().types).toEqual(before.types);
  });

  test('an allowed agent reads totals, readings, sleep and workouts in the owner\'s local days', async () => {
    const night = '2026-11-20';
    const morning = '2026-11-21';
    await upload([
      // Two sources recorded the same night: the Watch's is used, not both added up.
      {
        type: 'sleep', from: tokyo(night), to: tokyo(morning, 24), items: [
          { id: 's1', start: tokyo(night, 23, 30), end: tokyo(morning, 2), stage: 'core', source: 'Apple Watch' },
          { id: 's2', start: tokyo(morning, 2), end: tokyo(morning, 3), stage: 'deep', source: 'Apple Watch' },
          { id: 's3', start: tokyo(morning, 3), end: tokyo(morning, 4), stage: 'rem', source: 'Apple Watch' },
          { id: 's4', start: tokyo(morning, 4), end: tokyo(morning, 4, 15), stage: 'awake', source: 'Apple Watch' },
          { id: 's5', start: tokyo(morning, 4, 15), end: tokyo(morning, 6, 45), stage: 'core', source: 'Apple Watch' },
          { id: 's6', start: tokyo(night, 23), end: tokyo(morning, 7), stage: 'in_bed', source: 'iPhone' },
        ],
      },
      {
        type: 'workouts', from: tokyo(morning), to: tokyo(morning, 24), items: [
          { id: 'w1', start: tokyo(morning, 7, 30), end: tokyo(morning, 8, 12), activity: 'Running', duration: 2520, energy: 410.4, distance: 6100, source: 'Apple Watch' },
        ],
      },
    ]);
    const coach = await create('Coach', { health: true });
    expect(coach.config.health).toBe(true);
    const token = app.core.store.agent(coach.id)!.token;
    expect(await toolNames(token)).toEqual(expect.arrayContaining(['health_overview', 'health_data']));

    const steps = await call(token, 'health_data', { type: 'steps', from: '2026-11-19', to: '2026-11-21' });
    expect(steps.text).toContain(`Steps (steps), by day, 2026-11-19 to 2026-11-21, times in ${ZONE}.`);
    expect(steps.text).toContain('2026-11-20  4000');

    const hourly = await call(token, 'health_data', { type: 'heart_rate', from: '2026-11-20', to: '2026-11-20', period: 'hour' });
    expect(hourly.text).toContain('2026-11-20 09:00  average 70, min 55, max 120');
    const daily = await call(token, 'health_data', { type: 'heart_rate', from: '2026-11-20', to: '2026-11-20' });
    expect(daily.text).toContain('2026-11-20  average 75, min 55, max 150');

    const sleep = await call(token, 'health_data', { type: 'sleep', from: morning, to: morning });
    expect(sleep.text).toContain('2026-11-21  7h 00m asleep (core 5h 00m, deep 1h 00m, rem 1h 00m), awake 15m, 23:30–06:45 [Apple Watch]');

    const workouts = await call(token, 'health_data', { type: 'workouts', from: morning, to: morning });
    expect(workouts.text).toContain('2026-11-21 07:30  Running, 42m, 6.10 km, 410 kcal [Apple Watch]');
    const weekly = await call(token, 'health_data', { type: 'workouts', from: '2026-11-16', to: '2026-11-22', period: 'week' });
    expect(weekly.text).toContain('week of 2026-11-16  1 workout, 42m, 6.10 km, 410 kcal: Running ×1');

    const overview = await call(token, 'health_overview');
    expect(overview.text).toContain(`Apple Health data sent from iPhone (last sent`);
    expect(overview.text).toContain('- steps — Steps: 2026-11-20 to 2026-11-20');
    expect(overview.text).toContain('weight 70.2 kg (2026-11-20)');
    expect(overview.text).toContain('Latest workout: Running, 42m, 2026-11-21 07:30.');

    expect((await call(token, 'health_data', { type: 'mood' })).isError).toBe(true);
    expect((await call(token, 'health_data', { type: 'steps', period: 'year' })).isError).toBe(true);
  });

  test('the owner can turn an agent\'s access off, and delete everything', async () => {
    const coach = app.core.store.findAgent('Coach')!;
    await app.api('PATCH', `/api/agents/${coach.id}`, { config: {} });
    expect(await toolNames(coach.token)).not.toContain('health_data');

    const cleared = await (await app.api('DELETE', '/api/health')).json();
    expect(cleared).toEqual({ devices: [], types: [] });
    expect(app.events.findLast((event) => event.type === 'health')?.data).toEqual(cleared);
    await app.api('PATCH', `/api/agents/${coach.id}`, { config: { health: true } });
    expect((await call(coach.token, 'health_overview')).text).toContain('No Apple Health data has been sent to Kansei yet.');
  });
});
