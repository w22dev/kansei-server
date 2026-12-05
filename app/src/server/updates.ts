import type { Bus } from './events.ts';
import type { UpdateChannel, UpdateInfo } from './types.ts';

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_FEED_BYTES = 1024 * 1024;

export class UpdateError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

export interface AppcastRelease {
  version: string;
  build: string | null;
  channel: string | null;
  publishedAt: string | null;
  notesUrl: string | null;
  downloadUrl: string | null;
}

/** Whether an appcast item on `itemChannel` is visible when tracking `selected`. */
export function channelAllowed(itemChannel: string | null, selected: UpdateChannel): boolean {
  if (!itemChannel || itemChannel === 'stable') return true;
  if (selected === 'beta') return itemChannel === 'beta';
  if (selected === 'dev') return itemChannel === 'beta' || itemChannel === 'dev';
  return false;
}

function releaseChannel(raw: string | null): UpdateChannel {
  if (raw === 'beta') return 'beta';
  if (raw === 'dev') return 'dev';
  return 'stable';
}

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/** Parses `v?major.minor.patch[-prerelease][+build]` into SemVer 2.0 components, or null when invalid. */
export function parseVersion(raw: string): ParsedVersion | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = trimmed.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  // Numeric prerelease identifiers may not have leading zeros per SemVer 2.0.
  for (const part of prerelease) {
    if (/^\d+$/.test(part) && part.length > 1 && part.startsWith('0')) return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareIdentifiers(a: string, b: string): number {
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  if (numA && numB) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff < 0 ? -1 : 1;
  }
  if (numA !== numB) return numA ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Standard SemVer 2.0 ordering: returns -1 when `a < b`, 0 when equal, 1 when `a > b`. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    if (!left && !right) return a === b ? 0 : a < b ? -1 : 1;
    return left ? 1 : -1;
  }
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;

  const len = Math.max(leftPre.length, rightPre.length);
  for (let i = 0; i < len; i++) {
    const l = leftPre[i];
    const r = rightPre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const cmp = compareIdentifiers(l, r);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** True when both versions are valid SemVer and `candidate` is strictly newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  if (!parseVersion(candidate) || !parseVersion(current)) return false;
  return compareVersions(candidate, current) > 0;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = entity.startsWith('#x') || entity.startsWith('#X')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
    }
  });
}

function cleanXmlText(raw: string): string {
  const unwrapped = raw.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  return decodeXmlEntities(unwrapped).trim();
}

function tagText(xml: string, tagName: string): string | null {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i'));
  if (!match) return null;
  const text = cleanXmlText(match[1]!);
  return text || null;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    attrs[match[1]!.toLowerCase()] = decodeXmlEntities(match[2] ?? match[3] ?? '').trim();
  }
  return attrs;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/** Keeps https:// links, and loopback http:// links only when the feed itself is a loopback test URL. */
function safeUrl(raw: string | null | undefined, feedUrl: string): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && isLoopbackUrl(feedUrl) && isLoopbackUrl(url.href)) return url.href;
  return null;
}

/** Parses Sparkle 2 appcast XML `<item>` entries and returns valid releases sorted newest-first. */
export function parseAppcast(xml: string, feedUrl: string): AppcastRelease[] {
  const releases: AppcastRelease[] = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const item = match[1]!;
    const enclosureMatch = item.match(/<enclosure\b([^>]*?)\/?>/i);
    const enclosure = enclosureMatch ? parseAttributes(enclosureMatch[1]!) : {};

    const shortVersion = tagText(item, 'sparkle:shortVersionString') ?? enclosure['sparkle:shortversionstring'] ?? null;
    const rawBuild = tagText(item, 'sparkle:version') ?? enclosure['sparkle:version'] ?? null;

    const version = shortVersion && parseVersion(shortVersion)
      ? shortVersion.replace(/^v/i, '')
      : rawBuild && parseVersion(rawBuild)
        ? rawBuild.replace(/^v/i, '')
        : null;
    if (!version) continue;

    const rawChannel = tagText(item, 'sparkle:channel');
    const channel = rawChannel ? rawChannel.toLowerCase() : null;

    const pubRaw = tagText(item, 'pubDate');
    const pubDate = pubRaw ? new Date(pubRaw) : null;
    const publishedAt = pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString() : null;

    const notesUrl = safeUrl(tagText(item, 'sparkle:releaseNotesLink'), feedUrl) ?? safeUrl(tagText(item, 'link'), feedUrl);
    const downloadUrl = safeUrl(enclosure.url, feedUrl);

    releases.push({
      version,
      build: rawBuild,
      channel,
      publishedAt,
      notesUrl,
      downloadUrl,
    });
  }

  releases.sort((a, b) => compareVersions(b.version, a.version));
  return releases;
}

type FetchResult = { ok: true; info: UpdateInfo } | { ok: false; error: UpdateError };

/** Checks the Sparkle appcast feed on startup and on a schedule, emitting `update` events when checked. */
export class Updates {
  #info: UpdateInfo;
  #channel: UpdateChannel;
  #cachedReleases: AppcastRelease[] | null = null;
  #lastCheckedAt: string | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #controller: AbortController | null = null;
  #inFlight: Promise<FetchResult> | null = null;
  #stopped = false;
  readonly #intervalMs: number;
  readonly #fetcher: typeof fetch;
  readonly #devFeed: () => { url: string; token: string } | null;

  constructor(
    readonly feedUrl: string | null,
    readonly currentVersion: string,
    private readonly bus: Bus,
    options: { intervalMs?: number; fetcher?: typeof fetch; channel?: UpdateChannel; devFeed?: () => { url: string; token: string } | null } = {},
  ) {
    this.#devFeed = options.devFeed ?? (() => null);
    this.#intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
    this.#fetcher = options.fetcher ?? fetch;
    this.#channel = options.channel ?? 'stable';
    this.#info = this.#computeInfo(null, null);
  }

  get info(): UpdateInfo { return { ...this.#info }; }

  setChannel(channel: UpdateChannel): UpdateInfo {
    if (this.#channel === channel) return this.info;
    // The dev channel reads its own feed, so the releases read for another channel are no use to it, and back.
    if ((this.#channel === 'dev' || channel === 'dev') && this.#devFeed()) this.#cachedReleases = null;
    this.#channel = channel;
    this.#info = this.#computeInfo(this.#cachedReleases, this.#lastCheckedAt);
    if (!this.#stopped) {
      this.bus.emit('update', this.info);
      if (this.feedUrl && this.#cachedReleases === null) {
        void this.check({ manual: false });
      }
    }
    return this.info;
  }

  #computeInfo(releases: AppcastRelease[] | null, checkedAt: string | null): UpdateInfo {
    const newest = releases?.find((release) => channelAllowed(release.channel, this.#channel)) ?? null;
    return {
      current: this.currentVersion,
      channel: this.#channel,
      latest: newest?.version ?? null,
      latestChannel: newest ? releaseChannel(newest.channel) : null,
      available: newest ? isNewerVersion(newest.version, this.currentVersion) : false,
      publishedAt: newest?.publishedAt ?? null,
      // The dev builds' own files need the dev token, which a browser does not send: no links to them.
      notesUrl: this.#open(newest?.notesUrl),
      downloadUrl: this.#open(newest?.downloadUrl),
      checkedAt,
    };
  }

  #open(url: string | null | undefined): string | null {
    const dev = this.#devFeed();
    if (!url) return null;
    try { return dev && new URL(url).origin === new URL(dev.url).origin ? null : url; } catch { return null; }
  }

  start(): void {
    if (!this.feedUrl || this.#stopped) return;
    void this.check({ manual: false });
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = setInterval(() => { void this.check({ manual: false }); }, this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#controller?.abort();
    this.#controller = null;
  }

  async check(options: { manual?: boolean } = {}): Promise<UpdateInfo> {
    const manual = options.manual === true;
    if (!this.feedUrl) {
      if (manual) throw new UpdateError('Update checks are turned off on this server.', 400);
      return this.info;
    }
    if (!this.#inFlight) {
      const dev = this.#channel === 'dev' ? this.#devFeed() : null;
      this.#inFlight = this.#fetchFeed(dev?.url ?? this.feedUrl, dev?.token).finally(() => { this.#inFlight = null; });
    }
    const result = await this.#inFlight;
    if (!result.ok) {
      if (manual) throw result.error;
      return this.info;
    }
    return result.info;
  }

  async #fetchFeed(feedUrl: string, token?: string): Promise<FetchResult> {
    const controller = new AbortController();
    this.#controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    try {
      const response = await this.#fetcher(feedUrl, {
        signal,
        headers: { accept: 'application/rss+xml, application/xml, text/xml;q=0.9', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
      if (!response.ok) {
        return { ok: false, error: new UpdateError(`Could not check for updates (HTTP ${response.status}).`) };
      }
      const declaredLength = Number(response.headers.get('content-length') ?? 0);
      if (declaredLength > MAX_FEED_BYTES) {
        return { ok: false, error: new UpdateError('The update feed is larger than expected.') };
      }
      const xml = await readTextWithLimit(response, MAX_FEED_BYTES);
      if (!/<rss[\s>]|<channel[\s>]/i.test(xml)) {
        return { ok: false, error: new UpdateError('The update feed returned an unexpected format.') };
      }

      const releases = parseAppcast(xml, feedUrl);
      const checkedAt = new Date().toISOString();
      if (!this.#stopped) {
        this.#cachedReleases = releases;
        this.#lastCheckedAt = checkedAt;
        this.#info = this.#computeInfo(releases, checkedAt);
        this.bus.emit('update', this.info);
        return { ok: true, info: this.info };
      }
      return { ok: true, info: this.#computeInfo(releases, checkedAt) };
    } catch (error) {
      if (error instanceof UpdateError) return { ok: false, error };
      return { ok: false, error: new UpdateError('Could not reach the update feed.') };
    } finally {
      if (this.#controller === controller) this.#controller = null;
    }
  }
}

async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new UpdateError('The update feed is larger than expected.');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UpdateError('The update feed is larger than expected.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}
