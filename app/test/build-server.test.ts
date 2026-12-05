import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './helpers.ts';

const work = mkdtempSync(join(tmpdir(), 'kansei-build-'));
let server: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { server?.kill(); rmSync(work, { recursive: true, force: true }); });

// The Mac app packs this program. Built with NODE_ENV=production in the environment (as a release build may be), the
// web UI once came out with development JSX next to React's production build, and the page stayed blank.
test('the packed server serves a production web UI, whatever NODE_ENV it was built with', async () => {
  const out = join(work, 'kansei-server');
  const build = Bun.spawnSync(['scripts/build-server.sh', out], {
    cwd: join(import.meta.dir, '..'), env: { ...process.env, NODE_ENV: 'production' }, stdout: 'pipe', stderr: 'pipe',
  });
  expect(build.stderr.toString()).not.toContain('error:');
  expect(build.exitCode).toBe(0);
  expect(readFileSync(out).includes('jsxDEV(')).toBe(false);

  const port = 39_700 + Math.floor(Math.random() * 200) * 2;
  server = Bun.spawn([out], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, KANSEI_HOME: join(work, 'home'), KANSEI_PORT: String(port), KANSEI_UPDATE_URL: 'off', KANSEI_DEV_UPDATE_URL: 'off' },
    stdout: 'ignore', stderr: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/state`).catch(() => null))?.ok, 20_000);

  const page = await (await fetch(`${base}/`)).text();
  const scripts = [...page.matchAll(/<script[^>]+src="([^"]+)"/g)].map((match) => match[1]!);
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    const code = await (await fetch(new URL(src, base))).text();
    expect(code).not.toContain('jsxDEV');
    expect(code).not.toContain('jsx-dev-runtime');
  }

  // The storage is measured in a worker, which the program has to carry as an entry point of its own.
  const storage = await (await fetch(`${base}/api/storage?days=90`)).json() as { error?: string; breakdown?: { total: number; database: string } };
  expect(storage.error).toBeUndefined();
  expect(storage.breakdown?.database).toBe('dbstat');
  expect(storage.breakdown?.total).toBeGreaterThan(0);
}, 60_000);
