import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceChange } from '../src/server/workspace.ts';
import { MAX_PATHS, nextServerStart, SETTLE_MS } from '../src/server/workspace.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const changes = () => app.events.filter((event) => event.type === 'workspace.changed').map((event) => event.data as WorkspaceChange);
const fileEvents = () => app.events.filter((event) => event.type === 'workspace.files').length;
const write = (path: string, text: string) => writeFileSync(join(app.core.workspace.root, path), text);
/** Lets the file watcher and any pending timers run out. */
const settle = () => Bun.sleep(SETTLE_MS + 400);
/** The next change told after `count` changes. */
const nextChange = (count: number, timeoutMs?: number) => until(() => changes()[count], timeoutMs);

describe('telling the Workspace page its files changed', () => {
  test('changes made during a turn are told once, when the turn ends', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const files = fileEvents();
    const turn = workspace.beginRun();
    for (const [index, name] of ['a.html', 'b.js', 'c.css'].entries()) {
      write(name, `/* ${index} */`);
      await Bun.sleep(SETTLE_MS / 2 + 300);
    }
    await settle();
    // Nothing reaches the page while the turn runs, but the backend and error list hear at once.
    expect(changes().length).toBe(before);
    expect(fileEvents()).toBeGreaterThan(files);

    workspace.endRun(turn);
    const told = await nextChange(before);
    expect(told.paths.sort()).toEqual(['a.html', 'b.js', 'c.css']);
    expect(told.mode).toBe('auto');
    expect(told.seq).toBe(Number(workspace.served.split(':')[1]));
    await settle();
    expect(changes().length).toBe(before + 1);
  }, 15_000);

  test('a turn that changed no files tells the page nothing', async () => {
    await settle();
    const before = changes().length;
    const turn = app.core.workspace.beginRun();
    await Bun.sleep(200);
    app.core.workspace.endRun(turn);
    await settle();
    expect(changes().length).toBe(before);
  }, 10_000);

  test('waits for every turn that may have written a file, and holds the owner’s own edits made while one runs', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    // Neither turn's runtime says what its tools do (a command-line agent), so either may have written either file.
    const first = workspace.beginRun();
    const second = workspace.beginRun();
    write('one.js', '1');
    await Bun.sleep(300);
    workspace.endRun(first);
    write('two.js', '2');
    await settle();
    expect(changes().length).toBe(before);
    workspace.endRun(second);
    const told = await nextChange(before);
    expect(told.paths.sort()).toEqual(['one.js', 'two.js']);
  }, 12_000);

  test('edits outside any turn are told once, after they settle', async () => {
    await settle();
    const before = changes().length;
    write('manual-1.css', 'a');
    await Bun.sleep(300);
    write('manual-2.css', 'b');
    await Bun.sleep(SETTLE_MS - 500);
    // Still settling: the second edit restarted the wait.
    expect(changes().length).toBe(before);
    const told = await nextChange(before);
    // macOS's file watcher sometimes merges two quick writes into one report, so only the newest is sure to be named.
    expect(told.paths).toContain('manual-2.css');
    await settle();
    expect(changes().length).toBe(before + 1);
  }, 10_000);

  test('data changes do not reload the page', async () => {
    await settle();
    const before = changes().length;
    write('data/notes.json', '[]');
    await settle();
    expect(changes().length).toBe(before);
  }, 10_000);

  test('a real agent turn writing several files: one change, after its version is saved', async () => {
    await settle();
    const create = async (body: unknown) => (await (await app.api('POST', '/api/agents', body)).json() as { agent: { id: string } }).agent;
    const builder = await create({
      name: 'Builder', kind: 'command',
      config: { command: 'cat > /dev/null; for f in index.html widget.js widget.css server.ts notes.md; do echo "// $f" > "$f"; sleep 0.4; done; printf done' },
    });
    const before = changes().length;
    const commitsBefore = app.events.filter((event) => event.type === 'workspace.commit').length;
    await app.api('POST', `/api/agents/${builder.id}/messages`, { text: 'Build a widget' });
    const told = await nextChange(before, 15_000);
    expect(told.paths.sort()).toEqual(['index.html', 'notes.md', 'server.ts', 'widget.css', 'widget.js']);
    // The turn's version was saved before the page heard.
    const commitIndex = app.events.findIndex((event, index) => event.type === 'workspace.commit' && app.events.slice(0, index).filter((e) => e.type === 'workspace.commit').length >= commitsBefore);
    const changeIndex = app.events.findIndex((event) => event.data === told);
    expect(commitIndex).toBeGreaterThan(-1);
    expect(commitIndex).toBeLessThan(changeIndex);
    await settle();
    expect(changes().length).toBe(before + 1);
  }, 25_000);

  test('the page is served with its change count, and can catch up on the last change', async () => {
    const { workspace } = app.core;
    const html = await (await app.page('/')).text();
    expect(html).toContain(`data-served="${workspace.served}"`);
    const last = await (await app.page('/__kansei/changes')).json() as WorkspaceChange;
    expect(last.seq).toBe(changes().at(-1)!.seq);
    // A page served now already shows that change.
    expect(last.seq).toBeLessThanOrEqual(Number(workspace.served.split(':')[1]));
    expect(last.epoch).toBe(workspace.served.split(':')[0]!);
    // A missing page still carries the helper, so it shows the page once it exists.
    expect(await (await app.page('/nope.png')).text()).toContain('/__kansei/live.js');
    const live = await (await app.page('/__kansei/live.js')).text();
    expect(live).toContain('/__kansei/changes');
    expect(() => new Function(live)).not.toThrow();
  });

  test('the owner can choose to reload only by hand', async () => {
    expect((await app.api('PATCH', '/api/settings', { workspaceUpdates: 'sometimes' })).status).toBe(400);
    const saved = await (await app.api('PATCH', '/api/settings', { workspaceUpdates: 'manual' })).json() as { workspaceUpdates: string };
    expect(saved.workspaceUpdates).toBe('manual');
    await settle();
    const before = changes().length;
    write('by-hand.js', 'x');
    const told = await nextChange(before);
    expect(told.mode).toBe('manual');
    expect(((await (await app.page('/__kansei/changes')).json()) as WorkspaceChange).mode).toBe('manual');
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'auto' });
  }, 10_000);

  // Regressions found in QA (2026-11-28): the page must hear when a turn starts and when the setting changes.

  test('tells the page when the first turn starts and the last one ends', async () => {
    const { workspace } = app.core;
    const turns = () => app.events.filter((event) => event.type === 'workspace.turn').map((event) => (event.data as { running: boolean }).running);
    const before = turns().length;
    const running = async () => ((await (await app.page('/__kansei/changes')).json()) as WorkspaceChange).running;
    expect(await running()).toBe(false);
    const first = workspace.beginRun();
    const second = workspace.beginRun();
    expect(await running()).toBe(true);
    workspace.endRun(first);
    workspace.endRun(first); // one too many changes nothing
    expect(await running()).toBe(true);
    workspace.endRun(second);
    expect(turns().slice(before)).toEqual([true, false]);
    expect(await running()).toBe(false);
  });

  test('the page hears turns and setting changes on its own event stream', async () => {
    const controller = new AbortController();
    const response = await app.page('/__kansei/events', { signal: controller.signal });
    const reader = response.body!.getReader();
    let text = '';
    const heard = (name: string) => until(async () => {
      while (!text.includes(`event: ${name}`)) {
        const { value, done } = await reader.read();
        if (done) return false;
        text += new TextDecoder().decode(value);
      }
      return true;
    }, 3000);
    const turn = app.core.workspace.beginRun();
    await heard('workspace.turn');
    expect(text).toContain('"running":true');
    app.core.workspace.endRun(turn);
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'manual' });
    await heard('workspace.mode');
    expect(text).toContain('"mode":"manual"');
    // Saving the same choice again says nothing.
    const modes = () => app.events.filter((event) => event.type === 'workspace.mode').length;
    const count = modes();
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'manual' });
    expect(modes()).toBe(count);
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'auto' });
    controller.abort();
  });

  // Regression found in QA (2026-11-28, second pass): the page must be able to put its news in order.

  test('stamps every state change the page hears in order, and serves the page and answers with the current stamp', async () => {
    const { workspace } = app.core;
    await settle();
    const stamps = () => app.events
      .filter((event) => ['workspace.changed', 'workspace.turn', 'workspace.mode'].includes(event.type))
      .map((event) => event.data as { epoch: string; version: number });
    const before = stamps().length;
    const turn = workspace.beginRun();
    write('stamped.js', '1');
    await Bun.sleep(400);
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'manual' });
    workspace.endRun(turn);
    await nextChange(changes().length);
    const news = stamps().slice(before);
    // Turn started, setting changed, turn ended, change told: four, each newer than the last, from this start.
    expect(news.length).toBe(4);
    const epoch = workspace.served.split(':')[0]!;
    expect(news.every((stamp) => stamp.epoch === epoch)).toBe(true);
    const versions = news.map((stamp) => stamp.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(new Set(versions).size).toBe(4);
    // The answer a page gets on connecting, and the page itself, carry the newest stamp and the state at it.
    const last = (await (await app.page('/__kansei/changes')).json()) as WorkspaceChange;
    expect(last.version).toBe(versions.at(-1)!);
    expect(last.mode).toBe('manual');
    expect(last.running).toBe(false);
    expect(workspace.served).toBe(`${epoch}:${last.seq}:${last.version}:manual:0`);
    const next = workspace.beginRun();
    expect(workspace.served.endsWith(':manual:1')).toBe(true);
    workspace.endRun(next);
    await app.api('PATCH', '/api/settings', { workspaceUpdates: 'auto' });
  }, 10_000);

  // Partial updates (2026-12-01): the page is told every changed path, or that there were too many to name.

  test('names every changed path, up to MAX_PATHS, and says when there were more', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    mkdirSync(join(workspace.root, 'many'), { recursive: true });
    const turn = workspace.beginRun();
    for (let index = 0; index < MAX_PATHS + 5; index++) write(`many/f${index}.txt`, String(index));
    await Bun.sleep(600);
    workspace.endRun(turn);
    const told = await nextChange(before);
    expect(told.truncated).toBe(true);
    expect(told.paths.length).toBe(MAX_PATHS);
    await settle();
    // The next change is complete again.
    write('one.js', '1');
    const next = await nextChange(before + 1);
    expect(next.paths).toEqual(['one.js']);
    expect(next.truncated).toBe(false);
    rmSync(join(workspace.root, 'many'), { recursive: true });
    await settle();
  }, 20_000);

  test('names every file of a quick burst of writes, though the file watcher misses some', async () => {
    const { workspace } = app.core;
    await settle();
    const before = changes().length;
    const names = ['a', 'b', 'c', 'd', 'e'].map((dir) => `burst/${dir}/${dir}.js`);
    for (const name of names) mkdirSync(join(workspace.root, name, '..'), { recursive: true });
    await settle();
    const after = changes().length;
    for (const name of names) write(name, 'x');
    const told = await nextChange(after);
    expect(names.every((name) => told.paths.includes(name))).toBe(true);
    expect(told.truncated).toBe(false);
    expect(after).toBeGreaterThanOrEqual(before);
    rmSync(join(workspace.root, 'burst'), { recursive: true });
    // Removed files are named too.
    const removed = await nextChange(after + 1);
    expect(names.every((name) => removed.paths.includes(name))).toBe(true);
  }, 15_000);

  test('a page catching up hears every path changed since the count it asks from', async () => {
    const { workspace } = app.core;
    await settle();
    const since = changes().at(-1)?.seq ?? 0;
    write('first.js', '1');
    await nextChange(changes().length);
    write('second.js', '2');
    const second = await nextChange(changes().length);
    const answer = (await (await app.page(`/__kansei/changes?since=${since}`)).json()) as WorkspaceChange;
    expect(answer.seq).toBe(second.seq);
    expect(answer.paths.sort()).toEqual(['first.js', 'second.js']);
    expect(answer.truncated).toBe(false);
    // Without `since`, only the last change; from before anything the server remembers, truncated.
    expect(((await (await app.page('/__kansei/changes')).json()) as WorkspaceChange).paths).toEqual(['second.js']);
    expect(workspace.lastChange(-1).truncated).toBe(true);
    // Nothing new since the newest change.
    expect(workspace.lastChange(second.seq).seq).toBe(second.seq);
  }, 15_000);

  test('a script error in a frame names the frame', async () => {
    await app.page('/__kansei/error', { method: 'POST', body: JSON.stringify({ message: 'boom', source: 'a.js:1', page: '/widgets/a/' }) });
    expect(app.core.workspace.pageErrors.at(-1)).toMatchObject({ message: 'boom', source: 'a.js:1', page: '/widgets/a/' });
  });
});

// QA no-go on dfc9620 (round 6): epochs were start times, and a clock set back made a new server look older.
describe('server starts in order without a clock', () => {
  const folder = mkdtempSync(join(tmpdir(), 'kansei-starts-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const parse = (epoch: string) => /^g([0-9a-z]+)-([0-9a-z]+)$/.exec(epoch)!;

  test('each start is the next generation of the same lineage, whatever the clock says', () => {
    const record = join(folder, 'one.generation');
    const realNow = Date.now;
    const starts: string[] = [];
    for (const offset of [0, -600_000, -86_400_000, 3_600_000, -3_600_000]) {
      Date.now = () => realNow() + offset;
      starts.push(nextServerStart(record));
    }
    Date.now = realNow;
    const parsed = starts.map(parse);
    expect(new Set(parsed.map((match) => match[2])).size).toBe(1);
    expect(parsed.map((match) => parseInt(match[1]!, 36))).toEqual([1, 2, 3, 4, 5]);
    // The record is on disk as written: lineage and count.
    expect(readFileSync(record, 'utf8').trim()).toBe(`${parsed[0]![2]} 5`);
  });

  test('a lost or unreadable record starts a new lineage, which pages and windows do not put in order with the old', () => {
    const record = join(folder, 'two.generation');
    const first = parse(nextServerStart(record));
    rmSync(record);
    const lost = parse(nextServerStart(record));
    expect(lost[1]).toBe('1');
    expect(lost[2]).not.toBe(first[2]);
    writeFileSync(record, 'not a record at all!');
    const unreadable = parse(nextServerStart(record));
    expect(unreadable[1]).toBe('1');
    expect(unreadable[2]).not.toBe(lost[2]);
  });

  test('the Workspace stamps everything with its generation, and the next start of the same Workspace is the next one', () => {
    const { workspace } = app.core;
    const epoch = workspace.served.split(':')[0]!;
    const [, count, lineage] = parse(epoch);
    expect(workspace.lastChange().epoch).toBe(epoch);
    const record = readFileSync(join(app.core.config.home, 'workspaces', 'main.generation'), 'utf8').trim();
    expect(record).toBe(`${lineage} ${count}`);
  });
});

