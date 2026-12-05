/**
 * Kansei's real Cursor reading, against the fake `cursor-agent` on this process's PATH (see usage.test.ts). Prints, as
 * JSON, how often Cursor had been started and what its card said at each step.
 */
import { existsSync, readdirSync } from 'node:fs';
import { createTestApp, until } from '../helpers.ts';

const starts = () => readdirSync(process.env.FAKE_STARTS!).length;
const alive = () => readdirSync(process.env.FAKE_STARTS!).some((pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } });
const steps: Record<string, unknown> = {};
const app = await createTestApp();
try {
  const { core } = app;
  core.store.createAgent({ name: 'Cursor', kind: 'acp', config: { command: 'cursor-agent acp' } });
  const card = async (path = '/api/usage') => ((await (await app.api('GET', path)).json()) as { runtimes: Record<string, any>[] }).runtimes[0]!;
  const set = (cursorUsage: boolean) => app.api('PATCH', '/api/settings', { cursorUsage });

  const off = [await card(), await card('/api/usage?refresh=1')];
  await app.api('POST', '/api/presence', {});
  core.usage.warm();
  await Bun.sleep(300);
  steps.off = { starts: starts(), text: off.map((one) => one.off), windows: off.flatMap((one) => one.windows) };

  await set(true);
  await until(() => starts() === 1);
  const read = await card('/api/usage?refresh=1');
  steps.on = { starts: starts(), off: read.off ?? null, error: read.error, windows: read.windows.map((window: any) => [window.label, window.usedPercent]) };
  steps.saved = existsSync(`${core.config.home}/usage/last.json`) && (await Bun.file(`${core.config.home}/usage/last.json`).text()).includes('"cursor"');

  // Off again, then on and off in the middle of a reading: it is stopped, and what it found is dropped.
  await set(false);
  steps.forgotten = !(await Bun.file(`${core.config.home}/usage/last.json`).text()).includes('"cursor"');
  await set(true);
  await until(() => starts() === 2);
  const waiting = card('/api/usage?refresh=1');
  await Bun.sleep(50);
  await set(false);
  await until(() => !alive());
  steps.stopped = { starts: starts(), waiter: !!(await waiting).off, now: !!(await card()).off };
} finally { app.close(); }
console.log(JSON.stringify(steps));
process.exit(0);
