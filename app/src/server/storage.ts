import { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { StorageBreakdown, StorageCategory } from './types.ts';

/** How long one measurement of the database and the folders is shown before it is taken again. */
export const STORAGE_CACHE_MS = 60_000;

/** Where a table's rows (and its indexes) count: the chats, Apple Health, or the rest of the database. */
export function tableCategory(table: string): StorageCategory {
  if (table === 'messages') return 'chats';
  if (table.startsWith('health_')) return 'health';
  return 'other';
}

type DatabaseShares = Partial<Record<'chats' | 'health' | 'other', number>>;

/**
 * Shares out `diskBytes` (the database file and its write-ahead log, as they are on disk) between the chats, Apple
 * Health and the rest of the database.
 *
 * With SQLite's `dbstat` table (Bun's SQLite has it on a Mac) each table and index is measured by the pages it fills.
 * Those are the database as it now reads, wherever each page is (the file, or the log before a checkpoint copies it
 * over), so they fit in `diskBytes`; what is left (free pages, the log's own copies and headers) is "other". Without
 * dbstat, every table's column lengths are summed and scaled so that together they come to `diskBytes`, which leaves
 * the indexes out of the sums but in the total, shared out by the tables' sizes.
 *
 * Either way the shares add up to `diskBytes` exactly, so the database is never counted for more than it takes.
 */
export function databaseBreakdown(db: Database, diskBytes: number, useDbstat = true): { bytes: DatabaseShares; method: StorageBreakdown['database'] } {
  const tableOf = new Map(db.query<{ name: string; tbl_name: string }, []>(`select name, tbl_name from sqlite_master where type in ('table', 'index')`).all()
    .map((row) => [row.name, row.tbl_name]));
  const measured = new Map<'chats' | 'health' | 'other', number>();
  const add = (table: string, amount: number) => {
    const category = tableCategory(table) as 'chats' | 'health' | 'other';
    measured.set(category, (measured.get(category) ?? 0) + amount);
  };

  let method: StorageBreakdown['database'] = 'estimate';
  if (useDbstat) {
    try {
      const pages = db.query<{ name: string; bytes: number }, []>(`select name, sum(pgsize) as bytes from dbstat where aggregate = 1 group by name`).all();
      for (const page of pages) add(tableOf.get(page.name) ?? page.name, page.bytes);
      method = 'dbstat';
    } catch { /* This SQLite was built without dbstat: estimate instead. */ }
  }
  if (method === 'estimate') {
    for (const [name, table] of tableOf) {
      if (name !== table || name.startsWith('sqlite_')) continue;
      const quoted = `"${table.replace(/"/g, '""')}"`;
      const columns = db.query<{ name: string }, []>(`pragma table_info(${quoted})`).all();
      if (!columns.length) continue;
      const lengths = columns.map((column) => `coalesce(length("${column.name.replace(/"/g, '""')}"), 0)`).join(' + ');
      add(table, db.query<{ bytes: number | null }, []>(`select sum(${lengths}) as bytes from ${quoted}`).get()?.bytes ?? 0);
    }
  }
  return { bytes: fitTo(measured, diskBytes, method === 'estimate'), method };
}

/**
 * Makes the measured shares add up to `total`. Pages measured by dbstat are on disk already, so whatever they do not
 * account for is "other"; only if they somehow came to more than `total` are they scaled down. Estimated shares are
 * always scaled to `total`.
 */
function fitTo(measured: Map<'chats' | 'health' | 'other', number>, total: number, scale: boolean): DatabaseShares {
  const sum = [...measured.values()].reduce((all, amount) => all + amount, 0);
  if (!sum) return { other: total };
  const shares: DatabaseShares = {};
  if (!scale && sum <= total) {
    for (const [category, amount] of measured) shares[category] = amount;
    shares.other = (shares.other ?? 0) + total - sum;
    return shares;
  }
  let given = 0;
  for (const [category, amount] of measured) {
    if (category === 'other') continue;
    shares[category] = Math.floor((amount / sum) * total);
    given += shares[category]!;
  }
  shares.other = total - given;
  return shares;
}

/** Bytes found under the Kansei folder, by where they are. */
export interface FolderSizes {
  /** The Workspaces' files, their version history left out. */
  workspace: number;
  /** Each Workspace's git store (`workspaces/<id>/.git`). */
  history: number;
  /** Everything else that is not the database or the chat files: logs, secrets, usage readings, backgrounds. */
  rest: number;
}

/**
 * Walks the Kansei folder, never following a symbolic link: a link counts as the link itself, so a Workspace or
 * folder linked from elsewhere does not add what is outside. `skip` names top-level entries counted another way (the
 * database files, and the chat files, which the database keeps the sizes of).
 */
export function folderSizes(home: string, skip: ReadonlySet<string>): FolderSizes {
  const sizes: FolderSizes = { workspace: 0, history: 0, rest: 0 };
  const walk = (path: string, into: keyof FolderSizes, depth: number, inWorkspaces: boolean) => {
    let stat;
    try { stat = lstatSync(path); } catch { return; }
    if (!stat.isDirectory()) { sizes[into] += stat.size; return; }
    let entries: string[];
    try { entries = readdirSync(path); } catch { return; }
    for (const entry of entries) {
      // `workspaces/<id>/.git` is that Workspace's version history.
      const history = inWorkspaces && depth === 1 && entry === '.git';
      walk(join(path, entry), history ? 'history' : into, depth + 1, inWorkspaces);
    }
  };
  let entries: string[];
  try { entries = readdirSync(home); } catch { return sizes; }
  for (const entry of entries) {
    if (skip.has(entry)) continue;
    if (entry === 'workspaces') walk(join(home, entry), 'workspace', 0, true);
    else walk(join(home, entry), 'rest', 0, false);
  }
  return sizes;
}

/** The space left on the volume the data folder is on, or null when the system will not say. */
export function freeBytes(path: string): number | null {
  try {
    const stat = statfsSync(path);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch { return null; }
}

/** What one measurement found: everything but the chat files, which come from the database's records. */
export interface Measurement {
  bytes: Omit<Record<StorageCategory, number>, 'attachments'>;
  free: number | null;
  method: StorageBreakdown['database'];
}

/** What the worker is asked to measure. */
export interface MeasureRequest { home: string; database: string; useDbstat: boolean }

/** A path written one way, so two spellings of the same folder (a trailing slash, a linked parent) compare equal. */
function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/**
 * Measures the Kansei folder: the database (the file and its write-ahead log, each counted once) by category, the
 * Workspace and its history, and the rest of the folder. The chat files are left to the caller. Opens the database
 * read-only on a connection of its own, so it can run in a worker.
 */
export function measure(request: MeasureRequest): Measurement {
  const home = canonical(request.home);
  const database = canonical(request.database);
  const size = (file: string) => { try { return lstatSync(file).size; } catch { return 0; } };
  const db = new Database(database, { readonly: true });
  let shares: ReturnType<typeof databaseBreakdown>;
  try {
    shares = databaseBreakdown(db, size(database) + size(`${database}-wal`), request.useDbstat);
  } finally {
    db.close();
  }
  // The database files are counted above, and the chat files from the database. The shared-memory index (-shm) is
  // not in the database's pages, so it counts with the rest of the folder.
  const skip = new Set(['attachments']);
  if (dirname(database) === home) for (const name of [basename(database), `${basename(database)}-wal`]) skip.add(name);
  const folders = folderSizes(home, skip);
  return {
    bytes: { chats: shares.bytes.chats ?? 0, health: shares.bytes.health ?? 0, workspace: folders.workspace, history: folders.history, other: (shares.bytes.other ?? 0) + folders.rest },
    free: freeBytes(home),
    method: shares.method,
  };
}

/** How long a measurement may take before the worker is stopped and the request fails. */
export const MEASURE_TIMEOUT_MS = 120_000;

/** The worker that measures, as `new Worker` takes it. */
function storageWorker(): string {
  // The packed server (scripts/build-server.sh) finds the worker by the name it was built from; run from source,
  // Bun finds it next to this file.
  return Bun.main.startsWith('/$bunfs/') ? './storage-worker.ts' : new URL('./storage-worker.ts', import.meta.url).href;
}

/**
 * Runs `measure` in a worker, so walking a large folder or scanning the database never holds up other requests. Fails
 * if the worker reports an error, stops without answering, or takes longer than `timeout`. `script` stands in for the
 * worker in tests.
 */
export function measureInWorker(request: MeasureRequest, script = storageWorker(), timeout = MEASURE_TIMEOUT_MS): Promise<Measurement> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(script);
    let settled = false;
    const settle = (error: Error | null, measurement?: Measurement) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error);
      else resolve(measurement!);
    };
    const timer = setTimeout(() => settle(new Error('Measuring the storage took too long.')), timeout);
    worker.onmessage = (event: MessageEvent<{ measurement?: Measurement; error?: string }>) => {
      if (event.data.measurement) settle(null, event.data.measurement);
      else settle(new Error(event.data.error ?? 'Could not measure the storage.'));
    };
    worker.onerror = (event) => settle(new Error(event.message || 'Could not measure the storage.'));
    worker.onmessageerror = () => settle(new Error('Could not read what the storage worker measured.'));
    // A worker that ends without answering (it exited, or crashed): fail, so the next request starts another.
    worker.addEventListener('close', () => settle(new Error('The storage worker stopped before it answered.')));
    worker.postMessage(request);
  });
}

/**
 * What Kansei's data folder holds, by category, in bytes. The chat files come from the database's records of what is
 * still on disk, so they are always current. The rest is measured in a worker. A measurement older than a minute is
 * shown while a new one is taken. After `invalidate` (something was deleted), every answer waits for a measurement
 * started after it: one already running from before does not count, as it may have read what was deleted.
 */
export class StorageMeter {
  /** Counts the deletions. A measurement remembers the count it started at. */
  #generation = 0;
  #last: { at: number; generation: number; measurement: Measurement } | null = null;
  /** The measurement being taken, at most one per generation. */
  #running: { generation: number; promise: Promise<Measurement> } | null = null;
  /** Set to false to measure as on a SQLite without dbstat. */
  useDbstat = true;

  constructor(
    private readonly home: string,
    private readonly database: string,
    /** Takes one measurement: in a worker, or a stand-in in tests. */
    public run: (request: MeasureRequest) => Promise<Measurement> = (request) => measureInWorker(request),
    private readonly clock: () => number = Date.now,
  ) {}

  async breakdown(attachmentBytes: number): Promise<StorageBreakdown> {
    const last = this.#last;
    let measurement: Measurement;
    if (!last || last.generation < this.#generation) {
      measurement = await this.#refresh();
    } else {
      if (this.clock() - last.at > STORAGE_CACHE_MS) void this.#refresh().catch(() => {});
      measurement = last.measurement;
    }
    const bytes: Record<StorageCategory, number> = { ...measurement.bytes, attachments: attachmentBytes };
    const total = Object.values(bytes).reduce((sum, amount) => sum + amount, 0);
    return { bytes, total, free: measurement.free, database: measurement.method };
  }

  /** Something was deleted: answers from now on wait for a measurement started after this. */
  invalidate(): void { this.#generation++; }

  /** Takes a measurement for the current generation, or joins the one already being taken for it. */
  #refresh(): Promise<Measurement> {
    const generation = this.#generation;
    if (this.#running?.generation === generation) return this.#running.promise;
    const started = this.clock();
    const promise = this.run({ home: this.home, database: this.database, useDbstat: this.useDbstat })
      .then((measurement) => {
        // An older measurement that finishes late never replaces a newer one.
        if (!this.#last || this.#last.generation <= generation) this.#last = { at: started, generation, measurement };
        return measurement;
      })
      .finally(() => { if (this.#running?.promise === promise) this.#running = null; });
    this.#running = { generation, promise };
    return promise;
  }
}
