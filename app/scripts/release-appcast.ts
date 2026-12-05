#!/usr/bin/env bun
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Marked } from 'marked';
import { UPDATE_CHANNELS, type UpdateChannel } from '../src/server/types.ts';
import { compareVersions, parseAppcast, parseVersion } from '../src/server/updates.ts';

export const isUpdateChannel = (value: unknown): value is UpdateChannel =>
  UPDATE_CHANNELS.includes(value as UpdateChannel);

export interface AppcastItemInput {
  version: string;
  build: string;
  channel?: UpdateChannel;
  zipName: string;
  zipBytes: number;
  edSignature?: string | null;
  baseUrl: string;
  minSystemVersion: string;
  publishedAt: Date;
  notesHtml: string;
  notesPath?: string;
}

export interface IndexRelease {
  version: string;
  channel: UpdateChannel;
  zipName: string;
  dmgName: string | null;
  notesPath: string;
  publishedDate: string | null;
}

const md = new Marked({ gfm: true, breaks: true });

/** For the notes inside the dev feed: raw HTML comes out as text and a picture as its alt text, so nothing is loaded or run. */
const inlineMd = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html: ({ text }) => escapeXml(text),
    image: ({ text }) => escapeXml(text),
  },
});

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCdata(text: string): string {
  return text.replaceAll(']]>', ']]]]><![CDATA[>');
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Extracts the Markdown body for `version` from CHANGELOG.md, falling back to `## Unreleased` or the base X.Y.Z section. */
export function extractChangelogSection(changelog: string, version: string): string {
  const clean = version.replace(/^v/i, '');
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = changelog.split(/\r?\n/);
  const findSection = (headingPattern: RegExp): string | null => {
    const start = lines.findIndex((line) => headingPattern.test(line));
    if (start === -1) return null;
    const body: string[] = [];
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i]!)) break;
      body.push(lines[i]!);
    }
    const text = body.join('\n').trim();
    return text || null;
  };
  const dash = clean.indexOf('-');
  const baseEscaped = dash > 0 ? clean.slice(0, dash).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
  return (
    findSection(new RegExp(`^##\\s+v?${escaped}(?:\\s|\\(|$)`, 'i'))
    ?? findSection(/^##\s+Unreleased(?:\s|$)/i)
    ?? (baseEscaped ? findSection(new RegExp(`^##\\s+v?${baseEscaped}(?:\\s|\\(|$)`, 'i')) : null)
    ?? ''
  );
}

const notesMarkdown = (markdown: string, version: string) =>
  markdown.trim() || `Kansei v${version.replace(/^v/i, '')} is available.`;

/** Renders Markdown release notes to an HTML fragment. */
export function changelogFragmentHtml(markdown: string, version: string): string {
  return md.parse(notesMarkdown(markdown, version), { async: false }) as string;
}

/**
 * Renders Markdown release notes for a dev item's `<description>`, the only place Sparkle has them from: self-contained,
 * with only the tags Markdown makes and none of the control characters XML does not allow.
 */
export function inlineNotesHtml(markdown: string, version: string): string {
  const html = inlineMd.parse(notesMarkdown(markdown, version), { async: false }) as string;
  return html.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
}

/** Wraps release notes Markdown in a standalone light/dark HTML document for `notes/<version>.html`. */
export function changelogToHtml(
  markdown: string,
  version: string,
  publishedAt?: string,
  channel: UpdateChannel = 'stable',
): string {
  const clean = version.replace(/^v/i, '');
  const fragment = changelogFragmentHtml(markdown, clean);
  const channelName = channel === 'beta' ? 'Beta' : channel === 'dev' ? 'Dev' : null;
  const metaParts = publishedAt
    ? [`Released ${escapeXml(publishedAt)}`, channelName].filter(Boolean)
    : channelName
      ? [`${channelName} release`]
      : [];
  const dateLine = metaParts.length ? `<p class="meta">${metaParts.join(' · ')}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kansei v${escapeXml(clean)}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 24px 20px 32px;
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: light-dark(#1b1b1b, #e8e8e8);
    background: light-dark(#fafafa, #161616);
  }
  main { max-width: 660px; margin: 0 auto; }
  h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.01em; }
  .meta { margin: 0 0 16px; font-size: 12.5px; color: light-dark(#6b6b6b, #a0a0a0); }
  h2, h3 { margin: 18px 0 8px; font-size: 15px; }
  p, ul, ol { margin: 0 0 12px; }
  ul, ol { padding-left: 20px; }
  li { margin: 4px 0; }
  code {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 0.9em;
    padding: 1px 5px;
    border-radius: 5px;
    background: light-dark(#ededec, #262626);
  }
  a { color: light-dark(#2457a6, #9cbcf0); }
</style>
</head>
<body>
<main>
<h1>Kansei v${escapeXml(clean)}</h1>
${dateLine}
${fragment}
</main>
</body>
</html>
`;
}

function itemVersion(block: string): string | null {
  const tag = block.match(/<sparkle:shortVersionString(?:\s[^>]*)?>([\s\S]*?)<\/sparkle:shortVersionString>/i)?.[1]?.trim();
  if (tag && parseVersion(tag)) return tag.replace(/^v/i, '');
  const attr = block.match(/sparkle:shortVersionString\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
  if (attr && parseVersion(attr)) return attr.replace(/^v/i, '');
  const buildTag = block.match(/<sparkle:version(?:\s[^>]*)?>([\s\S]*?)<\/sparkle:version>/i)?.[1]?.trim();
  if (buildTag && parseVersion(buildTag)) return buildTag.replace(/^v/i, '');
  const buildAttr = block.match(/sparkle:version\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
  return buildAttr && parseVersion(buildAttr) ? buildAttr.replace(/^v/i, '') : null;
}

function itemBuild(block: string): string | null {
  return (
    block.match(/<sparkle:version(?:\s[^>]*)?>([\s\S]*?)<\/sparkle:version>/i)?.[1]?.trim()
    ?? block.match(/sparkle:version\s*=\s*["']([^"']+)["']/i)?.[1]?.trim()
    ?? null
  );
}

/**
 * Inserts or replaces `item` in `existingXml` (or starts a new feed), keeping items across channels sorted newest-first.
 *
 * A dev item has its notes only in `<description>`. Sparkle downloads a `releaseNotesLink` whenever there is one and then
 * ignores the description, and for an update it downloaded earlier it does so without the dev feed's token, which the
 * private host refuses. Other channels' notes are public, so they keep their link.
 */
export function upsertAppcastXml(existingXml: string | null, item: AppcastItemInput): string {
  const channel: UpdateChannel = item.channel ?? 'stable';
  if (!isUpdateChannel(channel)) {
    throw new Error(`Invalid update channel: ${String(item.channel)}`);
  }

  const cleanVersion = item.version.replace(/^v/i, '');
  const baseUrl = trimTrailingSlash(item.baseUrl);
  const notesPath = (item.notesPath ?? `notes/${cleanVersion}.html`).replace(/^\/+/, '');
  const notesUrl = `${baseUrl}/${notesPath}`;
  const downloadUrl = `${baseUrl}/${encodeURIComponent(item.zipName)}`;
  const signatureAttr = item.edSignature ? ` sparkle:edSignature="${escapeXml(item.edSignature)}"` : '';

  const newItemBlock = [
    '    <item>',
    `      <title>Kansei ${escapeXml(cleanVersion)}</title>`,
    `      <pubDate>${escapeXml(item.publishedAt.toUTCString())}</pubDate>`,
    ...(channel !== 'stable' ? [`      <sparkle:channel>${escapeXml(channel)}</sparkle:channel>`] : []),
    `      <sparkle:version>${escapeXml(item.build)}</sparkle:version>`,
    `      <sparkle:shortVersionString>${escapeXml(cleanVersion)}</sparkle:shortVersionString>`,
    `      <sparkle:minimumSystemVersion>${escapeXml(item.minSystemVersion)}</sparkle:minimumSystemVersion>`,
    ...(channel !== 'dev' ? [`      <sparkle:releaseNotesLink>${escapeXml(notesUrl)}</sparkle:releaseNotesLink>`] : []),
    `      <description><![CDATA[${escapeCdata(item.notesHtml)}]]></description>`,
    `      <enclosure url="${escapeXml(downloadUrl)}" length="${item.zipBytes}" type="application/octet-stream"${signatureAttr} />`,
    '    </item>',
  ].join('\n');

  const existingBlocks: { version: string; block: string }[] = [];
  if (existingXml) {
    for (const match of existingXml.matchAll(/<item\b[^>]*>[\s\S]*?<\/item>/gi)) {
      const block = match[0];
      const existingVersion = itemVersion(block);
      const existingBuild = itemBuild(block);
      if (existingVersion === cleanVersion || existingBuild === item.build) continue;
      existingBlocks.push({ version: existingVersion ?? '0.0.0', block: `    ${block.trim()}` });
    }
  }

  const all = [{ version: cleanVersion, block: newItemBlock }, ...existingBlocks];
  all.sort((a, b) => compareVersions(b.version, a.version));

  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Kansei Updates</title>
    <link>${escapeXml(baseUrl)}/</link>
    <description>Latest releases of Kansei for Mac</description>
    <language>en</language>
${all.map((entry) => entry.block).join('\n')}
  </channel>
</rss>
`;
}

/** `xml` without its items on `channel`. The public feed never lists dev builds: they are in the private one. */
export function withoutChannel(xml: string, channel: UpdateChannel): string {
  return xml.replace(/\n?[ \t]*<item\b[^>]*>[\s\S]*?<\/item>/gi, (block) => {
    const raw = block.match(/<sparkle:channel(?:\s[^>]*)?>([\s\S]*?)<\/sparkle:channel>/i)?.[1]?.trim().toLowerCase() || 'stable';
    return raw === channel ? '' : block;
  });
}

/** Only `xml`'s items on `channel`, for the private dev feed's `dev-appcast.xml`. */
export function onlyChannel(xml: string, channel: UpdateChannel): string {
  return xml.replace(/\n?[ \t]*<item\b[^>]*>[\s\S]*?<\/item>/gi, (block) => {
    const raw = block.match(/<sparkle:channel(?:\s[^>]*)?>([\s\S]*?)<\/sparkle:channel>/i)?.[1]?.trim().toLowerCase() || 'stable';
    return raw === channel ? block : '';
  });
}

function channelLabel(channel: UpdateChannel): string {
  return channel === 'beta' ? 'Beta' : channel === 'dev' ? 'Dev' : 'Stable';
}

/** Selects the latest stable release and any newer beta/dev prereleases from an appcast for `index.html`. */
export function summarizeIndexReleases(
  appcastXml: string,
  baseUrl: string,
  current: { version: string; dmgName: string | null },
): { stable: IndexRelease | null; prereleases: IndexRelease[] } {
  const cleanBase = trimTrailingSlash(baseUrl);
  const cleanCurrent = current.version.replace(/^v/i, '');
  const releases = parseAppcast(appcastXml, `${cleanBase}/appcast.xml`);
  const items: IndexRelease[] = [];

  for (const release of releases) {
    if (release.channel && release.channel !== 'stable' && release.channel !== 'beta' && release.channel !== 'dev') continue;
    const channel: UpdateChannel = release.channel === 'beta' ? 'beta' : release.channel === 'dev' ? 'dev' : 'stable';
    let zipName = `Kansei-${release.version}.zip`;
    if (release.downloadUrl) {
      try {
        const parsedName = basename(new URL(release.downloadUrl).pathname);
        if (parsedName) zipName = decodeURIComponent(parsedName);
      } catch { /* keep fallback */ }
    }
    const notesPath = release.notesUrl?.startsWith(`${cleanBase}/`)
      ? release.notesUrl.slice(cleanBase.length + 1)
      : release.notesUrl ?? `notes/${release.version}.html`;
    const dmgName = release.version === cleanCurrent
      ? current.dmgName
      : channel === 'stable' && /\.zip$/i.test(zipName)
        ? zipName.replace(/\.zip$/i, '.dmg')
        : null;
    items.push({
      version: release.version,
      channel,
      zipName,
      dmgName,
      notesPath,
      publishedDate: release.publishedAt?.slice(0, 10) ?? null,
    });
  }

  const stable = items.find((item) => item.channel === 'stable') ?? null;
  const newerThanStable = (item: IndexRelease) => !stable || compareVersions(item.version, stable.version) > 0;
  const beta = items.find((item) => item.channel === 'beta' && newerThanStable(item)) ?? null;
  const dev = items.find((item) => item.channel === 'dev' && newerThanStable(item)) ?? null;
  const prereleases = [beta, dev]
    .filter((item): item is IndexRelease => item !== null)
    .sort((a, b) => compareVersions(b.version, a.version));

  return { stable, prereleases };
}

/** Renders a minimal static landing page for the update host (`updates.usekansei.com`). */
export function renderIndexHtml(input: {
  stable: IndexRelease | null;
  prereleases: IndexRelease[];
}): string {
  const primary = input.stable ?? input.prereleases[0] ?? null;
  const secondary = input.stable ? input.prereleases : input.prereleases.slice(1);

  const primaryBlock = primary
    ? (() => {
        const dateSuffix = primary.publishedDate ? ` · ${escapeXml(primary.publishedDate)}` : '';
        const subtitle = primary.channel === 'stable'
          ? `Latest release: v${escapeXml(primary.version)}${dateSuffix}`
          : `Latest ${channelLabel(primary.channel).toLowerCase()} release: v${escapeXml(primary.version)}${dateSuffix}`;
        const dmgLink = primary.dmgName
          ? `<a class="button primary" href="${escapeXml(encodeURIComponent(primary.dmgName))}">Download Kansei ${escapeXml(primary.version)} (.dmg)</a>`
          : '';
        const zipLink = `<a class="button${dmgLink ? '' : ' primary'}" href="${escapeXml(encodeURIComponent(primary.zipName))}">Download archive (.zip)</a>`;
        return `
  <p>${subtitle}</p>
  <div class="actions">
    ${dmgLink}
    ${zipLink}
  </div>
  <div class="links">
    <a href="${escapeXml(primary.notesPath)}">Release notes</a>
    <a href="appcast.xml">Sparkle appcast</a>
  </div>`;
      })()
    : `
  <p>No releases published yet.</p>
  <div class="links">
    <a href="appcast.xml">Sparkle appcast</a>
  </div>`;

  const prereleaseBlock = secondary.length > 0
    ? `
  <section class="prereleases">
    <h2>Pre-releases</h2>
    <ul class="channel-list">
${secondary.map((item) => {
  const file = item.dmgName ?? item.zipName;
  const ext = item.dmgName ? '.dmg' : '.zip';
  const date = item.publishedDate ? `<span class="meta">${escapeXml(item.publishedDate)}</span>` : '';
  return `      <li>
        <span class="channel-meta"><span class="badge">${escapeXml(channelLabel(item.channel))}</span><strong>v${escapeXml(item.version)}</strong>${date}</span>
        <span class="channel-links"><a href="${escapeXml(encodeURIComponent(file))}">Download (${ext})</a><a href="${escapeXml(item.notesPath)}">Notes</a></span>
      </li>`;
}).join('\n')}
    </ul>
    <p class="hint">Kansei users can switch release channels in Settings → Updates.</p>
  </section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kansei Updates</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 48px 20px;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: light-dark(#1b1b1b, #e8e8e8);
    background: light-dark(#f5f5f4, #141414);
  }
  main {
    max-width: 560px;
    margin: 0 auto;
    padding: 28px;
    border: 1px solid light-dark(#dcdcdb, #2e2e2e);
    border-radius: 14px;
    background: light-dark(#ffffff, #1d1d1d);
  }
  h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.02em; }
  h2 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: light-dark(#6b6b6b, #a0a0a0); }
  p { margin: 0 0 18px; color: light-dark(#6b6b6b, #a0a0a0); }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 18px; }
  .button {
    display: inline-block;
    padding: 9px 14px;
    border-radius: 8px;
    border: 1px solid light-dark(#dcdcdb, #2e2e2e);
    background: light-dark(#fafafa, #252525);
    color: inherit;
    text-decoration: none;
    font-weight: 550;
  }
  .button.primary {
    background: light-dark(#1f1f1f, #ececec);
    color: light-dark(#ffffff, #141414);
    border-color: transparent;
  }
  .links { display: flex; gap: 16px; font-size: 13px; }
  .links a, .channel-links a { color: light-dark(#2457a6, #9cbcf0); }
  .prereleases { margin-top: 22px; padding-top: 18px; border-top: 1px solid light-dark(#e5e5e4, #2e2e2e); }
  .channel-list { list-style: none; margin: 0 0 10px; padding: 0; display: grid; gap: 8px; }
  .channel-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 13.5px; }
  .channel-meta { display: inline-flex; align-items: center; gap: 8px; }
  .channel-links { display: inline-flex; gap: 12px; font-size: 13px; }
  .badge {
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid light-dark(#dcdcdb, #383838);
    background: light-dark(#f5f5f4, #262626);
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  .meta { color: light-dark(#6b6b6b, #a0a0a0); font-size: 12.5px; }
  .hint { margin: 0; font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>Kansei for Mac</h1>${primaryBlock}${prereleaseBlock}
</main>
</body>
</html>
`;
}

function readArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[name] = 'true';
    } else {
      args[name] = next;
      i++;
    }
  }
  return args;
}

async function loadExistingAppcast(source: string | undefined, fallbackPath: string): Promise<string | null> {
  if (!source) {
    try { return readFileSync(fallbackPath, 'utf8'); } catch { return null; }
  }
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(10_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Could not fetch existing appcast (${response.status}).`);
    return await response.text();
  }
  try { return readFileSync(source, 'utf8'); } catch { return null; }
}

if (import.meta.main) {
  const args = readArgs(Bun.argv.slice(2));
  const version = args.version?.replace(/^v/i, '');
  const build = args.build;
  const zipPath = args.zip;
  const outDir = args['out-dir'];
  const rawChannel = args.channel ?? 'stable';
  if (!isUpdateChannel(rawChannel)) {
    console.error(`Invalid --channel '${rawChannel}'. Choose stable, beta, or dev.`);
    process.exit(1);
  }
  if (!version || !build || !zipPath || !outDir) {
    console.error('Usage: release-appcast.ts --version <ver> --build <num> --zip <path> --out-dir <dir> [--channel <stable|beta|dev>] [--dmg <path>] [--signature <sig>] [--base-url <url>] [--dev-base-url <url>] [--min-os <ver>] [--changelog <path>] [--existing-appcast <path-or-url>] [--fresh-appcast]');
    process.exit(1);
  }

  // A dev build goes to the private bucket behind dev-updates.usekansei.com (app/updates-worker/), and into its
  // dev-appcast.xml only: the public appcast.xml and index.html are not touched.
  const dev = rawChannel === 'dev';
  const publicBaseUrl = trimTrailingSlash(args['base-url'] ?? 'https://updates.usekansei.com');
  const baseUrl = dev ? trimTrailingSlash(args['dev-base-url'] ?? 'https://dev-updates.usekansei.com') : publicBaseUrl;
  const minSystemVersion = args['min-os'] ?? '26.0';
  const changelogPath = resolve(args.changelog ?? join(dirname(import.meta.dir), '..', 'CHANGELOG.md'));
  const zipBytes = statSync(zipPath).size;
  const zipName = basename(zipPath);
  const dmgName = args.dmg ? basename(args.dmg) : null;
  const publishedAt = new Date();

  let changelog = '';
  try { changelog = readFileSync(changelogPath, 'utf8'); } catch { /* optional */ }
  const section = extractChangelogSection(changelog, version);
  const notesPath = `notes/${version}.html`;
  const fullNotesHtml = changelogToHtml(section, version, publishedAt.toISOString().slice(0, 10), rawChannel);

  const outNotesDir = join(outDir, 'notes');
  mkdirSync(outNotesDir, { recursive: true });
  writeFileSync(join(outDir, notesPath), fullNotesHtml);

  const appcastPath = join(outDir, dev ? 'dev-appcast.xml' : 'appcast.xml');
  const existing = args['fresh-appcast'] === 'true'
    ? null
    : await loadExistingAppcast(args['existing-appcast'], appcastPath);
  const merged = upsertAppcastXml(existing, {
    version,
    build,
    channel: rawChannel,
    zipName,
    zipBytes,
    edSignature: args.signature || null,
    baseUrl,
    minSystemVersion,
    publishedAt,
    notesHtml: dev ? inlineNotesHtml(section, version) : changelogFragmentHtml(section, version),
    notesPath,
  });
  const appcast = dev ? onlyChannel(merged, 'dev') : withoutChannel(merged, 'dev');
  writeFileSync(appcastPath, appcast);
  if (dev) {
    console.log(`Generated ${appcastPath} and ${join(outDir, notesPath)}`);
  } else {
    writeFileSync(join(outDir, 'index.html'), renderIndexHtml(summarizeIndexReleases(appcast, publicBaseUrl, { version, dmgName })));
    console.log(`Generated ${appcastPath}, ${join(outDir, notesPath)}, and ${join(outDir, 'index.html')}`);
  }
}
