import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Before the adapters, which import runs.ts in a circle.
import { createTestApp, until, type TestApp } from './helpers.ts';
import { acpWrites } from '../src/server/adapters/acp.ts';
import { claudeWrites } from '../src/server/adapters/claude.ts';
import { codexWrites } from '../src/server/adapters/codex.ts';
import { Bus } from '../src/server/events.ts';
import type { WorkspaceChange } from '../src/server/workspace.ts';
import { fingerprint, MAX_PATHS, SETTLE_MS, TURN_SETTLE_MS, Workspace } from '../src/server/workspace.ts';
import { leavesRunning, Turn, writersOf } from '../src/server/writers.ts';

describe('which turn wrote a file', () => {
  let clock: ReturnType<typeof spyOn> | null = null;
  afterEach(() => { clock?.mockRestore(); clock = null; });
  let now = 0;
  const start = () => { now = 100_000; clock = spyOn(Date, 'now').mockImplementation(() => now); };
  const turn = (reportsTools = true) => new Turn('/ws', reportsTools);

  test('the one whose running tool named it, and any running a command that could write any file', () => {
    start();
    const [a, b] = [turn(), turn()];
    now += 1000;
    b.tool('b1', { any: true });
    a.tool('a1', { paths: ['/ws/app.js'] });
    now += 10;
    expect(writersOf('app.js', now, [a, b])).toEqual([a, b]);
    // An edit that names another file rules itself out.
    a.tool('a2', { paths: ['third.js'] });
    // Another file at that time can only be the shell command's.
    expect(writersOf('other.js', now, [a, b])).toEqual([b]);
    // A folder moved or removed as a whole.
    b.tool('b1', null);
    now += 5000;
    b.tool('b2', { paths: ['widgets/b'] });
    expect(writersOf('widgets/b/x.js', now, [a, b])).toEqual([b]);
  });

  test('otherwise every one that was running a command, and with none, every running turn', () => {
    start();
    const [a, b, c] = [turn(), turn(), turn()];
    now += 1000;
    a.tool('a1', { any: true });
    b.tool('b1', { any: true });
    now += 10;
    expect(writersOf('x.js', now, [a, b, c])).toEqual([a, b]);
    a.tool('a1', null);
    now += 5000;
    expect(writersOf('x.js', now, [a, b, c])).toEqual([b]);
    b.tool('b1', null);
    now += 5000;
    expect(writersOf('x.js', now, [a, b, c])).toEqual([a, b, c]);
    // A change made earlier is still put down to what was running then.
    expect(writersOf('x.js', 106_005, [a, b, c])).toEqual([b]);
    a.end();
    now += 1000;
    expect(writersOf('x.js', now, [a, b, c])).toEqual([b, c]);
    expect(writersOf('x.js', 50, [a, b, c])).toEqual([]);
  });

  test('a turn whose runtime reports no tools may be writing from start to end', () => {
    start();
    const [a, b] = [turn(), turn(false)];
    now += 1000;
    expect(writersOf('x.js', now, [a, b])).toEqual([b]);
    a.tool('a1', { any: true });
    expect(writersOf('x.js', now, [a, b])).toEqual([a, b]);
    a.tool('a1', { paths: ['x.js'] }); // reported again, now naming the file
    expect(writersOf('x.js', now, [a, b])).toEqual([a, b]);
  });

  test('a call reported late, or only once it had ended, and one left in the background', () => {
    start();
    const [a, b] = [turn(), turn()];
    now += 5000;
    const wrote = now;
    now += 200;
    a.tool('a1', { any: true });
    expect(writersOf('x.js', wrote, [a, b])).toEqual([a]);
    a.tool('a1', null);
    now += 9000;
    const later = now - 4000;
    b.tool('b1', { any: true, past: true });
    expect(writersOf('x.js', later, [a, b])).toEqual([b]);
    now += 9000;
    a.tool('a2', { any: true, background: true });
    a.tool('a2', null);
    now += 60_000;
    expect(writersOf('x.js', now, [a, b])).toEqual([a]);
  });

  test('a named file stays the turn’s; files outside the Workspace are not', () => {
    const a = turn();
    a.tool('1', { paths: ['/ws/a.js', './b.js', '/elsewhere/c.js', '../d.js', '/ws-other/e.js'] });
    a.tool('1', null);
    expect(['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'a.jsx'].map((path) => a.names(path))).toEqual([true, true, false, false, false, false]);
    expect(a.names('')).toBe(false);
  });

  test('a command that leaves something running', () => {
    for (const command of ['bun dev &', 'sleep 9 & echo hi', 'nohup ./x', ['sh', '-c', './x &']]) expect(leavesRunning({ command })).toBe(true);
    for (const command of ['bun test', 'a && b', 'a 2>&1', 'a &> log', 'a |& tee b']) expect(leavesRunning({ command })).toBe(false);
    expect(leavesRunning({ run_in_background: true })).toBe(true);
    expect(leavesRunning({ background: true, command: 'x' })).toBe(true);
    expect(leavesRunning({})).toBe(false);
  });

  test('what each runtime’s tools may write', () => {
    expect(claudeWrites('Read', { file_path: '/ws/a' })).toBeNull();
    expect(claudeWrites('mcp__kansei__ask_user', {})).toBeNull();
    expect(claudeWrites('Edit', { file_path: '/ws/a' })).toEqual({ paths: ['/ws/a'] });
    expect(claudeWrites('Bash', { command: 'ls' })).toEqual({ any: true, background: false });
    expect(claudeWrites('Bash', { command: 'x', run_in_background: true })).toEqual({ any: true, background: true });
    expect(claudeWrites('SomethingNew', {})).toEqual({ any: true, background: false });
    expect(codexWrites({ id: '1', type: 'reasoning' })).toBeNull();
    expect(codexWrites({ id: '1', type: 'mcpToolCall', server: 'kansei', tool: 'ask_user' })).toBeNull();
    expect(codexWrites({ id: '1', type: 'mcpToolCall', server: 'files' })).toEqual({ any: true });
    expect(codexWrites({ id: '1', type: 'fileChange', changes: [{ path: '/ws/a', kind: { type: 'update' } }] })).toEqual({ paths: ['/ws/a'] });
    expect(codexWrites({ id: '1', type: 'commandExecution', command: 'ls' })).toEqual({ any: true, background: false });
    expect(codexWrites({ id: '1', type: 'collabAgentToolCall' })).toEqual({ any: true, background: true });
    expect(acpWrites({ kind: 'read', title: 'read: a' })).toBeNull();
    expect(acpWrites({ kind: 'other', title: 'mcp__kansei__show' })).toBeNull();
    expect(acpWrites({ kind: 'edit', locations: [{ path: 'a' }], content: [{ type: 'diff', path: 'b' }], rawInput: { path: 'c' } })).toEqual({ paths: ['a', 'b', 'c'], any: true, background: false });
    expect(acpWrites({ kind: 'execute', rawInput: { command: 'x', background: true } })).toEqual({ paths: [], any: true, background: true });
  });
});

describe('each turn’s files are told when it ends', () => {
  let app: TestApp;
  beforeAll(async () => { app = await createTestApp(); await Bun.sleep(SETTLE_MS); });
  afterAll(() => app.close());

  const changes = () => app.events.filter((event) => event.type === 'workspace.changed').map((event) => event.data as WorkspaceChange);
  const write = (path: string, text = String(Math.random())) => {
    mkdirSync(join(app.core.workspace.root, path, '..'), { recursive: true });
    writeFileSync(join(app.core.workspace.root, path), text);
  };
  const settle = () => Bun.sleep(SETTLE_MS + 400);
  const nextChange = (count: number, timeoutMs?: number) => until(() => changes()[count], timeoutMs);
  const begin = () => app.core.workspace.beginRun({ reportsTools: true });
  let calls = 0;
  /** A tool call of `turn` that writes `path`: a shell command, or an edit that names it. */
  const tool = async (turn: Turn, path: string, named = false) => {
    const id = `call-${++calls}`;
    turn.tool(id, named ? { paths: [join(app.core.workspace.root, path)] } : { any: true });
    await Bun.sleep(30);
    write(path);
    await Bun.sleep(30);
    turn.tool(id, null);
    // Past the time a call reported late still counts for.
    await Bun.sleep(600);
  };

  for (const named of [false, true]) {
    test(`two overlapping turns on different files: the first’s is told when it ends (${named ? 'edits' : 'shell commands'})`, async () => {
      const { workspace } = app.core;
      await settle();
      const before = changes().length;
      const [a, b] = [begin(), begin()];
      await tool(a, `a-${named}.js`, named);
      await tool(b, `b-${named}.js`, named);
      expect(changes().length).toBe(before);
      const ended = Date.now();
      workspace.endRun(a);
      const told = await nextChange(before);
      expect(Date.now() - ended).toBeLessThan(TURN_SETTLE_MS + 400);
      expect(told.paths).toEqual([`a-${named}.js`]);
      expect(told.truncated).toBe(false);
      expect(told.running).toBe(true);
      expect(told.held).toEqual([`b-${named}.js`]);
      // The other turn's file waits for it, and is news though nothing was written since.
      await settle();
      expect(changes().length).toBe(before + 1);
      workspace.endRun(b);
      const rest = await nextChange(before + 1);
      expect(rest.paths).toEqual([`b-${named}.js`]);
      expect(rest.seq).toBeGreaterThan(told.seq);
      expect(rest.held).toEqual([]);
      // A page that heard the first and reconnects is told only the second.
      expect(workspace.lastChange(told.seq).paths).toEqual([`b-${named}.js`]);
    }, 20_000);

    test(`two overlapping turns on the same file: held until both end (${named ? 'edits' : 'shell commands'})`, async () => {
      const { workspace } = app.core;
      await settle();
      const before = changes().length;
      const [a, b] = [begin(), begin()];
      const shared = `shared-${named}.js`;
      await tool(a, shared, named);
      await tool(b, shared, named);
      await tool(a, `only-a-${named}.js`, named);
      workspace.endRun(a);
      const told = await nextChange(before);
      // Just that file is held: the first turn's other file goes out at once.
      expect(told.paths).toEqual([`only-a-${named}.js`]);
      expect(told.held).toEqual([shared]);
      expect((await (await app.page('/__kansei/changes')).json() as WorkspaceChange).held).toEqual([shared]);
      await settle();
      expect(changes().length).toBe(before + 1);
      workspace.endRun(b);
      expect((await nextChange(before + 1)).paths).toEqual([shared]);
    }, 20_000);
  }

  test('the same file again after it was told: held for the turn writing it now', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [a, b, c] = [begin(), begin(), begin()];
    await tool(a, 'again.js');
    workspace.endRun(a);
    expect((await nextChange(before)).paths).toEqual(['again.js']);
    await tool(b, 'again.js');
    await tool(c, 'c.js');
    workspace.endRun(c);
    const told = await nextChange(before + 1);
    expect(told.paths).toEqual(['c.js']);
    expect(told.held).toEqual(['again.js']);
    workspace.endRun(b);
    expect((await nextChange(before + 2)).paths).toEqual(['again.js']);
  }, 20_000);

  test('a file an edit named is held even when the shell of another turn wrote it last', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [a, b] = [begin(), begin()];
    // The edit itself left no change that points to this turn: only its naming the file holds it.
    b.tool('names-it', { paths: ['named.js'] });
    b.tool('names-it', null);
    await Bun.sleep(600);
    await tool(a, 'named.js');
    workspace.endRun(a);
    await settle();
    expect(changes().length).toBe(before);
    workspace.endRun(b);
    expect((await nextChange(before)).paths).toEqual(['named.js']);
  }, 15_000);

  // QA no-go on f3c4201: an edit and another turn's shell command wrote the same file at the same time. The edit ending
  // sent the file out with what the shell had written so far. (QA's trace, with a real shell.)
  for (const end of ['turn', 'call'] as const) {
    test(`a shell command still writing a file holds it, though another turn’s edit named it (${end === 'call' ? 'and when its call has ended but its turn has not' : 'until it ends'})`, async () => {
      const { workspace } = app.core;
      for (const name of ['free.js', 'shared.js']) write(name, 'initial');
      await settle();
      await settle();
      const before = changes().length;
      const [first, second] = [begin(), begin()];
      first.tool('file-edit', { paths: ['free.js', 'shared.js'] });
      second.tool('shell', { any: true });
      await Bun.sleep(60);
      write('free.js', 'ready');
      await Bun.sleep(80);
      write('shared.js', 'edited');
      await Bun.sleep(80);
      const shell = Bun.spawn(['/bin/sh', '-c', 'printf half > "$1"; IFS= read -r line; printf finished > "$1"', 'sh', join(workspace.root, 'shared.js')], { stdin: 'pipe' });
      await until(() => readFileSync(join(workspace.root, 'shared.js'), 'utf8') === 'half');
      await Bun.sleep(350);
      first.tool('file-edit', null);
      workspace.endRun(first);
      // The shell is still running: nothing it may be writing goes out, and the page knows what to keep away from.
      await settle();
      expect(changes().length).toBe(before);
      expect(workspace.lastChange().held!.sort()).toEqual(['free.js', 'shared.js']);
      if (end === 'call') {
        second.tool('shell', null);
        await settle();
        expect(changes().length).toBe(before);
      }
      shell.stdin.write('finish\n');
      await shell.stdin.end();
      await shell.exited;
      second.tool('shell', null);
      workspace.endRun(second);
      expect((await nextChange(before)).paths.sort()).toEqual(['free.js', 'shared.js']);
      expect(readFileSync(join(workspace.root, 'shared.js'), 'utf8')).toBe('finished');
    }, 20_000);
  }

  test('a shell that starts writing a file after another turn’s edit of it ended holds it too', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [first, second] = [begin(), begin()];
    await tool(first, 'after.js', true);
    second.tool('shell', { any: true });
    await Bun.sleep(60);
    write('after.js', 'half');
    // At once: the watcher may not have reported it yet.
    workspace.endRun(first);
    await settle();
    expect(changes().length).toBe(before);
    expect(workspace.lastChange().held).toEqual(['after.js']);
    second.tool('shell', null);
    workspace.endRun(second);
    expect((await nextChange(before)).paths).toEqual(['after.js']);
  }, 15_000);

  test('a waiting file a shell writes again is held, though the watcher has not reported that write', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [first, second] = [begin(), begin()];
    await tool(first, 'unheard.js', true);
    workspace.endRun(first);
    // Nothing else runs until the change is due, so the write comes just before it and the watcher's report after.
    Bun.sleepSync(TURN_SETTLE_MS + 50);
    second.tool('shell', { any: true });
    write('unheard.js', 'half');
    await settle();
    expect(changes().length).toBe(before);
    second.tool('shell', null);
    workspace.endRun(second);
    expect((await nextChange(before)).paths).toEqual(['unheard.js']);
  }, 15_000);

  test('an edit made while no other agent runs a command still goes out at once', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [first, second] = [begin(), begin()];
    await tool(second, 'shell-first.js');
    await tool(first, 'edit-alone.js', true);
    second.tool('later', { any: true });
    workspace.endRun(first);
    expect((await nextChange(before)).paths).toEqual(['edit-alone.js']);
    second.tool('later', null);
    workspace.endRun(second);
    await nextChange(before + 1);
  }, 15_000);

  test('a turn starting does not cancel what the one before it is about to tell (the lead’s next turn)', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const worker = begin();
    await tool(worker, 'chain.js');
    workspace.endRun(worker);
    const lead = begin();
    const told = await nextChange(before, 2000);
    expect(told.paths).toEqual(['chain.js']);
    expect(told.running).toBe(true);
    workspace.endRun(lead);
  }, 10_000);

  test('files a burst wrote that the watcher missed, a removed file, and a moved folder, are put down to their turn', async () => {
    const { workspace } = app.core;
    for (const name of ['one', 'two']) write(`move/${name}.js`);
    write('gone.js');
    await settle();
    await settle();
    const before = changes().length;
    const [a, b] = [begin(), begin()];
    a.tool('burst', { any: true });
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) write(`burst/${name}/${name}.js`);
    rmSync(join(workspace.root, 'gone.js'));
    renameSync(join(workspace.root, 'move'), join(workspace.root, 'moved'));
    await Bun.sleep(100);
    a.tool('burst', null);
    await Bun.sleep(600);
    await tool(b, 'burst/other.js');
    workspace.endRun(a);
    const told = await nextChange(before);
    for (const path of ['burst/a/a.js', 'burst/f/f.js', 'gone.js', 'move/one.js', 'moved/two.js']) expect(told.paths).toContain(path);
    expect(told.paths).not.toContain('burst/other.js');
    expect(told.held).toContain('burst/other.js');
    workspace.endRun(b);
    expect((await nextChange(before + 1)).paths).toContain('burst/other.js');
  }, 20_000);

  test('the page hears which files are being written, and that they no longer are', async () => {
    const { workspace } = app.core;
    await settle();
    const heard = () => app.events.filter((event) => event.type === 'workspace.held').map((event) => event.data as WorkspaceChange);
    const before = heard().length;
    const [a, b] = [begin(), begin()];
    await tool(a, 'heard.js');
    expect(heard().slice(before).map((state) => state.held)).toEqual([['heard.js']]);
    // Written again, it is not news.
    await tool(a, 'heard.js');
    expect(heard().length).toBe(before + 1);
    workspace.endRun(a);
    expect(heard().slice(before).map((state) => state.held)).toEqual([['heard.js'], []]);
    const versions = heard().map((state) => state.version);
    expect(versions).toEqual([...versions].sort((x, y) => x - y));
    workspace.endRun(b);
  }, 15_000);

  test('the owner’s own edit before a turn starts goes out as it settles; one made during a turn waits for it', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    write('own-before.js');
    await Bun.sleep(300);
    const a = begin();
    expect((await nextChange(before)).paths).toEqual(['own-before.js']);
    write('own-during.js');
    await settle();
    expect(changes().length).toBe(before + 1);
    workspace.endRun(a);
    expect((await nextChange(before + 1)).paths).toEqual(['own-during.js']);
  }, 15_000);

  test('too many files to name: none goes out before the last turn ends', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const [a, b] = [begin(), begin()];
    a.tool('many', { any: true });
    for (let index = 0; index < MAX_PATHS + 20; index++) write(`many/f${index}.txt`);
    await Bun.sleep(600);
    a.tool('many', null);
    workspace.endRun(a);
    await settle();
    expect(changes().length).toBe(before);
    expect(workspace.lastChange().held).toBeNull();
    workspace.endRun(b);
    const told = await nextChange(before);
    expect(told.truncated).toBe(true);
    expect(told.held).toEqual([]);
    rmSync(join(workspace.root, 'many'), { recursive: true });
  }, 15_000);

  test('a restart of the page while a turn holds a file: it catches up on what was told, and later hears the rest', async () => {
    const { workspace } = app.core;
    await settle();
    await settle();
    const since = changes().at(-1)!.seq;
    const before = changes().length;
    const [a, b] = [begin(), begin()];
    await tool(a, 'caught.js');
    await tool(b, 'later.js');
    workspace.endRun(a);
    const told = await nextChange(before);
    expect(workspace.lastChange(since).paths).toEqual(['caught.js']);
    workspace.endRun(b);
    await nextChange(before + 1);
    expect(workspace.lastChange(since).paths.sort()).toEqual(['caught.js', 'later.js']);
    expect(workspace.lastChange(told.seq).truncated).toBe(false);
  }, 15_000);
});

// QA no-go on f42219a: the watcher missed one report about a file that was already waiting, and the file went out as a
// running shell had left it. The watcher here misses every report about the files in `missed`.
describe('a write to a waiting file that the watcher misses', () => {
  const missed = new Set<string>();
  let home: string;
  let workspace: Workspace;
  const told: WorkspaceChange[] = [];
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'kansei-missed-'));
    const bus = new Bus();
    bus.subscribe((event) => { if (event.type === 'workspace.changed') told.push(event.data as WorkspaceChange); });
    workspace = new Workspace(home, bus);
    workspace.watchFolder = ((path: string, options: object, report: (event: string, name: string) => void) =>
      watch(path, options, (event, name) => { if (!missed.has(String(name))) report(event, String(name)); })) as typeof watch;
    await workspace.init();
    workspace.watch();
    await Bun.sleep(SETTLE_MS);
  });
  afterAll(() => { workspace.close(); rmSync(home, { recursive: true, force: true }); });

  const at = (path: string) => join(workspace.root, path);
  /** Writes content of one length with one modification time, as QA did. */
  const put = (path: string, text: string) => { writeFileSync(at(path), text); utimesSync(at(path), 1_700_000_000, 1_700_000_000); };

  /** An edit by one turn makes `path` wait; then `unheard` changes it while another turn's shell runs. */
  async function scene(path: string, when: 'before the turn ends' | 'as the change is due', unheard: () => void) {
    missed.clear();
    await Bun.sleep(SETTLE_MS + 600);
    const before = told.length;
    const seq = () => Number(workspace.served.split(':')[1]);
    const [first, second] = [workspace.beginRun({ reportsTools: true }), workspace.beginRun({ reportsTools: true })];
    first.tool('edit', { paths: [path] });
    put(path, 'good');
    await until(() => workspace.lastChange().held?.includes(path));
    await Bun.sleep(600);
    first.tool('edit', null);
    await Bun.sleep(600);
    const served = seq();
    const write = () => { second.tool('shell', { any: true }); missed.add(path); unheard(); };
    if (when === 'before the turn ends') {
      write();
      await Bun.sleep(100);
      // Its call has ended, but not its turn.
      second.tool('shell', null);
      workspace.endRun(first);
      // Seen as soon as the turn ends, so nothing waiting for the first turn takes the file in.
      expect(workspace.lastChange().held).toEqual([path]);
    } else {
      workspace.endRun(first);
      Bun.sleepSync(TURN_SETTLE_MS + 50);
      write();
    }
    await Bun.sleep(SETTLE_MS);
    expect(told.length).toBe(before);
    expect(workspace.lastChange().held).toEqual([path]);
    // A page loaded before the missed write does not show it yet.
    expect(seq()).toBeGreaterThan(served);
    second.tool('shell', { any: true });
    missed.clear();
    put(path, 'done');
    second.tool('shell', null);
    workspace.endRun(second);
    expect((await until(() => told[before])).paths).toEqual([path]);
    expect(readFileSync(at(path), 'utf8')).toBe('done');
  }

  for (const when of ['before the turn ends', 'as the change is due'] as const) {
    test(`a rewrite of the same size that keeps the modification time holds it (${when})`, async () => {
      await scene('rewritten.js', when, () => put('rewritten.js', 'half'));
    }, 20_000);

    test(`a deletion holds it (${when})`, async () => {
      await scene('deleted.js', when, () => rmSync(at('deleted.js')));
    }, 20_000);

    test(`a deletion and a new file just like it holds it (${when})`, async () => {
      await scene('again.js', when, () => { rmSync(at('again.js')); put('again.js', 'good'); });
    }, 20_000);
  }

  test('it belongs to every agent that could have made it since the file was last seen, not only one running a command now', async () => {
    missed.clear();
    await Bun.sleep(SETTLE_MS + 600);
    const before = told.length;
    const [first, second, third] = [1, 2, 3].map(() => workspace.beginRun({ reportsTools: true }));
    first!.tool('edit', { paths: ['three.js'] });
    put('three.js', 'good');
    await until(() => workspace.lastChange().held?.includes('three.js'));
    await Bun.sleep(600);
    first!.tool('edit', null);
    await Bun.sleep(600);
    missed.add('three.js');
    second!.tool('shell', { any: true });
    put('three.js', 'half');
    second!.tool('shell', null);
    await Bun.sleep(600);
    third!.tool('shell', { any: true });
    workspace.endRun(first!);
    await Bun.sleep(600);
    third!.tool('shell', null);
    workspace.endRun(third!);
    await Bun.sleep(SETTLE_MS);
    expect(told.length).toBe(before);
    expect(workspace.lastChange().held).toEqual(['three.js']);
    workspace.endRun(second!);
    expect((await until(() => told[before])).paths).toEqual(['three.js']);
  }, 20_000);

  test('a waiting file that is gone, then back', async () => {
    missed.clear();
    await Bun.sleep(SETTLE_MS + 600);
    const before = told.length;
    put('back.js', 'good');
    const seen = await until(() => told[before]);
    expect(seen.paths).toEqual(['back.js']);
    const [first, second] = [workspace.beginRun({ reportsTools: true }), workspace.beginRun({ reportsTools: true })];
    first.tool('edit', { paths: ['back.js'] });
    rmSync(at('back.js'));
    await until(() => workspace.lastChange().held?.includes('back.js'));
    await Bun.sleep(600);
    first.tool('edit', null);
    await Bun.sleep(600);
    missed.add('back.js');
    second.tool('shell', { any: true });
    put('back.js', 'half');
    workspace.endRun(first);
    await Bun.sleep(SETTLE_MS);
    expect(told.length).toBe(before + 1);
    expect(workspace.lastChange().held).toEqual(['back.js']);
    second.tool('shell', null);
    workspace.endRun(second);
    expect((await until(() => told[before + 1])).paths).toEqual(['back.js']);
  }, 15_000);

  test('a waiting file nobody wrote again goes out as its turn ends, whatever commands others ran meanwhile', async () => {
    missed.clear();
    await Bun.sleep(SETTLE_MS + 600);
    const before = told.length;
    const [first, second] = [workspace.beginRun({ reportsTools: true }), workspace.beginRun({ reportsTools: true })];
    first.tool('edit', { paths: ['still.js'] });
    put('still.js', 'good');
    await Bun.sleep(100);
    first.tool('edit', null);
    await Bun.sleep(700);
    second.tool('shell', { any: true });
    await Bun.sleep(300);
    workspace.endRun(first);
    expect((await until(() => told[before])).paths).toEqual(['still.js']);
    second.tool('shell', null);
    workspace.endRun(second);
  }, 15_000);

  test('a fingerprint tells every state of a file apart, large ones by their ends', () => {
    const file = at('data/print.bin');
    const prints: string[] = [fingerprint(file, workspace.root)];
    expect(prints[0]).toBe('gone');
    const write = (bytes: Buffer) => { writeFileSync(file, bytes); utimesSync(file, 1_700_000_000, 1_700_000_000); prints.push(fingerprint(file, workspace.root)); };
    const large = Buffer.alloc(3_000_000, 'a');
    write(Buffer.from('good'));
    write(Buffer.from('half'));
    write(large);
    for (const place of [0, 2_999_999, 1_500_000]) { large[place] = 98; write(large); }
    expect(new Set(prints).size).toBe(prints.length);
    // The content alone tells them apart, but for a large file's middle.
    const content = prints.slice(1).map((print) => print.split(':')[0]);
    expect(new Set(content).size).toBe(content.length - 1);
    expect(fingerprint(file, workspace.root)).toBe(prints.at(-1)!);
    expect(fingerprint(at('data'), workspace.root)).toStartWith('folder:');
    rmSync(file);
    expect(fingerprint(file, workspace.root)).toBe('gone');
  });
});

// QA no-go on 64c0aca: a waiting file was opened before its type was known, so a named pipe stalled the server for good.
describe('special files in the Workspace', () => {
  let root: string;
  let outside: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ks-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ks-')));
  });
  afterAll(() => { for (const folder of [root, outside]) rmSync(folder, { recursive: true, force: true }); });
  const run = (command: string) => { if (Bun.spawnSync(['/bin/sh', '-c', command], { cwd: root }).exitCode !== 0) throw new Error(command); };
  const print = (path: string) => fingerprint(join(root, path), root);

  test('a link counts with the file in the Workspace it leads to, and never with one outside', () => {
    writeFileSync(join(root, 'real.js'), 'one');
    writeFileSync(join(outside, 'secret.txt'), 'one');
    mkdirSync(join(outside, 'folder'));
    writeFileSync(join(outside, 'folder', 'x.js'), 'one');
    run(`ln -s real.js in.js; ln -s ${outside}/secret.txt out.js; ln -s ${outside}/folder away; ln -s nothing.js broken.js; ln -s loop.js loop.js; mkdir dir; ln -s dir folder-link`);
    const before = ['in.js', 'out.js', 'away/x.js', 'broken.js', 'loop.js'].map(print);
    // Nothing outside is opened.
    for (const path of ['out.js', 'away/x.js', 'away', 'broken.js', 'loop.js', 'folder-link']) expect(print(path)).toStartWith('unread:');
    expect(print('in.js').split(':')[0]).toBe(print('real.js').split(':')[0]!);
    writeFileSync(join(root, 'real.js'), 'two');
    writeFileSync(join(outside, 'secret.txt'), 'two, and longer');
    expect(print('in.js')).not.toBe(before[0]!);
    expect(print('out.js')).toBe(before[1]!);
    // A change that only the file's times or size tell (the middle of a large one).
    const large = Buffer.alloc(300_000, 'a');
    writeFileSync(join(root, 'real.js'), large);
    const whole = print('in.js');
    large[150_000] = 98;
    writeFileSync(join(root, 'real.js'), large);
    expect(print('in.js')).not.toBe(whole);
    for (const [index, path] of [[3, 'broken.js'], [4, 'loop.js']] as const) expect(print(path)).toBe(before[index]!);
    // The link itself changing shows.
    run('rm out.js; ln -s real.js out.js');
    expect(print('out.js')).not.toBe(before[1]!);
  });

  test('a regular file swapped for a pipe, a socket or a device link shows as changed', () => {
    const prints: string[] = [];
    const become = (command: string) => { run(`rm -f swap.js; ${command}`); prints.push(print('swap.js')); };
    become('printf one > swap.js');
    expect(prints[0]).not.toStartWith('unread:');
    if (process.platform !== 'win32') {
      for (const command of ['ln -s /dev/zero swap.js', 'ln -s /dev/tty swap.js', `python3 -c "import socket; socket.socket(socket.AF_UNIX).bind('swap.js')"`]) become(command);
      for (const seen of prints.slice(1)) expect(seen).toStartWith('unread:');
      expect(new Set(prints).size).toBe(prints.length);
    }
  });

  // In a process of its own: a stalled server would stall this test too, and never reach its time limit.
  test('a server with named pipes in its Workspace stays responsive, through agents’ turns and after', async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'special-files-server.ts')], { stdout: 'pipe', stderr: 'ignore' });
    let home = '';
    let slowest = 0;
    try {
      const reader = child.stdout.getReader();
      let text = '';
      while (!text.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) throw new Error('The server did not start.');
        text += new TextDecoder().decode(value);
      }
      const info = JSON.parse(text.slice(0, text.indexOf('\n'))) as { port: number; root: string; home: string };
      home = info.home;
      const call = async (path: string, body?: unknown) => {
        const started = Date.now();
        const response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
          signal: AbortSignal.timeout(3000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        }).catch((error) => { throw new Error(`The server stalled: ${error}`); });
        const answer = await response.json();
        slowest = Math.max(slowest, Date.now() - started);
        return answer as any;
      };
      /** Waits for `check`, asking the server all along. */
      const answering = async (check: (change: WorkspaceChange) => boolean, ms = 10_000) => {
        for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
          const change = await call('/changes') as WorkspaceChange;
          if (check(change)) return change;
        }
        throw new Error('Timed out waiting for a change.');
      };
      const agent = async (name: string, command: string) => (await call('/api/agents', { name, kind: 'command', config: { command } })).agent as { id: string };
      // Spaced out, as the watcher misses some of a quick burst.
      const special = [
        'cat > /dev/null', 'mkdir -p w', 'printf one > w/swap.js', 'printf one > plain.js', 'mkfifo pipe.js', 'mkfifo w/pipe.html',
        'ln -s pipe.js link.js', 'ln -s /dev/zero zero.js', 'ln -s /dev/tty tty.js', 'ln -s ../../.. up',
        `python3 -c "import socket; socket.socket(socket.AF_UNIX).bind('sock.js')"`,
        // A file that already waits becomes a pipe.
        'rm w/swap.js; mkfifo w/swap.js', 'printf done',
      ].join('; sleep 0.3; ');
      const maker = await agent('Maker', special);
      const other = await agent('Other', 'cat > /dev/null; sleep 7; mkfifo late.js; printf done');
      await call(`/api/agents/${other.id}/messages`, { text: 'go' });
      await call(`/api/agents/${maker.id}/messages`, { text: 'go' });
      await answering((change) => change.held?.includes('pipe.js') === true && change.held.includes('w/swap.js'));
      const told = await answering((change) => !change.running && change.paths.includes('late.js'), 15_000);
      for (const path of ['plain.js', 'pipe.js', 'link.js', 'zero.js', 'tty.js', 'sock.js', 'w/swap.js', 'w/pipe.html']) expect(told.paths).toContain(path);
      expect(told.truncated).toBe(false);
      // With no turn running, as the owner would.
      Bun.spawnSync(['mkfifo', join(info.root, 'owner.js')]);
      await answering((change) => change.paths.includes('owner.js'));
      // It goes on telling the page of ordinary files.
      writeFileSync(join(info.root, 'after.js'), 'x');
      await answering((change) => change.paths.includes('after.js'));
      expect(slowest).toBeLessThan(2000);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
      if (home) rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('with real agent turns', () => {
  let app: TestApp;
  beforeAll(async () => { app = await createTestApp(); await Bun.sleep(SETTLE_MS); });
  afterAll(() => app.close());

  const FAKE_ACP = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
  const create = async (name: string, kind: string, command: string) =>
    (await (await app.api('POST', '/api/agents', { name, kind, config: { command } })).json() as { agent: { id: string } }).agent;
  const acp = (name: string) => create(name, 'acp', `${process.execPath} ${FAKE_ACP}`);
  const send = (agent: { id: string }, steps: unknown[]) => app.api('POST', `/api/agents/${agent.id}/messages`, { text: `STEPS${JSON.stringify(steps)}STEPS` });
  const events = (type: string) => app.events.filter((event) => event.type === type);
  const changes = () => events('workspace.changed').map((event) => event.data as WorkspaceChange);
  const running = () => app.core.workspace.lastChange().running;

  test('two agents on different files: the first’s shows while the second still works', async () => {
    const [first, second] = [await acp('First'), await acp('Second')];
    const before = changes().length;
    await send(second, [{ sleep: 1500 }, { run: 'second.js' }, { grep: 3500 }, { run: 'second.js' }]);
    await send(first, [{ edit: 'first-edit.js' }, { sleep: 100 }, { run: 'first-run.js' }, { sleep: 2200 }]);
    const told = await until(() => changes()[before], 6000);
    expect(told.paths.sort()).toEqual(['first-edit.js', 'first-run.js']);
    expect(told.running).toBe(true);
    expect(told.held).toEqual(['second.js']);
    const rest = await until(() => changes()[before + 1], 10_000);
    expect(rest.paths).toEqual(['second.js']);
    expect(rest.running).toBe(false);
    // Each version is saved as its turn ends, credited to its agent.
    const commits = events('workspace.commit').map((event) => event.data as { author: string });
    expect(commits.slice(-2).map((commit) => commit.author)).toEqual(['First', 'Second']);
  }, 25_000);

  test('a command that has ended does not hold what another agent writes later', async () => {
    const [first, second] = [await acp('Fifth'), await acp('Sixth')];
    await until(() => !running());
    const before = changes().length;
    await send(first, [{ run: 'early.js' }, { sleep: 4500 }]);
    await send(second, [{ sleep: 1500 }, { run: 'late.js' }, { sleep: 300 }]);
    const told = await until(() => changes()[before], 6000);
    expect(told.paths).toEqual(['late.js']);
    expect(told.held).toEqual(['early.js']);
    expect((await until(() => changes()[before + 1], 10_000)).paths).toEqual(['early.js']);
  }, 25_000);

  test('two agents on the same file: held until both end', async () => {
    const [first, second] = [await acp('Third'), await acp('Fourth')];
    await until(() => !running());
    const before = changes().length;
    await send(first, [{ run: 'both.js' }, { sleep: 1500 }]);
    await send(second, [{ sleep: 1000 }, { run: 'both.js' }, { sleep: 2500 }]);
    const told = await until(() => changes()[before], 10_000);
    expect(told.paths).toEqual(['both.js']);
    expect(told.running).toBe(false);
    expect(changes().length).toBe(before + 1);
  }, 25_000);

  test('a lead’s chain: the worker’s files show while the lead goes on', async () => {
    await until(() => !running());
    // Command-line agents: each turn may be writing all along, but the chain runs them one after the other.
    const worker = await create('Worker', 'command', 'cat > /dev/null; echo "// $RANDOM" > worker.js; sleep 0.3; printf done');
    const lead = await create('Boss', 'command', `cat > /dev/null; case "$KANSEI_MESSAGE" in *"Build it"*)
      curl -s -X POST "$KANSEI_MCP_URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"message_agent","arguments":{"agent":"Worker","message":"go"}}}' > /dev/null; printf sent;;
      *) sleep 3; printf checked;; esac`);
    expect((await app.api('POST', '/api/lead', { agentId: lead.id })).status).toBeLessThan(300);
    const server = Bun.serve({ port: app.core.config.port, hostname: '127.0.0.1', fetch: async (request) => (await (await import('../src/server/app.ts')).handleAppRequest(request, app.core)) ?? new Response('', { status: 404 }) });
    try {
      const before = changes().length;
      await app.api('POST', `/api/agents/${lead.id}/messages`, { text: 'Build it' });
      const told = await until(() => changes()[before], 10_000);
      expect(told.paths).toEqual(['worker.js']);
      // The worker's answer has already started the lead's next turn.
      expect(app.core.runs.isBusy(worker.id)).toBe(false);
      expect(app.core.runs.isBusy(lead.id)).toBe(true);
      expect(told.held).toEqual([]);
      await until(() => !running(), 10_000);
    } finally { await server.stop(true); }
  }, 30_000);
});
