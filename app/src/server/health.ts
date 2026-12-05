import type { Bus } from './events.ts';
import { migrate, type Store } from './db.ts';
import {
  HEALTH_CUMULATIVE, HEALTH_DISCRETE, HEALTH_NAMES, HEALTH_TYPES, SLEEP_STAGES,
  type HealthDevice, type HealthStatus, type HealthType, type HealthTypeInfo, type SleepStage,
} from './types.ts';

/**
 * Apple Health data, sent by the Kansei app on the owner's iPhone or iPad (HealthKit only exists there; the server
 * runs on a Mac). The phone sends windows of data, and each window replaces what Kansei held for that type and time,
 * so sending a window again is harmless and picks up data deleted or added late (an Apple Watch syncs hours later).
 *
 * - Step counts, distance and the other running totals, and heart rate, weight and the other measurements, arrive as
 *   hourly buckets. HealthKit makes them, so a step counted by both the iPhone and the Watch is counted once.
 * - Sleep and workouts arrive as their samples, with the app or device that recorded them.
 *
 * Agents read it with health_overview and health_data, and only agents the owner allowed (AgentConfig.health).
 */

export class HealthError extends Error {}

/** The most a single upload may carry. The app sends large backfills in pieces. */
export const MAX_HEALTH_ITEMS = 50_000;
export const MAX_HEALTH_BODY = 16 * 1024 * 1024;

type Cumulative = (typeof HEALTH_CUMULATIVE)[number];
type Discrete = (typeof HEALTH_DISCRETE)[number];
const isCumulative = (type: HealthType): type is Cumulative => (HEALTH_CUMULATIVE as readonly string[]).includes(type);
const isDiscrete = (type: HealthType): type is Discrete => (HEALTH_DISCRETE as readonly string[]).includes(type);

/** How each type is shown. `scale` turns the stored unit into the shown one (metres into km). */
const UNITS: Record<HealthType, { unit: string; digits: number; scale?: number }> = {
  steps: { unit: 'steps', digits: 0 },
  distance: { unit: 'km', digits: 2, scale: 1 / 1000 },
  active_energy: { unit: 'kcal', digits: 0 },
  exercise_minutes: { unit: 'min', digits: 0 },
  flights: { unit: 'floors', digits: 0 },
  heart_rate: { unit: 'bpm', digits: 0 },
  resting_heart_rate: { unit: 'bpm', digits: 0 },
  hrv: { unit: 'ms', digits: 0 },
  respiratory_rate: { unit: 'breaths/min', digits: 1 },
  oxygen: { unit: '%', digits: 1 },
  weight: { unit: 'kg', digits: 1 },
  body_fat: { unit: '%', digits: 1 },
  vo2_max: { unit: 'ml/kg·min', digits: 1 },
  wrist_temperature: { unit: '°C', digits: 1 },
  sleep: { unit: '', digits: 0 },
  workouts: { unit: '', digits: 0 },
};

export const HEALTH_PERIODS = ['hour', 'day', 'week', 'month'] as const;
type Period = (typeof HEALTH_PERIODS)[number];
/** How far back health_data looks when no start is given, in days. */
const DEFAULT_DAYS: Record<Period, number> = { hour: 1, day: 13, week: 7 * 12 - 1, month: 365 };
/** The most rows one answer lists. */
const MAX_ROWS = 400;

interface BucketRow { type: string; start: string; value: number | null; avg: number | null; min: number | null; max: number | null }
interface SampleRow { id: string; type: string; start: string; end: string; data: string }
interface SleepData { stage: SleepStage; source: string }
interface WorkoutData { activity: string; duration: number; energy?: number; distance?: number; source: string }

// ─── Reading what the app sends ─────────────────────────────────────────────────────────────────────────────────────

const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HealthError(`${what} must be an object.`);
  return value as Record<string, unknown>;
};
const label = (value: unknown, what: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim()) throw new HealthError(`${what} is required.`);
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
};
const instant = (value: unknown, what: string): string => {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw new HealthError(`${what} must be a date and time (ISO 8601).`);
  return new Date(time).toISOString();
};
const number = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new HealthError(`${what} must be a number.`);
  return value;
};
const optionalNumber = (value: unknown, what: string): number | undefined => (value == null ? undefined : number(value, what));

const validTimeZone = (zone: unknown): string | null => {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return null;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: zone }); return zone; } catch { return null; }
};
const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

interface Batch { type: HealthType; from: string; to: string; buckets: BucketRow[]; samples: SampleRow[] }

function readBatch(raw: unknown, index: number): Batch {
  const input = record(raw, `Batch ${index + 1}`);
  const type = input.type as HealthType;
  if (!HEALTH_TYPES.includes(type)) throw new HealthError(`Batch ${index + 1} has an unknown type: ${String(input.type)}.`);
  const from = instant(input.from, `${type}: from`);
  const to = instant(input.to, `${type}: to`);
  if (from >= to) throw new HealthError(`${type}: "from" must come before "to".`);
  if (!Array.isArray(input.items)) throw new HealthError(`${type}: items must be a list.`);
  const batch: Batch = { type, from, to, buckets: [], samples: [] };
  for (const [position, rawItem] of input.items.entries()) {
    const item = record(rawItem, `${type} item ${position + 1}`);
    const what = `${type} item ${position + 1}`;
    const start = instant(item.start, `${what}: start`);
    if (start < from || start >= to) throw new HealthError(`${what} starts outside its batch's window.`);
    if (isCumulative(type)) {
      batch.buckets.push({ type, start, value: number(item.value, `${what}: value`), avg: null, min: null, max: null });
    } else if (isDiscrete(type)) {
      batch.buckets.push({ type, start, value: null, avg: number(item.avg, `${what}: avg`), min: number(item.min, `${what}: min`), max: number(item.max, `${what}: max`) });
    } else {
      const id = label(item.id, `${what}: id`, 100);
      const end = instant(item.end, `${what}: end`);
      if (end < start) throw new HealthError(`${what} ends before it starts.`);
      const source = typeof item.source === 'string' && item.source.trim() ? label(item.source, 'source', 80) : 'Unknown';
      let data: SleepData | WorkoutData;
      if (type === 'sleep') {
        if (!SLEEP_STAGES.includes(item.stage as SleepStage)) throw new HealthError(`${what}: unknown sleep stage ${String(item.stage)}.`);
        data = { stage: item.stage as SleepStage, source };
      } else {
        const energy = optionalNumber(item.energy, `${what}: energy`);
        const distance = optionalNumber(item.distance, `${what}: distance`);
        data = {
          activity: label(item.activity, `${what}: activity`, 80), duration: Math.max(0, number(item.duration, `${what}: duration`)), source,
          ...(energy !== undefined ? { energy } : {}), ...(distance !== undefined ? { distance } : {}),
        };
      }
      batch.samples.push({ id, type, start, end, data: JSON.stringify(data) });
    }
  }
  return batch;
}

// ─── Local time ─────────────────────────────────────────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.DateTimeFormat>();
/** The owner's local date ("2026-11-23") and hour ("07") of an instant. */
function local(iso: string | number | Date, timeZone: string): { date: string; hour: string; minute: string } {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: parts.hour!, minute: parts.minute! };
}
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** The Monday of the week a local date is in. */
const monday = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
function periodKey(iso: string, period: Period, timeZone: string): string {
  const { date, hour } = local(iso, timeZone);
  if (period === 'hour') return `${date} ${hour}:00`;
  if (period === 'week') return `week of ${monday(date)}`;
  if (period === 'month') return date.slice(0, 7);
  return date;
}
/** A day the agent named: "2026-11-23", or any date and time, read as the owner's local date. */
function dayOf(value: unknown, what: string, timeZone: string): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw new HealthError(`"${what}" must be a date such as 2026-11-23.`);
  return local(time, timeZone).date;
}

const duration = (minutes: number) => {
  const rounded = Math.round(minutes);
  return rounded >= 60 ? `${Math.floor(rounded / 60)}h ${String(rounded % 60).padStart(2, '0')}m` : `${rounded}m`;
};
const shown = (type: HealthType, value: number) => {
  const { scale = 1, digits } = UNITS[type];
  return (value * scale).toFixed(digits);
};

// ─── Sleep ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const ASLEEP: SleepStage[] = ['asleep', 'core', 'deep', 'rem'];
interface Night { night: string; source: string; asleep: number; inBed: number; awake: number; stages: Partial<Record<SleepStage, number>>; bed: string; wake: string }

/**
 * Each night's sleep, by the local date the owner woke up on (naps count to that day too). Several apps and devices
 * often record the same night, so the one that recorded the most sleep is used, rather than adding them up.
 */
function nights(rows: SampleRow[], timeZone: string): Night[] {
  const bySource = new Map<string, Night>();
  for (const row of rows) {
    const data = JSON.parse(row.data) as SleepData;
    const night = local(row.end, timeZone).date;
    const key = `${night}\u0000${data.source}`;
    const entry = bySource.get(key) ?? { night, source: data.source, asleep: 0, inBed: 0, awake: 0, stages: {}, bed: row.start, wake: row.end };
    const minutes = (Date.parse(row.end) - Date.parse(row.start)) / 60_000;
    entry.stages[data.stage] = (entry.stages[data.stage] ?? 0) + minutes;
    if (ASLEEP.includes(data.stage)) entry.asleep += minutes;
    if (data.stage === 'in_bed') entry.inBed += minutes;
    if (data.stage === 'awake') entry.awake += minutes;
    if (row.start < entry.bed) entry.bed = row.start;
    if (row.end > entry.wake) entry.wake = row.end;
    bySource.set(key, entry);
  }
  const best = new Map<string, Night>();
  for (const entry of bySource.values()) {
    const current = best.get(entry.night);
    const score = (night: Night) => night.asleep * 10 + night.inBed;
    if (!current || score(entry) > score(current)) best.set(entry.night, entry);
  }
  return [...best.values()].sort((a, b) => a.night.localeCompare(b.night));
}
function describeNight(night: Night, timeZone: string): string {
  const clock = (iso: string) => { const { hour, minute } = local(iso, timeZone); return `${hour}:${minute}`; };
  const stages = (['core', 'deep', 'rem'] as const).filter((stage) => night.stages[stage]).map((stage) => `${stage} ${duration(night.stages[stage]!)}`);
  const asleep = night.asleep ? `${duration(night.asleep)} asleep` : `${duration(night.inBed)} in bed (no sleep stages recorded)`;
  return `${night.night}  ${asleep}${stages.length ? ` (${stages.join(', ')})` : ''}${night.awake ? `, awake ${duration(night.awake)}` : ''}, ${clock(night.bed)}–${clock(night.wake)} [${night.source}]`;
}

// ─── The store ──────────────────────────────────────────────────────────────────────────────────────────────────────

export class Health {
  constructor(private readonly store: Store, private readonly bus: Bus) {
    migrate(store.db, `
      create table if not exists health_buckets (
        type text not null, start text not null, value real, avg real, min real, max real, primary key (type, start));
      create table if not exists health_samples (id text primary key, type text not null, start text not null, end text not null, data text not null);
      create index if not exists health_samples_time on health_samples (type, start);
      create table if not exists health_devices (id text primary key, name text not null, time_zone text not null, last_sync text not null);
    `);
  }

  /** Saves an upload from the app: `{ device: { id, name, timeZone }, batches: [{ type, from, to, items }] }`. */
  ingest(raw: unknown): HealthStatus {
    const input = record(raw, 'The upload');
    const device = record(input.device, 'device');
    const deviceId = label(device.id, 'device.id', 100);
    const deviceName = label(device.name, 'device.name', 80);
    const timeZone = validTimeZone(device.timeZone) ?? systemTimeZone();
    if (!Array.isArray(input.batches)) throw new HealthError('batches must be a list.');
    const batches = input.batches.map(readBatch);
    const items = batches.reduce((sum, batch) => sum + batch.buckets.length + batch.samples.length, 0);
    if (items > MAX_HEALTH_ITEMS) throw new HealthError(`Send at most ${MAX_HEALTH_ITEMS} items at a time.`);
    const { db } = this.store;
    db.transaction(() => {
      for (const batch of batches) {
        const table = isCumulative(batch.type) || isDiscrete(batch.type) ? 'health_buckets' : 'health_samples';
        db.run(`delete from ${table} where type = ? and start >= ? and start < ?`, [batch.type, batch.from, batch.to]);
        for (const bucket of batch.buckets) {
          db.run('insert or replace into health_buckets (type, start, value, avg, min, max) values (?,?,?,?,?,?)',
            [bucket.type, bucket.start, bucket.value, bucket.avg, bucket.min, bucket.max]);
        }
        for (const sample of batch.samples) {
          db.run('insert or replace into health_samples (id, type, start, end, data) values (?,?,?,?,?)', [sample.id, sample.type, sample.start, sample.end, sample.data]);
        }
      }
      db.run(`insert into health_devices (id, name, time_zone, last_sync) values (?,?,?,?)
        on conflict (id) do update set name = excluded.name, time_zone = excluded.time_zone, last_sync = excluded.last_sync`,
        [deviceId, deviceName, timeZone, new Date().toISOString()]);
    })();
    return this.#changed();
  }

  status(): HealthStatus {
    const { db } = this.store;
    const devices = db.query<{ id: string; name: string; last_sync: string }, []>('select id, name, last_sync from health_devices order by last_sync desc').all()
      .map((row): HealthDevice => ({ id: row.id, name: row.name, lastSync: row.last_sync }));
    const found = [
      ...db.query<{ type: string; first: string; last: string; count: number }, []>('select type, min(start) as first, max(start) as last, count(*) as count from health_buckets group by type').all(),
      ...db.query<{ type: string; first: string; last: string; count: number }, []>('select type, min(start) as first, max(end) as last, count(*) as count from health_samples group by type').all(),
    ];
    const types = HEALTH_TYPES.flatMap((type): HealthTypeInfo[] => {
      const row = found.find((candidate) => candidate.type === type);
      return row ? [{ type, first: row.first, last: row.last, count: row.count }] : [];
    });
    return { devices, types };
  }

  /** Deletes every bit of health data Kansei holds. The app sends it again only if it is still turned on there. */
  clear(): HealthStatus {
    this.store.db.exec('delete from health_buckets; delete from health_samples; delete from health_devices;');
    return this.#changed();
  }

  /** The owner's time zone, as the device that sent data last reported it. Days are counted in it. */
  timeZone(): string {
    const zone = this.store.db.query<{ time_zone: string }, []>('select time_zone from health_devices order by last_sync desc limit 1').get()?.time_zone;
    return validTimeZone(zone) ?? systemTimeZone();
  }

  #changed(): HealthStatus {
    const status = this.status();
    this.bus.emit('health', status);
    return status;
  }

  #buckets(type: HealthType, from: string, to: string): BucketRow[] {
    return this.store.db.query<BucketRow, [string, string, string]>('select * from health_buckets where type = ? and start >= ? and start < ? order by start').all(type, from, to);
  }
  #samples(type: HealthType, from: string, to: string, by: 'start' | 'end' = 'start'): SampleRow[] {
    return this.store.db.query<SampleRow, [string, string, string]>(`select * from health_samples where type = ? and ${by} >= ? and ${by} < ? order by start`).all(type, from, to);
  }

  /**
   * One type over a range of the owner's local days (both included), by hour, day, week or month, as a small table
   * an agent can read. Days default to the recent past.
   */
  data(args: Record<string, unknown>): string {
    const type = args.type as HealthType;
    if (!HEALTH_TYPES.includes(type)) throw new HealthError(`"type" must be one of: ${HEALTH_TYPES.join(', ')}.`);
    const period: Period = args.period == null ? 'day' : HEALTH_PERIODS.includes(args.period as Period) ? args.period as Period : (() => { throw new HealthError(`"period" must be one of: ${HEALTH_PERIODS.join(', ')}.`); })();
    const timeZone = this.timeZone();
    const today = local(Date.now(), timeZone).date;
    const last = dayOf(args.to, 'to', timeZone) ?? today;
    const first = dayOf(args.from, 'from', timeZone) ?? addDays(last, -DEFAULT_DAYS[period]);
    if (first > last) throw new HealthError('"from" must not come after "to".');
    // Read a day either side in UTC, then keep what falls on the owner's local days.
    const from = new Date(Date.parse(`${first}T00:00:00Z`) - 36 * 3_600_000).toISOString();
    const to = new Date(Date.parse(`${addDays(last, 1)}T00:00:00Z`) + 36 * 3_600_000).toISOString();
    const within = (iso: string) => { const { date } = local(iso, timeZone); return date >= first && date <= last; };
    const { unit } = UNITS[type];
    const head = `${HEALTH_NAMES[type]}${type === 'hrv' ? ' (SDNN)' : ''}${unit ? ` (${unit})` : ''}, by ${period}, ${first} to ${last}, times in ${timeZone}.`;
    let lines: string[];

    if (type === 'sleep') {
      const all = nights(this.#samples('sleep', from, to, 'end').filter((row) => within(row.end)), timeZone);
      if (period === 'hour' || period === 'day') {
        lines = all.map((night) => describeNight(night, timeZone));
      } else {
        const groups = new Map<string, Night[]>();
        for (const night of all) {
          const key = period === 'week' ? `week of ${monday(night.night)}` : night.night.slice(0, 7);
          groups.set(key, [...(groups.get(key) ?? []), night]);
        }
        lines = [...groups].map(([key, group]) => {
          const average = (pick: (night: Night) => number) => group.reduce((sum, night) => sum + pick(night), 0) / group.length;
          return `${key}  ${group.length} night${group.length === 1 ? '' : 's'}, on average ${duration(average((night) => night.asleep))} asleep (deep ${duration(average((night) => night.stages.deep ?? 0))}, REM ${duration(average((night) => night.stages.rem ?? 0))})`;
        });
      }
    } else if (type === 'workouts') {
      const rows = this.#samples('workouts', from, to).filter((row) => within(row.start)).map((row) => ({ row, data: JSON.parse(row.data) as WorkoutData }));
      const extras = (data: { energy?: number; distance?: number }) => [
        data.distance ? `${(data.distance / 1000).toFixed(2)} km` : '', data.energy ? `${Math.round(data.energy)} kcal` : '',
      ].filter(Boolean).join(', ');
      if (period === 'hour' || period === 'day') {
        lines = rows.map(({ row, data }) => {
          const { date, hour, minute } = local(row.start, timeZone);
          const more = extras(data);
          return `${date} ${hour}:${minute}  ${data.activity}, ${duration(data.duration / 60)}${more ? `, ${more}` : ''} [${data.source}]`;
        });
      } else {
        const groups = new Map<string, { count: number; minutes: number; energy: number; distance: number; activities: Map<string, number> }>();
        for (const { row, data } of rows) {
          const key = periodKey(row.start, period, timeZone);
          const group = groups.get(key) ?? { count: 0, minutes: 0, energy: 0, distance: 0, activities: new Map() };
          group.count += 1; group.minutes += data.duration / 60; group.energy += data.energy ?? 0; group.distance += data.distance ?? 0;
          group.activities.set(data.activity, (group.activities.get(data.activity) ?? 0) + 1);
          groups.set(key, group);
        }
        lines = [...groups].map(([key, group]) => {
          const more = extras(group);
          const kinds = [...group.activities].map(([activity, count]) => `${activity} ×${count}`).join(', ');
          return `${key}  ${group.count} workout${group.count === 1 ? '' : 's'}, ${duration(group.minutes)}${more ? `, ${more}` : ''}: ${kinds}`;
        });
      }
    } else {
      const groups = new Map<string, BucketRow[]>();
      for (const row of this.#buckets(type, from, to)) {
        if (!within(row.start)) continue;
        const key = periodKey(row.start, period, timeZone);
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      if (isCumulative(type)) {
        lines = [...groups].map(([key, rows]) => {
          const total = rows.reduce((sum, row) => sum + (row.value ?? 0), 0);
          if (period === 'week' || period === 'month') {
            const days = new Set(rows.map((row) => local(row.start, timeZone).date)).size;
            return `${key}  total ${shown(type, total)}, ${shown(type, total / days)} a day over ${days} day${days === 1 ? '' : 's'} with data`;
          }
          return `${key}  ${shown(type, total)}`;
        });
      } else {
        lines = [...groups].map(([key, rows]) => {
          const average = rows.reduce((sum, row) => sum + (row.avg ?? 0), 0) / rows.length;
          const low = Math.min(...rows.map((row) => row.min ?? Infinity));
          const high = Math.max(...rows.map((row) => row.max ?? -Infinity));
          if (rows.length === 1 && low === high) return `${key}  ${shown(type, average)}`;
          return `${key}  average ${shown(type, average)}, min ${shown(type, low)}, max ${shown(type, high)}`;
        });
      }
    }
    if (!lines.length) return `${head}\nNo data in this range.${this.status().devices.length ? '' : ` ${NOTHING_SENT}`}`;
    const cut = lines.length > MAX_ROWS ? `\n… ${lines.length - MAX_ROWS} more rows. Ask for a shorter range or a longer period.` : '';
    return `${head}\n${lines.slice(0, MAX_ROWS).join('\n')}${cut}`;
  }

  /** What there is, and the latest of it, for an agent to start from. */
  overview(): string {
    const status = this.status();
    if (!status.devices.length) return NOTHING_SENT;
    const timeZone = this.timeZone();
    const when = (iso: string) => { const { date, hour, minute } = local(iso, timeZone); return `${date} ${hour}:${minute}`; };
    const day = (iso: string) => local(iso, timeZone).date;
    const today = local(Date.now(), timeZone).date;
    const lines = [
      `Apple Health data sent from ${status.devices.map((device) => `${device.name} (last sent ${when(device.lastSync)})`).join(', ')}. Times are in ${timeZone}.`,
      '', 'What Kansei has (type: first to last day):',
      ...status.types.map((info) => `- ${info.type} — ${HEALTH_NAMES[info.type]}: ${day(info.first)} to ${day(info.last)}`),
    ];
    const todays = HEALTH_CUMULATIVE.flatMap((type) => {
      const total = this.#buckets(type, new Date(Date.now() - 36 * 3_600_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString())
        .filter((row) => day(row.start) === today).reduce((sum, row) => sum + (row.value ?? 0), 0);
      return total ? [`${HEALTH_NAMES[type].toLowerCase()} ${shown(type, total)} ${UNITS[type].unit}`] : [];
    });
    if (todays.length) lines.push('', `Today so far: ${todays.join(', ')}.`);
    const lastNight = nights(this.#samples('sleep', new Date(Date.now() - 3 * 86_400_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString(), 'end'), timeZone).at(-1);
    if (lastNight) lines.push(`Latest sleep: ${describeNight(lastNight, timeZone)}`);
    const latest = HEALTH_DISCRETE.flatMap((type) => {
      const row = this.store.db.query<BucketRow, [string]>('select * from health_buckets where type = ? order by start desc limit 1').get(type);
      return row ? [`${HEALTH_NAMES[type].toLowerCase()} ${shown(type, row.avg ?? 0)} ${UNITS[type].unit} (${day(row.start)})`] : [];
    });
    if (latest.length) lines.push(`Latest readings: ${latest.join(', ')}.`);
    const workout = this.store.db.query<SampleRow, []>(`select * from health_samples where type = 'workouts' order by start desc limit 1`).get();
    if (workout) {
      const data = JSON.parse(workout.data) as WorkoutData;
      lines.push(`Latest workout: ${data.activity}, ${duration(data.duration / 60)}, ${when(workout.start)}.`);
    }
    lines.push('', 'Use health_data for any type over a range of days, by hour, day, week or month.');
    return lines.join('\n');
  }
}

const NOTHING_SENT = 'No Apple Health data has been sent to Kansei yet. The owner turns it on in the Kansei app on their iPhone or iPad: Settings → Apple Health.';

/** The tools an agent the owner allowed to read Apple Health gets. */
export function healthTools(health: Health) {
  return [
    {
      name: 'health_overview',
      description: 'Summarises the Apple Health data the owner\'s iPhone or iPad sends to Kansei: which kinds there are and for which days, today\'s totals, the latest sleep, readings and workout. Start here before health_data. This is the owner\'s private health data: use it only for what they ask, and do not copy it into the Workspace or other chats unless they ask.',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      handler: () => health.overview(),
    },
    {
      name: 'health_data',
      description: `Reads one kind of the owner's Apple Health data over a range of days, by hour, day, week or month. Totals (${HEALTH_CUMULATIVE.join(', ')}) are summed; readings (${HEALTH_DISCRETE.join(', ')}) give average, min and max; sleep is given per night (the day the owner woke up), using the device that recorded the most sleep; workouts are listed one by one by day, or totalled by week or month. Days are the owner's local days.`,
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['type'],
        properties: {
          type: { type: 'string', enum: HEALTH_TYPES },
          from: { type: 'string', description: 'First day, e.g. "2026-11-01". Default: 2 days back by hour, 2 weeks by day, 12 weeks by week, a year by month.' },
          to: { type: 'string', description: 'Last day, included. Default: today.' },
          period: { type: 'string', enum: HEALTH_PERIODS, description: 'Default: day.' },
        },
      },
      handler: (args: Record<string, unknown>) => health.data(args),
    },
  ];
}
