import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inlineNotesHtml, onlyChannel, upsertAppcastXml, withoutChannel } from '../scripts/release-appcast.ts';
import { devFeedToken, keyHash } from '../src/server/licence.ts';
import type { UpdateInfo } from '../src/server/types.ts';
import worker, { authorized, mergeAppcasts, type Env } from '../updates-worker/index.ts';
import { parseAppcast } from '../src/server/updates.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

const TEST_KEY = 'TEST-PRO-KEY';
let servers: ReturnType<typeof Bun.serve>[] = [];
let apps: TestApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  for (const server of servers.splice(0)) void server.stop(true);
});

function serve(handler: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/appcast.xml`;
}

const item = (version: string, build: string, channel: 'stable' | 'beta' | 'dev', baseUrl = 'https://updates.usekansei.com') => ({
  version, build, channel, zipName: `Kansei-${version}.zip`, zipBytes: 1000, baseUrl, minSystemVersion: '26.0',
  publishedAt: new Date('2026-11-27T12:00:00Z'), notesHtml: `<p>${version}</p>`,
});

let publicXml = upsertAppcastXml(null, item('0.3.0', '6', 'stable'));
publicXml = upsertAppcastXml(publicXml, item('0.4.0-beta.1', '7', 'beta'));
const devXml = upsertAppcastXml(null, item('0.4.0-dev.14', '19', 'dev', 'https://dev-updates.usekansei.com'));

describe('release-appcast', () => {
  test('keeps dev items out of the public feed, and only dev items in the private one', () => {
    const mixed = upsertAppcastXml(publicXml, item('0.4.0-dev.13', '18', 'dev'));
    expect(withoutChannel(mixed, 'dev')).toBe(publicXml);
    const dev = onlyChannel(mixed, 'dev');
    expect(dev).toContain('0.4.0-dev.13');
    expect(dev).not.toContain('0.3.0<');
    expect(dev).not.toContain('beta');
  });

  test('a dev item has its notes in the feed and no link Sparkle would fetch them from; other channels keep theirs', () => {
    expect(devXml).not.toContain('releaseNotesLink');
    expect(devXml).not.toContain('/notes/');
    expect(devXml).toContain('<description><![CDATA[<p>0.4.0-dev.14</p>]]></description>');
    for (const version of ['0.3.0', '0.4.0-beta.1']) {
      expect(publicXml).toContain(`<sparkle:releaseNotesLink>https://updates.usekansei.com/notes/${version}.html</sparkle:releaseNotesLink>`);
      expect(publicXml).toContain(`<description><![CDATA[<p>${version}</p>]]></description>`);
    }
  });

  test('inline notes load nothing and cannot break the feed', () => {
    const notes = inlineNotesHtml([
      '- **Bold**, `]]>` and ]]> in text, <tab> and \u0007 a bell',
      '- </description></item><item><title>Injected</title></item>',
      '- <img src="https://example.com/a.png"> ![a "map"](https://example.com/b.png)',
      '',
      '<script>alert(1)</script>',
      '<link rel="stylesheet" href="https://example.com/a.css">',
      '<!-- ]]> -->',
    ].join('\n'), '0.4.0-dev.15');
    expect(notes).toContain('<strong>Bold</strong>');
    expect(notes).toContain('&lt;tab&gt;');
    expect(notes).toContain('a &quot;map&quot;');
    expect(notes).not.toContain('\u0007');
    expect([...new Set([...notes.matchAll(/<\/?([a-z]+)/gi)].map((match) => match[1]))].sort()).toEqual(['code', 'li', 'strong', 'ul']);

    // And if a `]]>` got through, it would not end the section.
    const raw = `${notes}<p>]]></description>]]></p>`;
    const xml = upsertAppcastXml(devXml, { ...item('0.4.0-dev.15', '20', 'dev', 'https://dev-updates.usekansei.com'), notesHtml: raw });
    const description = xml.match(/<description>((?:<!\[CDATA\[[\s\S]*?\]\]>)+)<\/description>/)![1]!;
    expect([...description.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((match) => match[1]).join('')).toBe(raw);
    expect(parseAppcast(mergeAppcasts(publicXml, onlyChannel(xml, 'dev')), 'https://dev-updates.usekansei.com/appcast.xml').map((release) => release.version))
      .toEqual(['0.4.0-dev.15', '0.4.0-dev.14', '0.4.0-beta.1', '0.3.0']);
  });

  test('an unpublished version still has notes to show', () => {
    expect(inlineNotesHtml('', 'v0.4.0-dev.16')).toBe('<p>Kansei v0.4.0-dev.16 is available.</p>\n');
  });
});

// The script run as release.sh runs it. `fixtures/release-appcast/expected` is what it made of the same changelog before
// dev items had their notes inside the feed (4c9bb00), with the dates taken out.
describe('release-appcast run on a changelog with pictures and HTML', () => {
  const fixtures = join(import.meta.dir, 'fixtures', 'release-appcast');
  const script = join(import.meta.dir, '..', 'scripts', 'release-appcast.ts');
  const read = (...path: string[]) => readFileSync(join(...path), 'utf8');
  const undated = (text: string) => text
    .replace(/<pubDate>[^<]*<\/pubDate>/g, '<pubDate>DATE</pubDate>')
    .replace(/\b\d{4}-\d\d-\d\d\b/g, 'DATE');
  let dir = '';

  function run(channel: 'stable' | 'beta' | 'dev', version: string, build: string, existing?: string) {
    dir ||= mkdtempSync(join(tmpdir(), 'kansei-appcast-'));
    const zip = join(dir, `Kansei-${version}.zip`);
    writeFileSync(zip, 'zip');
    const out = join(dir, channel);
    const result = Bun.spawnSync([process.execPath, script, '--version', version, '--build', build, '--channel', channel, '--zip', zip,
      '--signature', 'sig', '--changelog', join(fixtures, 'CHANGELOG.md'), '--out-dir', out, ...(existing ? ['--existing-appcast', existing] : ['--fresh-appcast'])]);
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    return out;
  }

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  test('stable and beta come out exactly as before', () => {
    const stable = run('stable', '9.1.0', '90');
    const beta = run('beta', '9.2.0-beta.1', '91', join(stable, 'appcast.xml'));
    for (const [channel, out] of [['stable', stable], ['beta', beta]] as const) {
      const expected = join(fixtures, 'expected', channel);
      const files = (root: string) => readdirSync(root, { recursive: true }).map(String).sort();
      expect(files(out)).toEqual(files(expected));
      for (const file of files(expected).filter((name) => /\.(xml|html)$/.test(name))) {
        expect(undated(read(out, file))).toBe(read(expected, file));
      }
    }
    // The fixture is worth comparing: its pictures and HTML do reach these feeds.
    for (const tag of ['<img src="https://example.com/a.png"', '<kbd>', '<details>']) expect(read(beta, 'appcast.xml')).toContain(tag);
  });

  test('dev is self-contained', () => {
    const out = run('dev', '9.2.0-dev.1', '92');
    const xml = read(out, 'dev-appcast.xml');
    expect(xml).not.toContain('releaseNotesLink');
    const notes = xml.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/)![1]!;
    expect([...new Set([...notes.matchAll(/<\/?([a-z0-9]+)/gi)].map((match) => match[1]))].sort()).toEqual(['a', 'code', 'li', 'strong', 'ul']);
    expect(notes).not.toMatch(/<[^>]*\s(?:src|style|on\w+)\s*=/i);
    expect(notes).toContain('<strong>A picture:</strong> the agent list');
    expect(notes).toContain('&lt;kbd&gt;');
    // The page uploaded beside the feed is not changed by any of this.
    expect(undated(read(out, 'notes', '9.2.0-dev.1.html'))).toBe(read(fixtures, 'expected', 'dev', 'notes', '9.2.0-dev.1.html'));
  });
});

describe('the dev feed Worker', () => {
  const token = devFeedToken(TEST_KEY);
  const bucket = (files: Record<string, string>): Env['DEV'] => {
    const object = (key: string) => key in files
      ? { body: new Response(files[key]).body!, httpEtag: '"e"', size: files[key]!.length, writeHttpMetadata(headers: Headers) { headers.set('content-type', 'application/zip'); } }
      : null;
    return { get: async (key) => object(key), head: async (key) => object(key) };
  };
  const call = (path: string, env: Env, auth?: string) =>
    worker.fetch(new Request(`https://dev-updates.usekansei.com/${path}`, { headers: auth ? { authorization: auth } : {} }), env);

  test('accepts only the tokens it was given', async () => {
    const request = (auth?: string) => new Request('https://x/', { headers: auth ? { authorization: auth } : {} });
    expect(await authorized(request(`Bearer ${token}`), `other, ${token}`)).toBe(true);
    expect(await authorized(request(`Bearer ${token}`), undefined)).toBe(false);
    expect(await authorized(request(`Bearer ${devFeedToken('SOMEONE-ELSE')}`), token)).toBe(false);
    expect(await authorized(request(TEST_KEY), token)).toBe(false);
    expect(await authorized(request(), token)).toBe(false);
  });

  test('serves the public feed with the dev items added, and the private files, only with a token', async () => {
    const env: Env = { DEV: bucket({ 'dev-appcast.xml': devXml, 'Kansei-0.4.0-dev.14.zip': 'zip' }), DEV_TOKENS: token, PUBLIC_FEED: serve(() => new Response(publicXml)) };
    for (const path of ['appcast.xml', 'Kansei-0.4.0-dev.14.zip', 'dev-appcast.xml']) {
      expect((await call(path, env)).status).toBe(401);
      expect((await call(path, env, `Bearer ${devFeedToken('SOMEONE-ELSE')}`)).status).toBe(401);
    }

    const feed = await call('appcast.xml', env, `Bearer ${token}`);
    expect(feed.status).toBe(200);
    const xml = await feed.text();
    for (const version of ['0.3.0', '0.4.0-beta.1', '0.4.0-dev.14']) expect(xml).toContain(`<sparkle:shortVersionString>${version}<`);
    expect(xml).toContain('https://dev-updates.usekansei.com/Kansei-0.4.0-dev.14.zip');
    expect(xml.trim()).toEndWith('</rss>');

    const zip = await call('Kansei-0.4.0-dev.14.zip', env, `Bearer ${token}`);
    expect(zip.status).toBe(200);
    expect(await zip.text()).toBe('zip');
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect((await call('missing.zip', env, `Bearer ${token}`)).status).toBe(404);
  });

  test('passes the public feed through when there are no dev items yet', () => {
    expect(mergeAppcasts(publicXml, null)).toBe(publicXml);
    expect(mergeAppcasts(publicXml, upsertAppcastXml(null, item('0.4.0-dev.1', '9', 'dev')).replace(/<item[\s\S]*<\/item>/, ''))).toBe(publicXml);
  });
});

describe('the server', () => {
  test('reads the dev feed with the token on the dev channel, and links to none of its files', async () => {
    const seen: (string | null)[] = [];
    const devUrl = serve((request) => {
      seen.push(request.headers.get('authorization'));
      return new Response(mergeAppcasts(publicXml, devXml.replaceAll('https://dev-updates.usekansei.com', new URL(request.url).origin)));
    });
    const app = await createTestApp({ updateUrl: serve(() => new Response(publicXml)), devUpdateUrl: devUrl });
    apps.push(app);
    app.core.licence.devKeys = new Set([keyHash(TEST_KEY)]);
    await until(() => app.events.some((event) => event.type === 'update'));
    expect(seen).toEqual([]);

    app.events.length = 0;
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'dev' })).status).toBe(200);
    await until(() => app.events.some((event) => event.type === 'update' && (event.data as UpdateInfo).latest === '0.4.0-dev.14'));
    expect(seen).toEqual([`Bearer ${devFeedToken(TEST_KEY)}`]);
    expect(app.core.updates.info).toMatchObject({ channel: 'dev', latestChannel: 'dev', notesUrl: null, downloadUrl: null });

    // Back on beta, the public feed again.
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'beta' })).status).toBe(200);
    await until(() => app.core.updates.info.latest === '0.4.0-beta.1');
    expect(seen.length).toBe(1);
  });

  test('gives the dev feed and token only to its own Mac, and only for a dev key', async () => {
    const app = await createTestApp({ devUpdateUrl: 'https://dev-updates.usekansei.com/appcast.xml' });
    apps.push(app);
    expect((await app.api('GET', '/api/licence/dev-feed')).status).toBe(404);

    app.core.licence.devKeys = new Set([keyHash(TEST_KEY)]);
    const response = await app.api('GET', '/api/licence/dev-feed');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://dev-updates.usekansei.com/appcast.xml', token: devFeedToken(TEST_KEY) });
    expect((await app.api('GET', '/api/licence/dev-feed', undefined, { host: 'my-mac.tailnet.ts.net:8800' })).status).toBe(403);
    // The token is not the key, and the key is not anywhere in what clients are sent.
    expect(devFeedToken(TEST_KEY)).not.toContain(TEST_KEY);
    expect(JSON.stringify(await (await app.api('GET', '/api/state')).json())).not.toContain(devFeedToken(TEST_KEY));
  });
});
