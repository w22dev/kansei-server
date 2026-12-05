import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseBreakdown, folderSizes, measure, measureInWorker, STORAGE_CACHE_MS, StorageMeter, tableCategory, type Measurement } from '../src/server/storage.ts';
import { formatSize, STORAGE_CATEGORIES, type PublicAgent, type StorageInfo } from '../src/server/types.ts';
import { createTestApp, type TestApp } from './helpers.ts';

const scratch = mkdtempSync(join(tmpdir(), 'kansei-storage-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Every byte of every file under `path`, as `ls` would add them up, links counted as links. */
function bytesOnDisk(path: string): number {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, entry) => sum + bytesOnDisk(join(path, entry)), 0);
}

const sum = (shares: Partial<Record<string, number>>) => Object.values(shares).reduce<number>((all, amount) => all + (amount ?? 0), 0);

/**
 * A database shaped like Kansei's, with far more Apple Health than chat. With `wal`, it is left with its last writes
 * still in the write-ahead log, as a running Kansei's often is.
 */
function sampleDatabase(file: string, wal = false): Database {
  const db = new Database(file, { create: true });
  if (wal) db.exec('pragma journal_mode = wal; pragma wal_autocheckpoint = 0');
  db.exec(`
    create table messages (seq integer primary key autoincrement, id text not null unique, agent_id text not null, text text not null);
    create index messages_thread on messages (agent_id, seq);
    create table settings (key text primary key, value text not null);
    create table health_buckets (type text not null, start text not null, value real, primary key (type, start));
    create table health_samples (id text primary key, type text not null, data text not null);
  `);
  db.transaction(() => {
    for (let i = 0; i < 200; i++) db.run('insert into messages (id, agent_id, text) values (?, ?, ?)', [`m${i}`, 'a', 'hello '.repeat(20)]);
    for (let i = 0; i < 4000; i++) db.run('insert into health_buckets values (?, ?, ?)', ['steps', new Date(i * 3_600_000).toISOString(), i]);
    for (let i = 0; i < 1000; i++) db.run('insert into health_samples values (?, ?, ?)', [`s${i}`, 'sleep', JSON.stringify({ stage: 'core', note: 'x'.repeat(100) })]);
    db.run(`insert into settings values ('theme', 'mono')`);
  })();
  return db;
}

describe('the database by category', () => {
  test('tables count as chats, Apple Health or other', () => {
    expect(tableCategory('messages')).toBe('chats');
    expect(tableCategory('health_buckets')).toBe('health');
    expect(tableCategory('health_devices')).toBe('health');
    expect(tableCategory('attachments')).toBe('other');
    expect(tableCategory('settings')).toBe('other');
    expect(tableCategory('sqlite_schema')).toBe('other');
  });

  test('measured with dbstat: every page once, indexes with their tables, adding up to the file', () => {
    const file = join(scratch, 'dbstat.db');
    const db = sampleDatabase(file);
    const size = statSync(file).size;
    const { bytes, method } = databaseBreakdown(db, size);
    expect(method).toBe('dbstat');
    expect(sum(bytes)).toBe(size);
    // The health tables' automatic primary-key indexes are Apple Health's too, so it is by far the largest.
    const pages = db.query<{ name: string; bytes: number }, []>(`select name, sum(pgsize) as bytes from dbstat where aggregate = 1 group by name`).all();
    expect(bytes.health).toBe(pages.filter((page) => page.name.includes('health_')).reduce((all, page) => all + page.bytes, 0));
    expect(bytes.chats).toBe(pages.filter((page) => ['messages', 'messages_thread', 'sqlite_autoindex_messages_1'].includes(page.name)).reduce((all, page) => all + page.bytes, 0));
    expect(bytes.health!).toBeGreaterThan(bytes.chats! * 3);
    db.close();
  });

  test('estimated without dbstat: column lengths, scaled to the file', () => {
    const file = join(scratch, 'estimate.db');
    const db = sampleDatabase(file);
    const size = statSync(file).size;
    const { bytes, method } = databaseBreakdown(db, size, false);
    expect(method).toBe('estimate');
    expect(sum(bytes)).toBe(size);
    expect(bytes.health!).toBeGreaterThan(bytes.chats! * 3);
    expect(bytes.other!).toBeLessThan(bytes.chats!);
    // Close to what dbstat measures.
    expect(Math.abs(bytes.health! - databaseBreakdown(db, size).bytes.health!) / size).toBeLessThan(0.15);
    db.close();
  });

  test('measured pages never count for more than the bytes they are given', () => {
    const db = sampleDatabase(join(scratch, 'small.db'));
    const { bytes } = databaseBreakdown(db, 10_000);
    expect(sum(bytes)).toBe(10_000);
    expect(Object.values(bytes).every((amount) => amount! >= 0)).toBe(true);
    db.close();
  });

  test('an empty database is all "other"', () => {
    const db = new Database(':memory:');
    expect(databaseBreakdown(db, 4096, false).bytes).toEqual({ other: 4096 });
    db.close();
  });
});

describe('the Kansei folder by category', () => {
  /** A Kansei folder with its database still writing to the log, a Workspace with history, and the rest. */
  function sampleHome(): { home: string; db: Database } {
    const home = mkdtempSync(join(scratch, 'home-'));
    const db = sampleDatabase(join(home, 'kansei.db'), true);
    mkdirSync(join(home, 'workspaces/main/.git/objects'), { recursive: true });
    mkdirSync(join(home, 'workspaces/main/data'), { recursive: true });
    mkdirSync(join(home, 'attachments/a1/f1'), { recursive: true });
    mkdirSync(join(home, 'secrets'));
    writeFileSync(join(home, 'workspaces/main/index.html'), 'w'.repeat(1000));
    writeFileSync(join(home, 'workspaces/main/data/notes.json'), 'd'.repeat(500));
    writeFileSync(join(home, 'workspaces/main/.git/objects/pack'), 'g'.repeat(700));
    writeFileSync(join(home, 'attachments/a1/f1/shot.png'), 'p'.repeat(4000));
    writeFileSync(join(home, 'secrets/token'), 's'.repeat(40));
    writeFileSync(join(home, 'server.log'), 'l'.repeat(300));
    return { home, db };
  }

  test('with writes still in the log, the categories add up to the bytes on disk', () => {
    const { home, db } = sampleHome();
    // The log holds the latest pages: counting both it and every page dbstat reads through it once counted them twice.
    expect(statSync(join(home, 'kansei.db-wal')).size).toBeGreaterThan(100_000);
    const attachments = 4000;
    for (const useDbstat of [true, false]) {
      const measured = measure({ home, database: join(home, 'kansei.db'), useDbstat });
      expect(sum(measured.bytes) + attachments).toBe(bytesOnDisk(home));
      expect(measured.bytes.workspace).toBe(1500);
      expect(measured.bytes.history).toBe(700);
      expect(measured.bytes.health).toBeGreaterThan(measured.bytes.chats * 3);
    }
    // The same once the log is copied into the file.
    db.exec('pragma wal_checkpoint(truncate)');
    expect(sum(measure({ home, database: join(home, 'kansei.db'), useDbstat: true }).bytes) + attachments).toBe(bytesOnDisk(home));
    db.close();
  });

  test('a home written with a trailing slash, or through a link, counts the database once', () => {
    const { home, db } = sampleHome();
    const onDisk = bytesOnDisk(home) - 4000;
    expect(sum(measure({ home: `${home}/`, database: join(home, 'kansei.db'), useDbstat: true }).bytes)).toBe(onDisk);
    expect(sum(measure({ home, database: join(`${home}/`, 'kansei.db'), useDbstat: true }).bytes)).toBe(onDisk);
    const link = join(scratch, `link-${Date.now()}`);
    symlinkSync(home, link);
    expect(sum(measure({ home: link, database: join(home, 'kansei.db'), useDbstat: true }).bytes)).toBe(onDisk);
    expect(sum(measure({ home: `${link}/`, database: join(link, 'kansei.db'), useDbstat: true }).bytes)).toBe(onDisk);
    db.close();
  });

  test('links are not followed out of the folder', () => {
    const home = mkdtempSync(join(scratch, 'linked-'));
    const elsewhere = mkdtempSync(join(scratch, 'elsewhere-'));
    mkdirSync(join(elsewhere, '.git'));
    writeFileSync(join(elsewhere, '.git/pack'), 'g'.repeat(50_000));
    writeFileSync(join(elsewhere, 'index.html'), 'w'.repeat(20_000));
    writeFileSync(join(elsewhere, 'big.log'), 'l'.repeat(30_000));
    mkdirSync(join(home, 'workspaces'));
    symlinkSync(elsewhere, join(home, 'workspaces/main'));
    symlinkSync(join(elsewhere, 'big.log'), join(home, 'server.log'));
    const sizes = folderSizes(home, new Set());
    // Only the links themselves, a few bytes each.
    expect(sizes.history).toBe(0);
    expect(sizes.workspace).toBe(lstatSync(join(home, 'workspaces/main')).size);
    expect(sizes.rest).toBe(lstatSync(join(home, 'server.log')).size);
    expect(sizes.workspace + sizes.rest).toBe(bytesOnDisk(home));
  });

  test('a worker measures the same, without holding up the main thread', async () => {
    const { home, db } = sampleHome();
    const many = join(home, 'workspaces/main/many');
    mkdirSync(many);
    for (let i = 0; i < 8000; i++) writeFileSync(join(many, `f${i}`), 'x');
    const request = { home, database: join(home, 'kansei.db'), useDbstat: true };

    // The longest the main thread goes without running a timer while the measurement is taken.
    const stall = async (task: () => Promise<unknown>) => {
      let last = performance.now();
      let longest = 0;
      const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await task();
      // Let the timer run once more, to see the gap a blocking task left.
      await new Promise((resolve) => setTimeout(resolve, 5));
      clearInterval(timer);
      return longest;
    };
    let fromWorker: Measurement | undefined;
    const inWorker = await stall(async () => { fromWorker = await measureInWorker(request); });
    const onMainThread = await stall(async () => { measure(request); });
    // The disk's free space moves on its own between the two.
    const { free: _free, ...same } = measure(request);
    expect({ ...fromWorker, free: undefined }).toEqual({ ...same, free: undefined });
    expect(onMainThread).toBeGreaterThan(inWorker);
    expect(inWorker).toBeLessThan(50);
    console.log(`longest wait for the main thread: ${inWorker.toFixed(1)} ms with the worker, ${onMainThread.toFixed(1)} ms without`);
    db.close();
  });
});

describe('the meter', () => {
  const sample = (workspace: number): Measurement => ({ bytes: { chats: 1, health: 2, workspace, history: 3, other: 4 }, free: 1000, method: 'dbstat' });

  /** A meter whose measurements are counted and finish when the test says. */
  function meter() {
    let now = 0;
    let workspace = 100;
    const runs: (() => void)[] = [];
    const storage = new StorageMeter('/home', '/home/kansei.db', () => new Promise((resolve) => {
      const value = sample(workspace);
      runs.push(() => resolve(value));
    }), () => now);
    return {
      storage, runs,
      finish: async () => { runs.at(-1)!(); await Bun.sleep(0); },
      set: (time: number, size: number) => { now = time; workspace = size; },
    };
  }

  test('one measurement at a time; old ones are shown while a new one is taken', async () => {
    const { storage, runs, finish, set } = meter();
    // The first answer waits for the first measurement, and a second request joins it.
    const first = storage.breakdown(10);
    const second = storage.breakdown(20);
    expect(runs.length).toBe(1);
    await finish();
    expect((await first).bytes.workspace).toBe(100);
    expect((await second).bytes.attachments).toBe(20);
    expect((await first).total).toBe(1 + 2 + 100 + 3 + 4 + 10);

    // Within a minute: no new measurement.
    set(STORAGE_CACHE_MS, 200);
    expect((await storage.breakdown(10)).bytes.workspace).toBe(100);
    expect(runs.length).toBe(1);

    // After a minute: the old one at once, while a new one is taken.
    set(STORAGE_CACHE_MS + 1, 300);
    expect((await storage.breakdown(10)).bytes.workspace).toBe(100);
    expect(runs.length).toBe(2);
    await storage.breakdown(10);
    expect(runs.length).toBe(2);
    await finish();
    expect((await storage.breakdown(10)).bytes.workspace).toBe(300);
  });

  test('after something is deleted, the next answer waits for a new measurement', async () => {
    const { storage, runs, finish, set } = meter();
    const first = storage.breakdown(0);
    await finish();
    await first;
    set(1, 50);
    storage.invalidate();
    const next = storage.breakdown(0);
    expect(runs.length).toBe(2);
    await finish();
    expect((await next).bytes.workspace).toBe(50);
  });
});

describe('GET /api/storage', () => {
  let app: TestApp;
  beforeAll(async () => { app = await createTestApp(); });
  afterAll(() => app.close());
  const storage = async () => (await (await app.api('GET', '/api/storage?days=90')).json()) as StorageInfo;

  test('splits the data folder into the bar\'s categories', async () => {
    const agent = ((await (await app.api('POST', '/api/agents', { name: 'Lead', kind: 'command', config: { command: 'cat' } })).json()) as { agent: PublicAgent }).agent;
    await app.upload(agent.id, 'notes.md', 'n'.repeat(4000));
    const info = await storage();
    const breakdown = info.breakdown!;
    expect(Object.keys(breakdown.bytes).sort()).toEqual([...STORAGE_CATEGORIES].sort());
    expect(breakdown.bytes.attachments).toBe(info.files.bytes);
    expect(breakdown.bytes.attachments).toBe(4000);
    // The Workspace starts with its template, committed.
    expect(breakdown.bytes.workspace).toBeGreaterThan(0);
    expect(breakdown.bytes.history).toBeGreaterThan(0);
    expect(breakdown.bytes.chats).toBeGreaterThan(0);
    expect(breakdown.total).toBe(Object.values(breakdown.bytes).reduce((all, amount) => all + amount, 0));
    expect(typeof breakdown.free).toBe('number');
    expect(breakdown.database).toBe('dbstat');
  });

  test('deleting the Apple Health data shows at once', async () => {
    app.core.store.db.transaction(() => {
      for (let i = 0; i < 3000; i++) app.core.store.db.run('insert into health_buckets (type, start, value) values (?, ?, ?)', ['steps', new Date(i * 3_600_000).toISOString(), i]);
    })();
    app.core.storageMeter.invalidate();
    const before = (await storage()).breakdown!.bytes.health;
    expect(before).toBeGreaterThan(50_000);
    expect((await app.api('DELETE', '/api/health')).status).toBe(200);
    expect((await storage()).breakdown!.bytes.health).toBeLessThan(before / 4);
  });

  test('a deletion during a measurement is not hidden by it', async () => {
    const meter = app.core.storageMeter;
    const real = meter.run;
    // A measurement that reads the folder at once and answers when the test says, as a slow one would.
    let release: () => void = () => {};
    meter.run = async (request) => {
      const measured = measure(request);
      await new Promise<void>((resolve) => { release = resolve; });
      return measured;
    };
    try {
      app.core.store.db.transaction(() => {
        for (let i = 0; i < 3000; i++) app.core.store.db.run('insert into health_buckets (type, start, value) values (?, ?, ?)', ['steps', new Date(i * 3_600_000).toISOString(), i]);
      })();
      meter.invalidate();
      // Asked before the deletion: its measurement has read the Health data.
      const early = storage();
      await Bun.sleep(20);
      expect((await app.api('DELETE', '/api/health')).status).toBe(200);
      // Asked after it: must not join the measurement that started before.
      meter.run = real;
      const late = storage();
      release();
      const [before, after] = [(await early).breakdown!.bytes.health, (await late).breakdown!.bytes.health];
      expect(before).toBeGreaterThan(50_000);
      expect(after).toBeLessThan(before / 4);
    } finally {
      meter.run = real;
    }
  });

  test('a worker that stops without answering does not hold up the next request', async () => {
    const meter = app.core.storageMeter;
    const real = meter.run;
    const dying = join(scratch, 'dying-worker.ts');
    writeFileSync(dying, 'self.onmessage = () => process.exit(3);\n');
    let started = 0;
    meter.run = (request) => { started++; return measureInWorker(request, dying); };
    try {
      meter.invalidate();
      // Two requests share the one failed measurement, and both answer, without the bar.
      const [first, second] = await Promise.all([storage(), storage()]);
      expect(started).toBe(1);
      expect(first.breakdown).toBeUndefined();
      expect(second.breakdown).toBeUndefined();
      expect(first.files.bytes).toBe(4000);
      // The next request starts another worker.
      meter.run = (request) => { started++; return real(request); };
      expect((await storage()).breakdown!.total).toBeGreaterThan(0);
      expect(started).toBe(2);
    } finally {
      meter.run = real;
    }
  });
});

test('a worker that exits, crashes or never answers fails its measurement', async () => {
  const home = mkdtempSync(join(scratch, 'workers-'));
  const request = { home, database: join(home, 'kansei.db'), useDbstat: true };
  new Database(request.database, { create: true }).close();
  const script = (name: string, code: string) => { const file = join(scratch, name); writeFileSync(file, code); return file; };
  await expect(measureInWorker(request, script('exits.ts', 'self.onmessage = () => process.exit(0);\n'))).rejects.toThrow('stopped before it answered');
  await expect(measureInWorker(request, script('throws.ts', 'self.onmessage = () => { throw new Error("broken"); };\n'))).rejects.toThrow();
  await expect(measureInWorker(request, script('silent.ts', 'self.onmessage = () => {};\n'), 200)).rejects.toThrow('took too long');
  expect((await measureInWorker(request)).method).toBe('dbstat');
});

test('sizes reach gigabytes and terabytes, for the free space', () => {
  expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB');
  expect(formatSize(1.5 * 1024 ** 3)).toBe('1.5 GB');
  expect(formatSize(2 * 1024 ** 4)).toBe('2.0 TB');
});
