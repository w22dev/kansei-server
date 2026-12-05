/**
 * The dev builds' update feed, `dev-updates.usekansei.com`: a Cloudflare Worker in front of a private R2 bucket (the
 * `DEV` binding; wrangler.sample.jsonc shows the configuration). Only Kansei's own licence keys may follow dev builds
 * (`DEV_KEY_HASHES` in src/server/licence.ts), and this is what keeps the builds themselves to those keys, not only the option.
 *
 * Every request needs `Authorization: Bearer <token>`, where the token is `devFeedToken(key)` (licence.ts): the Kansei
 * server sends it, and gives it to the Mac app's Sparkle, which sends it with the feed and the download (a dev item's
 * notes are in the feed itself).
 * The Worker accepts the tokens in its `DEV_TOKENS` secret (separated by commas).
 *
 * - `/appcast.xml`: the public feed (`updates.usekansei.com/appcast.xml`) with the dev items in `dev-appcast.xml` added.
 * - anything else: that file from the private bucket (the dev zips and disk images, `notes/<version>.html`).
 *
 * Deploy with `bunx wrangler deploy` here, with a wrangler.jsonc made from wrangler.sample.jsonc; see app/README.md, Dev builds.
 */

/** The little of R2's API this uses. */
interface R2Object {
  body?: ReadableStream;
  httpEtag: string;
  size: number;
  writeHttpMetadata(headers: Headers): void;
}
interface R2Bucket {
  get(key: string): Promise<R2Object | null>;
  head(key: string): Promise<R2Object | null>;
}

export interface Env {
  DEV: R2Bucket;
  DEV_TOKENS?: string;
  PUBLIC_FEED?: string;
}

const PUBLIC_FEED = 'https://updates.usekansei.com/appcast.xml';
const DEV_ITEMS = 'dev-appcast.xml';

/** The public feed with the `<item>`s of `devXml` added at the end of its channel. */
export function mergeAppcasts(publicXml: string, devXml: string | null): string {
  const items = devXml ? [...devXml.matchAll(/<item\b[^>]*>[\s\S]*?<\/item>/gi)].map((match) => `    ${match[0].trim()}`) : [];
  if (!items.length) return publicXml;
  const end = publicXml.lastIndexOf('</channel>');
  if (end < 0) throw new Error('The public feed has no channel.');
  return `${publicXml.slice(0, end)}${items.join('\n')}\n  ${publicXml.slice(end)}`;
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Whether the request carries one of the accepted tokens. Compares digests, so how long it takes says nothing. */
export async function authorized(request: Request, tokens: string | undefined): Promise<boolean> {
  const given = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const accepted = (tokens ?? '').split(/[\s,]+/).filter(Boolean);
  if (!given || !accepted.length) return false;
  const mine = await digest(given);
  let found = false;
  for (const token of accepted) {
    const theirs = await digest(token);
    let difference = 0;
    for (let i = 0; i < mine.length; i++) difference |= mine[i]! ^ theirs[i]!;
    if (difference === 0) found = true;
  }
  return found;
}

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed.', { allow: 'GET, HEAD' });
    if (!await authorized(request, env.DEV_TOKENS)) return text(401, 'Dev builds need a Kansei dev key.', { 'www-authenticate': 'Bearer' });

    const path = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '');
    if (path === 'appcast.xml') {
      const response = await fetch(env.PUBLIC_FEED || PUBLIC_FEED, { headers: { accept: 'application/rss+xml' } });
      if (!response.ok) return text(502, `The public feed answered HTTP ${response.status}.`);
      const dev = await env.DEV.get(DEV_ITEMS);
      const xml = mergeAppcasts(await response.text(), dev?.body ? await new Response(dev.body).text() : null);
      return new Response(request.method === 'HEAD' ? null : xml, {
        headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'private, no-store' },
      });
    }
    if (!path || path.includes('..')) return text(404, 'Not found.');

    const object = request.method === 'HEAD' ? await env.DEV.head(path) : await env.DEV.get(path);
    if (!object) return text(404, 'Not found.');
    const headers = new Headers({ etag: object.httpEtag, 'content-length': String(object.size), 'cache-control': 'private, no-store' });
    object.writeHttpMetadata(headers);
    return new Response(request.method === 'HEAD' ? null : object.body, { headers });
  },
};
