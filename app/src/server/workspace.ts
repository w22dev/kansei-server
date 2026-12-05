import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync, writeSync, type FSWatcher, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Bus } from './events.ts';
import { Versions } from './git.ts';
import { TEMPLATE_FILES } from './template.ts';
import type { Commit, WorkspaceUpdates } from './types.ts';
import { overlaps, Turn, writersOf } from './writers.ts';

const MAX_FILE = 1_000_000;
const MAX_TREE = 400;
/** Folders the page-reload watcher and the file tree skip. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data']);
const NOISE = /(^|\/)(\.DS_Store|.*\.swp|.*~|.*\.log|.*\.tmp)$/;
/** How long file changes made with no turn running (the owner's own edits, a restore) settle before the page is told. */
export const SETTLE_MS = 1500;
/** How long after a turn ends its changes are passed on, so the file watcher's last events still join them. */
export const TURN_SETTLE_MS = 300;
/**
 * How many changed paths the page is told about at once. Past this, the change says `truncated` and the page refreshes
 * everything (see workspace-live.ts).
 */
export const MAX_PATHS = 500;
/** How many past changes the server keeps, so a page that reconnects can hear every path it missed. */
const MAX_HISTORY = 50;
/** How many page files the server compares when it tells the page what changed. Past this, it says `truncated`. */
const MAX_SCAN = 20_000;
/** How long a change is left before its writers are worked out, so a tool call reported just after it still counts. */
const CHARGE_MS = 250;
/** A change the watcher reports is this recent at most: an older time on the file is not the change's own. */
const WATCH_LAG_MS = 5000;
/** How much of each end of a waiting file is hashed, so at most twice this is read of any file. */
const HASH_END = 64 * 1024;

/**
 * Everything that tells one state of a file from another: its content (all of it up to 128 KB, else its first and last
 * 64 KB), and its type, size, times and identity on disk. A rewrite of the same size that sets the modification time
 * back still shows. 'gone' when there is none.
 *
 * Only a regular file in `root` is opened. Opening anything else could block the server (a named pipe, a device), so
 * for that, for a folder and for a file outside `root`, what lstat says has to do. A link counts with what it leads to.
 */
export function fingerprint(file: string, root: string): string {
  let stat: Stats;
  try { stat = lstatSync(file); } catch { return 'gone'; }
  // A folder's times change with every file in it.
  if (stat.isDirectory()) return `folder:${stat.ino}`;
  const about = (of: Stats) => `${of.mode}:${of.size}:${of.mtimeMs}:${of.ctimeMs}:${of.ino}`;
  try {
    // Every link on the way is followed here, so none has to be by opening the file.
    const real = realpathSync(file);
    const target = stat.isSymbolicLink() ? lstatSync(real) : stat;
    const inside = real.startsWith(root + sep);
    const content = inside && target.isFile() ? contentHash(real, target) : 'unread';
    // What a link leads to outside the Workspace is not the Workspace's.
    return `${content}:${about(stat)}${target !== stat && inside ? `:${about(target)}` : ''}`;
  } catch {
    return `unread:${about(stat)}`;
  }
}

/** A hash of the ends of the regular file `stat` is of, at `real` (a path with no links in it). */
function contentHash(real: string, stat: Stats): string {
  // It may be replaced by something else at any moment: never wait for it to open, nor follow a link, and check what opened.
  const handle = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(handle);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return 'unread';
    const bytes = Buffer.alloc(HASH_END);
    const hash = (position: number, length: number) => `${Bun.hash(bytes.subarray(0, readSync(handle, bytes, 0, length, position)))}`;
    const size = opened.size;
    return size <= HASH_END ? hash(0, HASH_END) : `${hash(0, HASH_END)}-${hash(Math.max(HASH_END, size - HASH_END), HASH_END)}`;
  } finally {
    closeSync(handle);
  }
}

/** A changed file the page has not been told of: the turns that may have written it, and how it was when last looked at. */
interface Waiting { writers: Set<Turn>; print: string; seenAt: number }

/**
 * Stamped on everything the page hears about its state (changes, turns, the setting), so it can tell an old answer from
 * a newer event: `version` goes up with each, and `epoch` with each start of the server.
 */
export interface StateStamp { epoch: string; version: number }

/**
 * The whole state at a stamp: every stamped message carries all of it, so the newest one the page has is enough. (A
 * turn starting that carried only `running` would put the page's version past an answer carrying the setting, and the
 * page would then drop the setting as old.)
 */
export interface StampedState extends StateStamp {
  /** Whether an agent turn is running. */
  running: boolean;
  /**
   * Changed files a running turn is still writing: they are told once it ends, and until then nothing that loads them
   * should reload. Null: there are too many to name, or they are not known, so any file may be one.
   */
  held: string[] | null;
  /** The owner's choice in Settings: reload when idle (`auto`), or only when they click Reload (`manual`). */
  mode: WorkspaceUpdates;
}

/** What the page hears when its files changed: as each turn ends, or after the owner's own edits settle. */
export interface WorkspaceChange extends StampedState {
  /** The file-change count at the newest change. A page served after it (see `served`) already shows it. */
  seq: number;
  /** The files that changed (workspace paths; a folder that was moved or removed is named itself). */
  paths: string[];
  /** More files changed than `paths` names (more than MAX_PATHS, or more than the server still remembers). */
  truncated: boolean;
}

/**
 * This start's generation for one Workspace: `g<count>-<lineage>`, the count one more than the last start's. The record
 * (`<lineage> <count>`) is kept in a file beside the Workspace folder and flushed to disk before the generation is
 * used, so pages and Kansei windows can put server starts in order without a clock (a clock can be set back). If the
 * record is lost, a new lineage starts: its generations do not compare with the old ones, and pages and windows then
 * take the change of server for a newer start (they refresh, or offer a reload) rather than for an older one.
 */
export function nextServerStart(file: string): string {
  let lineage = '';
  let count = 0;
  try {
    const saved = /^([0-9a-z]{4,}) ([0-9a-z]+)$/.exec(readFileSync(file, 'utf8').trim());
    if (saved) {
      lineage = saved[1]!;
      count = parseInt(saved[2]!, 36);
    }
  } catch { /* the first start, or the record is gone */ }
  if (!lineage || !Number.isSafeInteger(count)) {
    lineage = BigInt('0x' + randomBytes(6).toString('hex')).toString(36);
    count = 0;
  }
  count += 1;
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = openSync(temporary, 'w');
  try {
    writeSync(handle, `${lineage} ${count.toString(36)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temporary, file);
  try {
    const folder = openSync(dirname(file), 'r');
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } catch { /* a folder that cannot be flushed on this system */ }
  return `g${count.toString(36)}-${lineage}`;
}

export interface FileEntry { path: string; size: number }
/** A script error on the page. `page` is the page or frame it happened in (path and query), when not the top page. */
export interface PageError { at: string; message: string; source?: string; page?: string }

export class WorkspaceError extends Error {}

/** One workspace: a folder of web files that agents edit, with version history. */
export class Workspace {
  readonly root: string;
  readonly versions: Versions;
  readonly pageErrors: PageError[] = [];
  #watcher: FSWatcher | null = null;
  /** Tells the backend and page-error list right away (`workspace.files`); the page waits for `#flushTimer`. */
  #filesTimer: ReturnType<typeof setTimeout> | null = null;
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Page files changed and not yet told to the page (and whether there were more than MAX_PATHS), and the count of
   * changes so far.
   */
  #pending = new Map<string, Waiting>();
  #overflow = false;
  #fileSeq = 0;
  /** This start of the server (see `nextServerStart`): change counts start again from 0 with each one. */
  readonly #epoch: string;
  /** Goes up with every state change the page hears of (see `StateStamp`). */
  #version = 0;
  /** The owner's setting as pages last heard it. */
  #mode: WorkspaceUpdates | null = null;
  /** The last change the page was told about. */
  #told: WorkspaceChange | null = null;
  /** The last changes told, each with the count at the change before it, so `lastChange(since)` can add them up. */
  #history: { from: number; change: WorkspaceChange }[] = [];
  /**
   * Each page file's size, times and identity on disk when the page was last told (null: not known). The file watcher
   * misses some of a quick burst of writes (a restore, a script writing several files), so what changed is found by
   * comparing these, and what the watcher heard is added to it (a folder moved or removed as a whole).
   */
  #snapshot: Map<string, string> | null = null;
  /** When `#snapshot` was taken. */
  #scannedAt = Date.now();
  /** Changes the watcher reported, with when they happened, whose writers are still to be worked out (`#charge`). */
  #heard: { path: string; at: number; from?: number }[] = [];
  #chargeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The held files as the page last heard them. */
  #heldTold = '[]';
  /** The owner's choice of when the page reloads for changed files (Settings). */
  updateMode: () => WorkspaceUpdates = () => 'auto';
  #commitTimer: ReturnType<typeof setTimeout> | null = null;
  /** The file watcher (a test stands in one that misses things). */
  watchFolder: typeof watch = watch;
  /** The running turns, and those that ended since the last scan (a change found by the next may be theirs). */
  #turns: Turn[] = [];

  constructor(home: string, readonly bus: Bus, readonly id = 'main') {
    this.root = join(home, 'workspaces', id);
    mkdirSync(this.root, { recursive: true });
    this.root = realpathSync(this.root);
    this.#epoch = nextServerStart(join(home, 'workspaces', `${id}.generation`));
    this.versions = new Versions(this.root);
  }

  /** Creates the starter files and the first version when the folder is new. */
  async init(): Promise<void> {
    await this.versions.init();
    if (!existsSync(join(this.root, 'index.html')) && (await this.versions.head()) === null) {
      for (const [path, content] of Object.entries(TEMPLATE_FILES)) {
        if (!existsSync(join(this.root, path))) writeFileSync(join(this.root, path), content);
      }
    }
    mkdirSync(join(this.root, 'data'), { recursive: true });
    await this.versions.commit('Kansei', 'Start workspace');
  }

  /** Turns a workspace-relative path into an absolute one, refusing anything outside the folder. */
  resolve(path: string): string {
    const clean = String(path ?? '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (!clean || clean.includes('\0')) throw new WorkspaceError('A file path inside the workspace is required.');
    const segments = clean.split('/');
    if (segments.some((s) => s === '..' || s === '.git')) throw new WorkspaceError(`Path is not allowed: ${path}`);
    const absolute = resolve(this.root, clean);
    if (absolute !== this.root && !absolute.startsWith(this.root + sep)) throw new WorkspaceError(`Path is outside the workspace: ${path}`);
    // A symlink must not lead out of the workspace either.
    let existing = absolute;
    while (!existsSync(existing)) existing = dirname(existing);
    const real = realpathSync(existing);
    if (real !== this.root && !real.startsWith(this.root + sep)) throw new WorkspaceError(`Path is outside the workspace: ${path}`);
    return absolute;
  }

  tree(): FileEntry[] {
    const entries: FileEntry[] = [];
    const walk = (dir: string) => {
      for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entries.length >= MAX_TREE) return;
        const absolute = join(dir, item.name);
        if (item.isDirectory()) { if (!SKIP_DIRS.has(item.name)) walk(absolute); continue; }
        if (!item.isFile() || NOISE.test(item.name)) continue;
        entries.push({ path: relative(this.root, absolute).split(sep).join('/'), size: statSync(absolute).size });
      }
    };
    walk(this.root);
    return entries;
  }

  read(path: string): string {
    const absolute = this.resolve(path);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) throw new WorkspaceError(`No such file: ${path}`);
    if (statSync(absolute).size > MAX_FILE) throw new WorkspaceError(`File is too large to read: ${path}`);
    return readFileSync(absolute, 'utf8');
  }

  write(path: string, content: string): void {
    if (typeof content !== 'string') throw new WorkspaceError('File content must be text.');
    if (content.length > MAX_FILE) throw new WorkspaceError('File content is too large.');
    const absolute = this.resolve(path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }

  /** Replaces `oldText` with `newText`. The old text must match exactly once unless `replaceAll` is set. */
  edit(path: string, oldText: string, newText: string, replaceAll = false): number {
    const current = this.read(path);
    if (!oldText) throw new WorkspaceError('old_text must not be empty.');
    const count = current.split(oldText).length - 1;
    if (count === 0) throw new WorkspaceError(`old_text was not found in ${path}. Read the file again and copy the text exactly.`);
    if (count > 1 && !replaceAll) throw new WorkspaceError(`old_text matches ${count} places in ${path}. Include more surrounding text, or set replace_all.`);
    this.write(path, replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText));
    return count;
  }

  remove(path: string): void {
    const absolute = this.resolve(path);
    if (!existsSync(absolute)) throw new WorkspaceError(`No such file: ${path}`);
    rmSync(absolute, { recursive: true });
  }

  /** Saves the current state as a version. Returns null when nothing changed. */
  async commit(author: string, message: string): Promise<Commit | null> {
    const commit = await this.versions.commit(author, message);
    if (commit) this.bus.emit('workspace.commit', commit);
    return commit;
  }

  async restore(hash: string): Promise<Commit | null> {
    const commit = await this.versions.restore(hash);
    if (commit) this.bus.emit('workspace.commit', commit);
    return commit;
  }

  get #running(): Turn[] { return this.#turns.filter((turn) => turn.running); }

  /**
   * An agent turn starts. While one runs, edits are saved by that turn rather than as a manual edit, and the page is
   * not told about the files it changes until it ends (see `#flush`). `reportsTools`: see `Turn`.
   */
  beginRun(options: { reportsTools?: boolean } = {}): Turn {
    const turn = new Turn(this.root, options.reportsTools === true);
    this.#turns.push(turn);
    if (this.#running.length === 1) this.bus.emit('workspace.turn', this.#state());
    return turn;
  }
  endRun(turn: Turn): void {
    if (!turn.running) return;
    turn.end();
    // The watcher may have missed a write to a file that waits, which is then not this turn's to release.
    this.#recheck();
    if (this.#running.length) this.#announceHeld();
    else this.bus.emit('workspace.turn', this.#state());
    if (this.#pending.size) this.#scheduleFlush(TURN_SETTLE_MS);
  }

  /** A new state version for something the page is about to hear, with the whole state at it (see `StampedState`). */
  #state(mode: WorkspaceUpdates = this.updateMode()): StampedState {
    this.#version += 1;
    const held = this.#held();
    this.#heldTold = JSON.stringify(held);
    return { epoch: this.#epoch, version: this.#version, mode, running: this.#running.length > 0, held };
  }

  /** Whether a running turn may still be writing `path`: it changed it, or one of its tools said it writes it. */
  #isHeld(path: string, writers: Set<Turn>, running: Turn[]): boolean {
    return [...writers].some((turn) => turn.running) || running.some((turn) => turn.names(path));
  }

  /** Changed files a running turn may still be writing (see `StampedState.held`). */
  #held(): string[] | null {
    const running = this.#running;
    if (!running.length) return [];
    if (this.#overflow) return null;
    // A file whose writers are still to be worked out may turn out to be held.
    const heard = new Set(this.#heard.map(({ path }) => path));
    const held = [...this.#pending].filter(([path, { writers }]) => heard.has(path) || this.#isHeld(path, writers, running)).map(([path]) => path);
    return held.length > MAX_PATHS ? null : held;
  }

  #announceHeld(): void {
    if (JSON.stringify(this.#held()) !== this.#heldTold) this.bus.emit('workspace.held', this.#state());
  }

  /**
   * Served with each page ("epoch:count:version:mode:running"), so it knows which changes it already shows and which
   * state it started from: anything stamped earlier is older than the page itself.
   */
  get served(): string {
    return `${this.#epoch}:${this.#fileSeq}:${this.#version}:${this.updateMode()}:${this.#running.length ? 1 : 0}`;
  }

  /**
   * The state now and the last change the page was told about, for a page that connects again and may have missed it.
   * With `since` (the change count the page has heard up to), the paths are every one changed after it, and the change
   * says `truncated` when the server no longer remembers them all.
   */
  lastChange(since?: number): WorkspaceChange {
    const now = { epoch: this.#epoch, version: this.#version, mode: this.updateMode(), running: this.#running.length > 0, held: this.#held() };
    if (!this.#told) return { seq: 0, paths: [], truncated: false, ...now };
    if (since === undefined || !Number.isFinite(since) || since >= this.#told.seq) return { ...this.#told, ...now };
    const missed = this.#history.filter((entry) => entry.change.seq > since);
    const paths = new Set(missed.flatMap((entry) => entry.change.paths));
    const truncated = !missed.length || missed[0]!.from > since || missed.some((entry) => entry.change.truncated) || paths.size > MAX_PATHS;
    return { ...this.#told, ...now, paths: [...paths].slice(0, MAX_PATHS), truncated };
  }

  /** The owner's setting is now `mode` (Settings changed): pages with a reload waiting follow it. */
  noteMode(mode: WorkspaceUpdates): void {
    const before = this.#mode;
    this.#mode = mode;
    if (before !== null && before !== mode) this.bus.emit('workspace.mode', this.#state(mode));
  }

  /** A page file changed: the backend and error list hear at once; the page waits for the turn, or for edits to settle. */
  #changed(path: string): void {
    this.#fileSeq += 1;
    if (this.#pending.size < MAX_PATHS || this.#pending.has(path)) {
      this.#look(path);
      this.#heard.push({ path, at: this.#changedAt(path, Date.now() - WATCH_LAG_MS) ?? Date.now() });
      this.#chargeTimer ??= setTimeout(() => {
        this.#charge();
        this.#announceHeld();
        // A change reported late, after the turn that made it was told: it goes out now, not with the next turn's.
        const running = this.#running;
        const free = [...this.#pending].some(([changed, { writers }]) => !this.#isHeld(changed, writers, running));
        if (running.length && free && !this.#overflow && !this.#flushTimer) this.#scheduleFlush(TURN_SETTLE_MS);
      }, CHARGE_MS);
    } else this.#overflow = true;
    if (this.#filesTimer) clearTimeout(this.#filesTimer);
    this.#filesTimer = setTimeout(() => {
      this.#filesTimer = null;
      this.pageErrors.length = 0;
      this.bus.emit('workspace.files', { seq: this.#fileSeq });
    }, 250);
    if (!this.#running.length) this.#scheduleFlush(SETTLE_MS);
  }

  /**
   * When `path` last changed, if that was after `since`: from the file itself, or if it is gone or was moved with its
   * folder, the nearest folder that changed since. Null when nothing says.
   */
  #changedAt(path: string, since: number): number | null {
    for (let at = join(this.root, path); at.startsWith(this.root); at = dirname(at)) {
      try {
        const time = Math.floor(lstatSync(at).ctimeMs);
        if (time > since) return time;
      } catch { /* gone: its folder changed when it went */ }
    }
    return null;
  }

  /** Works out which turns may have made each change heard so far. */
  #charge(): void {
    if (this.#chargeTimer) clearTimeout(this.#chargeTimer);
    this.#chargeTimer = null;
    for (const { path, at, from } of this.#heard.splice(0)) {
      const waiting = this.#pending.get(path);
      if (waiting) for (const turn of writersOf(path, at, this.#turns, from)) waiting.writers.add(turn);
    }
  }

  /** Looks at a file that changed: it waits from now on, as it is now. */
  #look(path: string): Waiting {
    const waiting = this.#pending.get(path) ?? { writers: new Set<Turn>(), print: '', seenAt: 0 };
    waiting.seenAt = Date.now();
    waiting.print = fingerprint(join(this.root, path), this.root);
    this.#pending.set(path, waiting);
    return waiting;
  }

  /**
   * Looks again at every waiting file. One that is not as it was last seen (its content, or gone, or back) was written
   * without the watcher saying so: a new change, by whoever could write it at any time since.
   */
  #recheck(): void {
    for (const [path, { print, seenAt }] of this.#pending) {
      const now = this.#look(path);
      if (now.print === print) continue;
      this.#fileSeq += 1;
      this.#heard.push({ path, at: now.seenAt, from: seenAt });
    }
  }

  #scheduleFlush(delay: number): void {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => this.#flush(), delay);
  }

  /** Each page file (not in SKIP_DIRS, not noise) with its size, times and identity on disk; null past MAX_SCAN or on error. */
  #scan(): Map<string, string> | null {
    const files = new Map<string, string>();
    const walk = (dir: string): boolean => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const absolute = join(dir, item.name);
        if (item.isDirectory()) {
          if (!SKIP_DIRS.has(item.name) && !walk(absolute)) return false;
          continue;
        }
        if (!item.isFile() || NOISE.test(item.name)) continue;
        if (files.size >= MAX_SCAN) return false;
        const stat = statSync(absolute);
        files.set(relative(this.root, absolute).split(sep).join('/'), `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`);
      }
      return true;
    };
    try {
      return walk(this.root) ? files : null;
    } catch {
      return null;
    }
  }

  /**
   * Adds to the waiting files what differs from the last scan and the watcher did not hear, with its writers, and those
   * of the waiting files written again unheard.
   */
  #compare(): void {
    const before = this.#snapshot;
    const now = this.#scan();
    const at = Date.now();
    const missed = (path: string) => {
      if (this.#pending.has(path)) return;
      const changed = this.#changedAt(path, this.#scannedAt);
      const waiting = this.#look(path);
      this.#fileSeq += 1;
      // With no time to go by, any running turn may have made it. A file that is gone went at some time before its
      // folder last changed.
      const writers = changed === null ? this.#running
        : writersOf(path, changed, this.#turns, waiting.print === 'gone' ? this.#scannedAt : changed);
      for (const turn of writers) waiting.writers.add(turn);
    };
    if (before && now) {
      for (const [path, stamp] of now) if (before.get(path) !== stamp) missed(path);
      for (const path of before.keys()) if (!now.has(path)) missed(path);
    }
    if (!before || !now || this.#pending.size > MAX_PATHS) this.#overflow = true;
    this.#recheck();
    this.#charge();
    this.#snapshot = now;
    this.#scannedAt = at;
    // What ended before this scan can have made no change that is still to be found.
    this.#turns = this.#turns.filter((turn) => turn.running || turn.to! >= at - WATCH_LAG_MS);
    for (const turn of this.#turns) turn.forget(at - WATCH_LAG_MS);
  }

  /**
   * Tells the page (and Kansei) about the changed files that no running turn may still be writing. A file one may be
   * stays pending until every turn that changed it has ended. When the files cannot all be named, none goes out before
   * the last running turn ends.
   */
  #flush(): void {
    this.#flushTimer = null;
    if (!this.#pending.size) return;
    this.#charge();
    this.#compare();
    const running = this.#running;
    const truncated = this.#overflow;
    let paths = [...this.#pending.keys()];
    if (running.length) {
      if (truncated) return this.#announceHeld();
      const held = paths.filter((path) => this.#isHeld(path, this.#pending.get(path)!.writers, running));
      // A folder (moved or removed as a whole) counts as every file in it, so it waits for a held one.
      paths = paths.filter((path) => !held.some((other) => overlaps(path, other)));
      if (!paths.length) return this.#announceHeld();
    }
    for (const path of paths) this.#pending.delete(path);
    if (!running.length) this.#overflow = false;
    // A file held past an earlier change may not have changed since: what is told now is still news after that one.
    if (this.#told && this.#told.seq >= this.#fileSeq) this.#fileSeq += 1;
    const change: WorkspaceChange = { ...this.#state(), seq: this.#fileSeq, paths: paths.slice(0, MAX_PATHS), truncated };
    this.#history.push({ from: this.#told?.seq ?? 0, change });
    if (this.#history.length > MAX_HISTORY) this.#history.shift();
    this.#told = change;
    this.bus.emit('workspace.changed', change);
  }

  addPageError(error: PageError): void {
    this.pageErrors.push(error);
    if (this.pageErrors.length > 30) this.pageErrors.shift();
  }

  /** Watches the folder: tells the page its files changed (see `#changed`) and saves manual edits as versions. */
  watch(): void {
    if (this.#watcher) return;
    this.#snapshot = this.#scan();
    this.#scannedAt = Date.now();
    this.#watcher = this.watchFolder(this.root, { recursive: true }, (_event, filename) => {
      const path = String(filename ?? '').split(sep).join('/');
      if (!path || NOISE.test(path)) return;
      const top = path.split('/')[0]!;
      if (SKIP_DIRS.has(top)) return;
      this.#changed(path);
      if (this.#commitTimer) clearTimeout(this.#commitTimer);
      this.#commitTimer = setTimeout(() => this.#commitManualEdit(), 4000);
    });
  }

  #commitManualEdit(): void {
    if (this.#running.length) {
      // A turn is in progress and will save these edits itself. Check again later in case it does not.
      this.#commitTimer = setTimeout(() => this.#commitManualEdit(), 4000);
      return;
    }
    void this.commit('You', 'Manual edit').catch(() => {});
  }

  close(): void {
    this.#watcher?.close();
    this.#watcher = null;
    if (this.#filesTimer) clearTimeout(this.#filesTimer);
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    if (this.#chargeTimer) clearTimeout(this.#chargeTimer);
    if (this.#commitTimer) clearTimeout(this.#commitTimer);
  }
}
