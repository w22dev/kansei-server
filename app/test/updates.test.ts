import { afterEach, describe, expect, test } from 'bun:test';
import { changelogToHtml, extractChangelogSection, renderIndexHtml, summarizeIndexReleases, upsertAppcastXml } from '../scripts/release-appcast.ts';
import { DEFAULT_UPDATE_URL, updateUrlOption } from '../src/server/config.ts';
import type { UpdateInfo } from '../src/server/types.ts';
import { channelAllowed, compareVersions, isNewerVersion, parseAppcast, parseVersion, Updates } from '../src/server/updates.ts';
import { Bus } from '../src/server/events.ts';
import { keyHash } from '../src/server/licence.ts';
import { VERSION } from '../src/version.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let servers: ReturnType<typeof Bun.serve>[] = [];
let apps: TestApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  for (const server of servers.splice(0)) void server.stop(true);
});

function serveText(handler: () => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/appcast.xml`;
}

describe('version parsing and ordering', () => {
  test('parses valid semver strings and rejects invalid ones', () => {
    expect(parseVersion('0.2.0')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: [] });
    expect(parseVersion('v1.12.3-beta.2+build42')).toEqual({ major: 1, minor: 12, patch: 3, prerelease: ['beta', '2'] });
    expect(parseVersion('')).toBeNull();
    expect(parseVersion('1.2')).toBeNull();
    expect(parseVersion('01.2.3')).toBeNull();
    expect(parseVersion('1.2.3-01')).toBeNull();
  });

  test('compares semver including prereleases', () => {
    expect(compareVersions('0.2.0', '0.1.9')).toBe(1);
    expect(compareVersions('0.1.0', 'v0.1.0')).toBe(0);
    expect(compareVersions('0.2.0-alpha.1', '0.2.0')).toBe(-1);
    expect(compareVersions('0.2.0-beta.2', '0.2.0-beta.10')).toBe(-1);
    expect(compareVersions('0.2.0-1', '0.2.0-alpha')).toBe(-1);
    expect(isNewerVersion('0.2.0', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.2.0-beta.1', '0.2.0')).toBe(false);
    expect(isNewerVersion('not-a-version', '0.1.0')).toBe(false);
  });
});

describe('appcast parsing and URL safety', () => {
  test('reads element tags, enclosure attributes, entities, CDATA, and sorts newest first', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <item>
      <title>Older &amp; Stable</title>
      <pubDate>Sun, 15 Nov 2026 10:00:00 GMT</pubDate>
      <sparkle:releaseNotesLink>https://updates.usekansei.com/notes/0.1.5.html</sparkle:releaseNotesLink>
      <enclosure url="https://updates.usekansei.com/Kansei-0.1.5.zip"
        sparkle:version="5"
        sparkle:shortVersionString="0.1.5"
        length="1234"
        type="application/octet-stream" />
    </item>
    <item>
      <title>Newest</title>
      <pubDate>Sun, 22 Nov 2026 12:30:00 GMT</pubDate>
      <sparkle:version>12</sparkle:version>
      <sparkle:shortVersionString><![CDATA[0.3.0]]></sparkle:shortVersionString>
      <link>https://updates.usekansei.com/notes/0.3.0.html?a=1&amp;b=2</link>
      <enclosure url="https://updates.usekansei.com/Kansei-0.3.0.zip" length="5678" type="application/octet-stream" />
    </item>
  </channel>
</rss>`;
    const parsed = parseAppcast(xml, 'https://updates.usekansei.com/appcast.xml');
    expect(parsed.map((r) => r.version)).toEqual(['0.3.0', '0.1.5']);
    expect(parsed[0]).toEqual({
      version: '0.3.0',
      build: '12',
      channel: null,
      publishedAt: '2026-11-22T12:30:00.000Z',
      notesUrl: 'https://updates.usekansei.com/notes/0.3.0.html?a=1&b=2',
      downloadUrl: 'https://updates.usekansei.com/Kansei-0.3.0.zip',
    });
    expect(parsed[1]?.build).toBe('5');
  });

  test('parses sparkle:channel tags and enforces cumulative channel visibility', () => {
    const xml = `<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
      <item><sparkle:shortVersionString>0.1.0</sparkle:shortVersionString><enclosure url="https://updates.usekansei.com/Kansei-0.1.0.zip" /></item>
      <item><sparkle:shortVersionString>0.2.0-beta.1</sparkle:shortVersionString><sparkle:channel>beta</sparkle:channel><enclosure url="https://updates.usekansei.com/Kansei-0.2.0-beta.1.zip" /></item>
      <item><sparkle:shortVersionString>0.2.0-dev.2</sparkle:shortVersionString><sparkle:channel>DEV</sparkle:channel><enclosure url="https://updates.usekansei.com/Kansei-0.2.0-dev.2.zip" /></item>
      <item><sparkle:shortVersionString>0.9.0</sparkle:shortVersionString><sparkle:channel>nightly</sparkle:channel><enclosure url="https://updates.usekansei.com/Kansei-0.9.0.zip" /></item>
    </channel></rss>`;

    const parsed = parseAppcast(xml, 'https://updates.usekansei.com/appcast.xml');
    expect(parsed.map((r) => [r.version, r.channel])).toEqual([
      ['0.9.0', 'nightly'],
      ['0.2.0-dev.2', 'dev'],
      ['0.2.0-beta.1', 'beta'],
      ['0.1.0', null],
    ]);

    expect(channelAllowed(null, 'stable')).toBe(true);
    expect(channelAllowed('stable', 'stable')).toBe(true);
    expect(channelAllowed('beta', 'stable')).toBe(false);
    expect(channelAllowed('dev', 'stable')).toBe(false);
    expect(channelAllowed('nightly', 'stable')).toBe(false);

    expect(channelAllowed(null, 'beta')).toBe(true);
    expect(channelAllowed('beta', 'beta')).toBe(true);
    expect(channelAllowed('dev', 'beta')).toBe(false);
    expect(channelAllowed('nightly', 'beta')).toBe(false);

    expect(channelAllowed(null, 'dev')).toBe(true);
    expect(channelAllowed('beta', 'dev')).toBe(true);
    expect(channelAllowed('dev', 'dev')).toBe(true);
    expect(channelAllowed('nightly', 'dev')).toBe(false);
  });

  test('drops unsafe or non-https links from public feeds and allows loopback http only on loopback feeds', () => {
    const xml = `<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
      <item>
        <sparkle:shortVersionString>0.9.0</sparkle:shortVersionString>
        <sparkle:releaseNotesLink>javascript:alert(1)</sparkle:releaseNotesLink>
        <link>http://127.0.0.1:9999/notes.html</link>
        <enclosure url="http://evil.example/Kansei.zip" />
      </item>
      <item>
        <sparkle:shortVersionString>0.8.0</sparkle:shortVersionString>
        <sparkle:releaseNotesLink>file:///etc/passwd</sparkle:releaseNotesLink>
        <enclosure url="http://insecure.example/Kansei.zip" />
      </item>
    </channel></rss>`;

    const fromPublic = parseAppcast(xml, 'https://updates.usekansei.com/appcast.xml');
    expect(fromPublic[0]?.notesUrl).toBeNull();
    expect(fromPublic[0]?.downloadUrl).toBeNull();
    expect(fromPublic[1]?.notesUrl).toBeNull();

    const fromLoopback = parseAppcast(xml, 'http://127.0.0.1:8080/appcast.xml');
    expect(fromLoopback[0]?.notesUrl).toBe('http://127.0.0.1:9999/notes.html');
    expect(fromLoopback[0]?.downloadUrl).toBeNull();
  });
});

describe('release-appcast generator', () => {
  test('extracts changelog sections, renders HTML, preserves old entries, and escapes CDATA', () => {
    const changelog = `# Changelog

## Unreleased

- Upcoming work

## 0.2.0 (2026-11-22)

- **Auto updates.** Added Sparkle.
- Escaped \`]]>\` sequence safely.

## 0.1.0 (2026-11-15)

- Initial release.
`;
    const section = extractChangelogSection(changelog, '0.2.0');
    expect(section).toContain('Added Sparkle.');
    expect(section).not.toContain('Initial release.');
    expect(extractChangelogSection(changelog, '9.9.9')).toBe('- Upcoming work');
    expect(extractChangelogSection(changelog, '0.2.0-dev.1')).toBe('- Upcoming work');

    const releasedChangelog = `# Changelog

## 0.2.0 (2026-11-23)

- **Beta notes.** Ready for testing.
`;
    expect(extractChangelogSection(releasedChangelog, '0.2.0-beta.1')).toContain('Beta notes.');

    const html = changelogToHtml(section, '0.2.0', '2026-11-22');
    expect(html).toContain('<h1>Kansei v0.2.0</h1>');
    expect(html).toContain('<strong>Auto updates.</strong>');

    const betaHtml = changelogToHtml(section, '0.2.0-beta.1', '2026-11-22', 'beta');
    expect(betaHtml).toContain('Released 2026-11-22 · Beta');

    const olderXml = upsertAppcastXml(null, {
      version: '0.1.0',
      build: '1',
      zipName: 'Kansei-0.1.0.zip',
      zipBytes: 1000,
      edSignature: 'sig-old',
      baseUrl: 'https://updates.usekansei.com/',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-15T00:00:00Z'),
      notesHtml: '<p>Old</p>',
    });

    const withNewer = upsertAppcastXml(olderXml, {
      version: '0.2.0',
      build: '2',
      zipName: 'Kansei-0.2.0.zip',
      zipBytes: 2048,
      edSignature: 'sig-new',
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T12:00:00Z'),
      notesHtml: '<p>Note ]]> safe</p>',
    });

    // Updating the same version replaces rather than duplicates it.
    const replaced = upsertAppcastXml(withNewer, {
      version: '0.2.0',
      build: '3',
      zipName: 'Kansei-0.2.0.zip',
      zipBytes: 4096,
      edSignature: 'sig-new-3',
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T13:00:00Z'),
      notesHtml: '<p>Updated ]]> note</p>',
    });

    const parsed = parseAppcast(replaced, 'https://updates.usekansei.com/appcast.xml');
    expect(parsed.map((item) => item.version)).toEqual(['0.2.0', '0.1.0']);
    expect(parsed[0]?.build).toBe('3');
    expect(parsed[0]?.downloadUrl).toBe('https://updates.usekansei.com/Kansei-0.2.0.zip');
    expect(parsed[0]?.notesUrl).toBe('https://updates.usekansei.com/notes/0.2.0.html');
    expect(replaced).toContain('sparkle:edSignature="sig-new-3"');
    expect(replaced).not.toContain('<sparkle:channel>');
  });

  test('preserves multi-channel items and keeps index.html centered on the newest stable release', () => {
    const stable010 = upsertAppcastXml(null, {
      version: '0.1.0',
      build: '1',
      channel: 'stable',
      zipName: 'Kansei-0.1.0.zip',
      zipBytes: 1000,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-15T00:00:00Z'),
      notesHtml: '<p>Stable 0.1.0</p>',
    });
    const withBeta = upsertAppcastXml(stable010, {
      version: '0.2.0-beta.1',
      build: '2',
      channel: 'beta',
      zipName: 'Kansei-0.2.0-beta.1.zip',
      zipBytes: 1100,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T10:00:00Z'),
      notesHtml: '<p>Beta 1</p>',
    });
    const withDev = upsertAppcastXml(withBeta, {
      version: '0.2.0-dev.3',
      build: '3',
      channel: 'dev',
      zipName: 'Kansei-0.2.0-dev.3.zip',
      zipBytes: 1200,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T12:00:00Z'),
      notesHtml: '<p>Dev 3</p>',
    });

    expect(withDev).toContain('<sparkle:channel>beta</sparkle:channel>');
    expect(withDev).toContain('<sparkle:channel>dev</sparkle:channel>');

    const parsed = parseAppcast(withDev, 'https://updates.usekansei.com/appcast.xml');
    expect(parsed.map((r) => [r.version, r.channel])).toEqual([
      ['0.2.0-dev.3', 'dev'],
      ['0.2.0-beta.1', 'beta'],
      ['0.1.0', null],
    ]);

    const summaryDuringPrerelease = summarizeIndexReleases(withDev, 'https://updates.usekansei.com', {
      version: '0.2.0-dev.3',
      dmgName: 'Kansei-0.2.0-dev.3.dmg',
    });
    expect(summaryDuringPrerelease.stable?.version).toBe('0.1.0');
    expect(summaryDuringPrerelease.stable?.dmgName).toBe('Kansei-0.1.0.dmg');
    expect(summaryDuringPrerelease.prereleases.map((p) => p.version)).toEqual(['0.2.0-dev.3', '0.2.0-beta.1']);

    const indexDuringPrerelease = renderIndexHtml(summaryDuringPrerelease);
    expect(indexDuringPrerelease).toContain('Download Kansei 0.1.0 (.dmg)');
    expect(indexDuringPrerelease).toContain('Pre-releases');
    expect(indexDuringPrerelease).toContain('v0.2.0-beta.1');
    expect(indexDuringPrerelease).toContain('v0.2.0-dev.3');

    // Once stable 0.2.0 ships, it becomes primary and older 0.2.0 prereleases are omitted from Pre-releases.
    const withStable020 = upsertAppcastXml(withDev, {
      version: '0.2.0',
      build: '4',
      channel: 'stable',
      zipName: 'Kansei-0.2.0.zip',
      zipBytes: 1300,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-23T00:00:00Z'),
      notesHtml: '<p>Stable 0.2.0</p>',
    });
    const summaryAfterStable = summarizeIndexReleases(withStable020, 'https://updates.usekansei.com', {
      version: '0.2.0',
      dmgName: 'Kansei-0.2.0.dmg',
    });
    expect(summaryAfterStable.stable?.version).toBe('0.2.0');
    expect(summaryAfterStable.prereleases).toEqual([]);
    const indexAfterStable = renderIndexHtml(summaryAfterStable);
    expect(indexAfterStable).toContain('Download Kansei 0.2.0 (.dmg)');
    expect(indexAfterStable).not.toContain('Pre-releases');
  });
});

describe('KANSEI_UPDATE_URL option', () => {
  test('defaults to updates.usekansei.com, accepts off values, and rejects unsafe schemes', () => {
    expect(updateUrlOption(undefined)).toBe(DEFAULT_UPDATE_URL);
    expect(updateUrlOption('')).toBeNull();
    expect(updateUrlOption('off')).toBeNull();
    expect(updateUrlOption('false')).toBeNull();
    expect(updateUrlOption('https://updates.usekansei.com/appcast.xml')).toBe('https://updates.usekansei.com/appcast.xml');
    expect(updateUrlOption('http://127.0.0.1:8080/appcast.xml')).toBe('http://127.0.0.1:8080/appcast.xml');
    expect(() => updateUrlOption('http://updates.usekansei.com/appcast.xml')).toThrow(/https:\/\//);
    expect(() => updateUrlOption('not a url')).toThrow();
  });
});

describe('server update checker and API', () => {
  test('fetches newer release on startup, reports via /api/state & /api/updates, and emits update SSE on manual check', async () => {
    let servedVersion = '99.0.0';
    const feedUrl = serveText(() => {
      const xml = upsertAppcastXml(null, {
        version: servedVersion,
        build: '99',
        zipName: `Kansei-${servedVersion}.zip`,
        zipBytes: 12345,
        baseUrl: 'https://updates.usekansei.com',
        minSystemVersion: '26.0',
        publishedAt: new Date('2026-11-22T15:00:00Z'),
        notesHtml: '<p>Release</p>',
      });
      return new Response(xml, { headers: { 'content-type': 'application/xml' } });
    });

    const app = await createTestApp({ updateUrl: feedUrl });
    apps.push(app);

    await until(() => app.events.some((event) => event.type === 'update'));
    const initial = await (await app.api('GET', '/api/updates')).json() as UpdateInfo;
    expect(initial).toMatchObject({
      current: VERSION,
      channel: 'stable',
      latest: '99.0.0',
      latestChannel: 'stable',
      available: true,
      notesUrl: 'https://updates.usekansei.com/notes/99.0.0.html',
      downloadUrl: 'https://updates.usekansei.com/Kansei-99.0.0.zip',
    });
    expect(initial.checkedAt).toBeTruthy();

    const state = await (await app.api('GET', '/api/state')).json() as { update: UpdateInfo; build: string | null; machine: string };
    expect(state.update.latest).toBe('99.0.0');
    // Run from source: no build, which Settings → Updates shows as "(dev, from source)". The machine names the server there.
    expect(state.build).toBeNull();
    expect(state.machine.length).toBeGreaterThan(0);
    expect(state.update.available).toBe(true);

    // Publish an up-to-date feed and check manually.
    servedVersion = VERSION;
    app.events.length = 0;
    const manualRes = await app.api('POST', '/api/updates/check', {});
    expect(manualRes.status).toBe(200);
    const manual = await manualRes.json() as UpdateInfo;
    expect(manual.latest).toBe(VERSION);
    expect(manual.available).toBe(false);
    expect(app.events.some((event) => event.type === 'update')).toBe(true);
  });

  test('switches update channels in-place via /api/settings, re-filters cached feed, and emits update SSE', async () => {
    let xml = upsertAppcastXml(null, {
      version: '0.1.0',
      build: '1',
      channel: 'stable',
      zipName: 'Kansei-0.1.0.zip',
      zipBytes: 1000,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-15T00:00:00Z'),
      notesHtml: '<p>Stable</p>',
    });
    xml = upsertAppcastXml(xml, {
      version: '99.0.0-beta.1',
      build: '2',
      channel: 'beta',
      zipName: 'Kansei-99.0.0-beta.1.zip',
      zipBytes: 1100,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T10:00:00Z'),
      notesHtml: '<p>Beta</p>',
    });
    xml = upsertAppcastXml(xml, {
      version: '99.0.0-dev.2',
      build: '3',
      channel: 'dev',
      zipName: 'Kansei-99.0.0-dev.2.zip',
      zipBytes: 1200,
      baseUrl: 'https://updates.usekansei.com',
      minSystemVersion: '26.0',
      publishedAt: new Date('2026-11-22T12:00:00Z'),
      notesHtml: '<p>Dev</p>',
    });
    xml = xml.replace(
      '</channel>',
      '    <item><sparkle:shortVersionString>99.1.0</sparkle:shortVersionString><sparkle:channel>nightly</sparkle:channel><enclosure url="https://updates.usekansei.com/Kansei-99.1.0.zip" /></item>\n  </channel>',
    );

    const feedUrl = serveText(() => new Response(xml, { headers: { 'content-type': 'application/xml' } }));
    const app = await createTestApp({ updateUrl: feedUrl });
    apps.push(app);

    await until(() => app.events.some((event) => event.type === 'update'));
    expect(await (await app.api('GET', '/api/updates')).json()).toMatchObject({
      channel: 'stable',
      latest: '0.1.0',
      latestChannel: 'stable',
      available: false,
    });

    app.events.length = 0;
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'beta' })).status).toBe(200);
    expect(app.events.findLast((e) => e.type === 'update')?.data).toMatchObject({
      channel: 'beta',
      latest: '99.0.0-beta.1',
      latestChannel: 'beta',
      available: true,
    });
    expect(await (await app.api('GET', '/api/updates')).json()).toMatchObject({
      channel: 'beta',
      latest: '99.0.0-beta.1',
      latestChannel: 'beta',
      available: true,
    });

    // Dev builds are only for Kansei's own keys (licence.test.ts): let the test's key be one.
    app.core.licence.devKeys = new Set([keyHash('TEST-PRO-KEY')]);
    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'dev' })).status).toBe(200);
    expect(await (await app.api('GET', '/api/updates')).json()).toMatchObject({
      channel: 'dev',
      latest: '99.0.0-dev.2',
      latestChannel: 'dev',
      available: true,
    });

    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'stable' })).status).toBe(200);
    expect(await (await app.api('GET', '/api/updates')).json()).toMatchObject({
      channel: 'stable',
      latest: '0.1.0',
      latestChannel: 'stable',
      available: false,
    });

    expect((await app.api('PATCH', '/api/settings', { updateChannel: 'nightly' })).status).toBe(400);
  });

  test('returns 502 on manual failure while background checks stay quiet, and 400 when disabled', async () => {
    const failingFeed = serveText(() => new Response('Server error', { status: 500 }));
    const updates = new Updates(failingFeed, '0.1.0', new Bus());
    expect((await updates.check({ manual: false })).checkedAt).toBeNull();
    await expect(updates.check({ manual: true })).rejects.toMatchObject({ status: 502 });

    const app = await createTestApp({ updateUrl: failingFeed });
    apps.push(app);
    const failed = await app.api('POST', '/api/updates/check', {});
    expect(failed.status).toBe(502);
    expect((await failed.json() as { error: string }).error).toContain('500');

    const disabledApp = await createTestApp({ updateUrl: null });
    apps.push(disabledApp);
    const disabledRes = await disabledApp.api('POST', '/api/updates/check', {});
    expect(disabledRes.status).toBe(400);
    expect((await disabledRes.json() as { error: string }).error).toContain('turned off');
  });
});
