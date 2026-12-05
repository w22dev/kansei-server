import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Bus } from './events.ts';
import { workspaceThemeCss } from './themes.ts';
import type { Agent, AgentConfig, LookAccess, Settings } from './types.ts';

/**
 * Looking at the Workspace: an agent the owner allowed (`config.look`) asks for a picture of it, and the Mac app draws
 * one. The app never captures the pane the owner uses. It opens the page again, out of sight and with nothing kept
 * (`apple/Kansei/Model/WorkspaceLook.swift`), and sends the picture back.
 *
 * That second page must change nothing and, unless the owner also allowed it (`config.lookHealth`), must not show Health.
 * Pages are written by agents, so neither is left to the page. It is served from an address of its own, a loopback port
 * that answers looks and nothing else (`serve`): its only way in is `/__kansei/look/<token>`, which gives it a cookie,
 * and a request without that cookie is refused, whatever the page did to leave it out. The app blocks every request from
 * the page to any other address, and the pages' Content-Security-Policy says the same.
 *
 * Only the owner sets `look` and `lookHealth` (`Core.setLook`): the Mac app, through its broker with Touch ID (admin.ts),
 * or a paired device with its session (`PUT /api/agents/:id/look`). No other request changes them.
 */

export class LookError extends Error {}

/** Where the picture is asked for; the Mac app fills in what is left out from what the owner has open. */
interface LookArgs { path?: string; space?: string; width?: number; height?: number }

interface Look {
  id: string;
  token: string;
  renderer: string;
  health: boolean;
  /** The canvas's Health frames and sections, read once. */
  marks: HealthMarks;
  path: string;
  space: string | null;
  url: string | null;
  /** The page asked for something with the look's cookie, so what it loaded went through `guard`. */
  guarded: boolean;
  /** Something about Health was left out of the page. */
  hidHealth: boolean;
  finish(result: { png: Buffer; appearance: 'light' | 'dark' } | LookError): void;
}

export interface LookResult { png: Buffer; width: number; height: number; space: string | null; path: string; description: string }

export const LOOK_SIZE = { minWidth: 320, maxWidth: 2560, minHeight: 240, maxHeight: 2000 } as const;
export const LOOKS_PER_MINUTE = 6;
/** The largest picture taken from the app, as base64 in JSON. */
export const MAX_LOOK_BODY = 40 * 1024 * 1024;
const COOKIE = 'kansei_look';
/** On every request a look passes on, so a Workspace backend can skip what it would refresh or save for a real visit. */
export const LOOK_HEADER = 'x-kansei-look';
const NOT_ALLOWED = 'The owner has not let you see the Workspace. They can turn on "Can see the Workspace" in your settings.';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const refused = (error: string) => Response.json({ error }, { status: 403, headers: { 'cache-control': 'no-store' } });

export const lookAccess = (config: AgentConfig): LookAccess => (!config.look ? 'off' : config.lookHealth ? 'health' : 'workspace');

/** The same settings with another access. */
export function withLookAccess(config: AgentConfig, access: LookAccess): AgentConfig {
  const { look: _look, lookHealth: _health, ...rest } = config;
  return { ...rest, ...(access === 'off' ? {} : { look: true }), ...(access === 'health' ? { lookHealth: true } : {}) };
}

/** `text` and what it says once decoded, until decoding changes nothing: an address can carry another address inside it. */
function decodings(text: string): string[] {
  const all = [text];
  for (let pass = 0; pass < 5; pass++) {
    let next: string;
    try { next = decodeURIComponent(all.at(-1)!.replace(/\+/g, ' ')); } catch { break; }
    if (next === all.at(-1)) break;
    all.push(next);
  }
  return all;
}

/** Where a Workspace address is about Health: "health" as a whole word anywhere in it (`/api/health`, `?space=health`, `widgets=health`). */
export const namesHealth = (url: URL): boolean => decodings(url.pathname + url.search).some((address) => /(^|[^a-z0-9])health([^a-z0-9]|$)/i.test(address));

/** The Health data itself, `/api/health` and everything under it. Refused whatever asks for it. */
export const isHealthData = (url: URL): boolean => decodings(url.pathname).some((path) => /^\/+api\/+health(\/|$)/i.test(path));

/** Sign-in pages and callbacks. A picture needs none, and opening one can save credentials. */
export const signsIn = (url: URL): boolean => decodings(url.pathname).some((path) => /oauth|callback|auth|login|sign-?in/i.test(path));

/** What on the Workspace's canvas is Health, by id, whatever it is called and whichever space it is in. */
export interface HealthMarks { frames: Set<string>; pages: Set<string>; sections: Set<string> }

/** Reads the canvas's frames (`data/canvas.json`): those whose `widgets` include `health`, their pages and their sections. */
export function healthMarks(workspace: string): HealthMarks {
  const marks: HealthMarks = { frames: new Set(), pages: new Set(), sections: new Set() };
  let frames: unknown;
  try { frames = (JSON.parse(readFileSync(join(workspace, 'data', 'canvas.json'), 'utf8')) as { frames?: unknown }).frames; } catch { return marks; }
  if (!Array.isArray(frames)) return marks;
  const texts = (value: unknown) => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string').map((each) => each.trim()).filter(Boolean) : []);
  for (const raw of frames) {
    if (!raw || typeof raw !== 'object') continue;
    const frame = raw as Record<string, unknown>;
    if (!texts(frame.widgets).some(isHealthWidget)) continue;
    if (typeof frame.id === 'string' && frame.id) marks.frames.add(frame.id);
    if (typeof frame.page === 'string') try { marks.pages.add(new URL(frame.page, 'http://workspace').pathname); } catch { /* not an address */ }
    for (const id of texts(frame.sections)) marks.sections.add(id);
  }
  return marks;
}

const isHealthWidget = (folder: string) => /^(\.?\/?widgets\/)?health\/?$/i.test(folder);
/** A section the Health widget owns: `health`, `health-today-widget`, or one a Health frame of the canvas lists. */
const isHealthSection = (id: string, marks: HealthMarks) => /^health([-_]|$)/i.test(id) || marks.sections.has(id);

/** Whether an address is a page or a frame of Health. */
function isHealthPage(url: URL, marks: HealthMarks): boolean {
  const list = (name: string) => url.searchParams.getAll(name).flatMap((value) => value.split(',')).map((value) => value.trim());
  return namesHealth(url) || marks.frames.has(url.searchParams.get('f') ?? '') || marks.pages.has(url.pathname)
    || list('widgets').some(isHealthWidget) || list('sections').some((id) => isHealthSection(id, marks));
}

const LOCK = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
/** In place of a Health section on a page that shows others too. */
const SECTION_PLACEHOLDER = `<div data-kansei-private style="display:grid;place-content:center;justify-items:center;gap:8px;text-align:center;min-height:96px;padding:16px">${LOCK}<b>Health is private</b><span>It is not shown to this agent.</span></div>`;

/** `html` with the content of every Health section replaced. */
export function withoutHealth(html: string, marks: HealthMarks): { html: string; hid: boolean } {
  let hid = false;
  const words = (value: string | null) => (value ?? '').toLowerCase().split(/[\s,]+/);
  const out = new HTMLRewriter().on('*', {
    element(element) {
      const name = element.tagName.toLowerCase();
      // Only named like it: the page's own head. What these load is refused by its address.
      if (['link', 'meta', 'base', 'title'].includes(name) || (['script', 'style'].includes(name) && element.hasAttribute('src'))) return;
      const health = isHealthSection(element.getAttribute('id') ?? '', marks)
        || words(element.getAttribute('class')).includes('health-widget')
        || words(element.getAttribute('data-space')).includes('health')
        || [element.getAttribute('data-widget'), element.getAttribute('data-widgets')].some((value) => words(value).some(isHealthWidget));
      if (!health) return;
      hid = true;
      if (['script', 'style', 'template', 'img', 'input', 'br', 'hr', 'source', 'embed', 'area', 'col', 'track', 'wbr', 'iframe', 'object', 'video', 'audio', 'canvas'].includes(name)) element.remove();
      else element.setInnerContent(SECTION_PLACEHOLDER, { html: true });
    },
  }).transform(html);
  return { html: out, hid };
}

/** The drawn page loads from its own address and nowhere else. The app enforces the same below the page (WorkspaceLook.swift). */
const PAGE_POLICY = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self' data: blob:; frame-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'none'";

/** The page a look opens, as an address inside the Workspace, or null for one it may not open. */
function pageAddress(path: string, origin: string): URL | null {
  if (path.length > 500 || !path.startsWith('/') || /^\/[/\\]/.test(path) || path.includes('\\')) return null;
  let url: URL;
  try { url = new URL(path, origin); } catch { return null; }
  if (url.origin !== new URL(origin).origin) return null;
  let first: string | undefined;
  try { first = decodeURIComponent(url.pathname).split('/').filter(Boolean)[0]; } catch { return null; }
  return first === 'api' || first === '__kansei' || signsIn(url) ? null : url;
}

const isSpace = (value: string) => /^[A-Za-z0-9][\w-]{0,63}$/.test(value);

function checkArgs(raw: Record<string, unknown>, origin: string): LookArgs {
  const args: LookArgs = {};
  if (raw.space !== undefined) {
    if (typeof raw.space !== 'string' || !isSpace(raw.space)) throw new LookError('"space" must be a space id: letters, digits, hyphens and underscores.');
    args.space = raw.space;
  }
  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string' || !pageAddress(raw.path, origin)) throw new LookError('"path" must be a page of the Workspace, starting with "/", for example "/classic.html".');
    args.path = raw.path;
  }
  for (const [name, min, max] of [['width', LOOK_SIZE.minWidth, LOOK_SIZE.maxWidth], ['height', LOOK_SIZE.minHeight, LOOK_SIZE.maxHeight]] as const) {
    const value = raw[name];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new LookError(`"${name}" must be a whole number from ${min} to ${max}.`);
    args[name] = value;
  }
  return args;
}

/** A PNG's size, read from its header, or null when it is not a PNG. */
function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export class Looks {
  /** The Mac apps connected now that can draw the Workspace, newest last. */
  #renderers: string[] = [];
  #looks = new Map<string, Look>();
  /** When each agent last looked, for the limit. */
  #recent = new Map<string, number[]>();
  /** How long the Mac app has for one picture. Some programs give up on a tool after a minute. */
  timeoutMs = 45_000;
  now: () => number = Date.now;

  constructor(
    private readonly bus: Bus,
    private readonly agent: (id: string) => Agent | null,
    private readonly workspaceUrl: () => string,
    private readonly settings: () => Settings,
    private readonly workspaceRoot: () => string,
  ) {}

  /** Where the pages that are drawn are served (`listen`). */
  origin: string | null = null;
  #server: ReturnType<typeof Bun.serve> | null = null;

  /** Opens the looks' own address: a free port on this machine only. */
  listen(answer: (request: Request) => Promise<Response>): void {
    this.#server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: answer });
    this.origin = `http://127.0.0.1:${this.#server.port}`;
  }

  stop(): void {
    void this.#server?.stop(true);
    this.#server = null;
    this.origin = null;
  }

  /** A Mac app on this Mac is here and can draw the Workspace, until `close` is called. */
  connect(): { id: string; close(): void } {
    const id = randomUUID();
    this.#renderers.push(id);
    return {
      id,
      close: () => {
        this.#renderers = this.#renderers.filter((other) => other !== id);
        for (const look of [...this.#looks.values()]) if (look.renderer === id) look.finish(new LookError('The Kansei Mac app closed before it could draw the Workspace.'));
      },
    };
  }

  /** Draws the Workspace for an agent. Whether it may is read from its settings now, and again once the picture is here. */
  async look(agentId: string, raw: Record<string, unknown>): Promise<LookResult> {
    const agent = this.agent(agentId);
    if (!agent?.config.look) throw new LookError(NOT_ALLOWED);
    const args = checkArgs(raw, this.workspaceUrl());
    const renderer = this.#renderers.at(-1);
    if (!renderer || !this.origin) throw new LookError('The Workspace cannot be drawn now: the Kansei Mac app is not open on the Mac Kansei runs on. Ask the owner to open it.');
    const since = this.now() - 60_000;
    const recent = (this.#recent.get(agentId) ?? []).filter((at) => at > since);
    if (recent.length >= LOOKS_PER_MINUTE) {
      throw new LookError(`You can look at the Workspace ${LOOKS_PER_MINUTE} times a minute. Try again in ${Math.max(1, Math.ceil((recent[0]! - since) / 1000))} seconds.`);
    }
    this.#recent.set(agentId, [...recent, this.now()]);

    const health = agent.config.lookHealth === true;
    let finish: Look['finish'] = () => {};
    const outcome = new Promise<Parameters<Look['finish']>[0]>((resolve) => { finish = resolve; });
    const look: Look = {
      id: randomUUID(), token: randomBytes(24).toString('hex'), renderer, health, marks: healthMarks(this.workspaceRoot()),
      path: args.path ?? '/', space: args.space ?? null, url: null, guarded: false, hidHealth: false, finish,
    };
    this.#looks.set(look.id, look);
    const timer = setTimeout(() => finish(new LookError('The Kansei Mac app did not draw the Workspace in time. Try again.')), this.timeoutMs);
    timer.unref?.();
    try {
      this.bus.emit('workspace.look', { renderer, id: look.id, start: `${this.origin}/__kansei/look/${look.token}`, ...args });
      const result = await outcome;
      if (result instanceof LookError) throw result;
      const size = pngSize(result.png);
      if (!size) throw new LookError('The Kansei Mac app did not send a picture.');
      if (!look.guarded) throw new LookError('The Workspace page did not load.');
      // The owner may have changed their mind while it was drawn.
      const now = this.agent(agentId);
      if (!now?.config.look || (health && !now.config.lookHealth)) throw new LookError(NOT_ALLOWED);
      return {
        png: result.png, ...size, space: look.space, path: look.path,
        description: `${look.url}, ${size.width}×${size.height}, ${this.settings().theme} theme, ${result.appearance}.${look.hidHealth ? ' Health is hidden: the owner has not let you see it.' : ''}`,
      };
    } finally {
      clearTimeout(timer);
      this.#looks.delete(look.id);
      // A picture that never came: the app is told to drop it. One that did has nothing left to drop.
      this.bus.emit('workspace.look.end', { renderer, id: look.id });
    }
  }

  /** The Mac app's answer for a look: a picture, or why there is none. False when nothing waits for it any more. */
  answer(id: string, body: Record<string, unknown>): boolean {
    const look = this.#looks.get(id);
    if (!look) return false;
    if (typeof body.png === 'string') look.finish({ png: Buffer.from(body.png, 'base64'), appearance: body.appearance === 'dark' ? 'dark' : 'light' });
    else look.finish(new LookError(typeof body.error === 'string' && body.error.trim() ? `The Workspace could not be drawn: ${body.error.trim().slice(0, 300)}` : 'The Workspace could not be drawn.'));
    return true;
  }

  /**
   * Answers one request to the looks' own address. Nothing gets past it without a look's cookie; what does is handed to
   * `workspace` (the page's files and its backend), and what comes back is stripped of Health.
   */
  async serve(request: Request, workspace: (request: Request) => Promise<Response> | Response): Promise<Response> {
    if (!this.origin || request.headers.get('host') !== new URL(this.origin).host) return new Response('Unknown host', { status: 403 });
    const url = new URL(request.url);
    const start = url.pathname.match(/^\/__kansei\/look\/([0-9a-f]+)$/);
    if (start) return this.#open(start[1]!, url.searchParams);
    const look = this.#find(request.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`))?.[1] ?? '');
    if (!look) return refused('This look at the Workspace is over.');
    look.guarded = true;
    // Nothing is changed by looking. Pages get the answer their own ?stub=1 gives.
    if (!SAFE_METHODS.has(request.method)) return Response.json({ ok: true, stubbed: true }, { headers: { 'cache-control': 'no-store' } });
    if (request.headers.has('upgrade')) return refused('A page that is only drawn opens no sockets.');
    if (signsIn(url)) return refused('A page that is only drawn signs in nowhere.');
    // What agents change meanwhile is not news to a page that is only drawn.
    if (url.pathname === '/__kansei/events') return this.bus.sse(request.signal, () => false);
    if (!look.health) {
      const data = isHealthData(url);
      if (data || isHealthPage(url, look.marks)) {
        look.hidHealth = true;
        if (!data && request.headers.get('accept')?.includes('text/html')) return this.#healthPlaceholder();
        return refused('Health is hidden in this look at the Workspace.');
      }
    }
    const headers = new Headers(request.headers);
    // The page's backend never sees the cookie, and can tell it is only being looked at.
    headers.delete('cookie');
    headers.set(LOOK_HEADER, '1');
    return this.#clean(look, await workspace(new Request(request.url, { method: request.method, headers, signal: request.signal })));
  }

  async #clean(look: Look, response: Response): Promise<Response> {
    const headers = new Headers(response.headers);
    // A backend cannot replace or clear the look's cookie.
    headers.delete('set-cookie');
    headers.append('content-security-policy', PAGE_POLICY);
    headers.set('x-dns-prefetch-control', 'off');
    const type = headers.get('content-type') ?? '';
    if (look.health || !response.body || !/text\/html|application\/xhtml\+xml/i.test(type)) return new Response(response.body, { status: response.status, headers });
    const { html, hid } = withoutHealth(await response.text(), look.marks);
    if (hid) look.hidHealth = true;
    headers.delete('content-length');
    return new Response(html, { status: response.status, headers });
  }

  #find(token: string): Look | undefined {
    return [...this.#looks.values()].find((look) => look.token === token);
  }

  /** The look's way in: gives the page the cookie and sends it on to what is to be drawn, with ?stub=1. */
  #open(token: string, query: URLSearchParams): Response {
    const look = this.#find(token);
    if (!look) return refused('This look at the Workspace is over.');
    const origin = this.workspaceUrl();
    const page = pageAddress(query.get('path') ?? '/', origin) ?? new URL('/', origin);
    const space = query.get('space');
    if (space && isSpace(space)) page.searchParams.set('space', space);
    page.searchParams.set('stub', '1');
    look.url = page.href;
    look.path = page.pathname;
    look.space = page.searchParams.get('space');
    return new Response(null, {
      status: 303,
      headers: { location: page.pathname + page.search + page.hash, 'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`, 'cache-control': 'no-store' },
    });
  }

  #healthPlaceholder(): Response {
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Health</title><style>${workspaceThemeCss(this.settings())}
html, body { height: 100%; margin: 0; background: var(--kansei-bg); color: var(--kansei-muted); font: 14px/1.5 system-ui; }
body { display: grid; place-content: center; justify-items: center; gap: 8px; text-align: center; min-height: 120px; padding: 16px; box-sizing: border-box; }
b { color: var(--kansei-ink); font-weight: 600; }</style>
<body>${LOCK}
<b>Health is private</b><span>It is not shown to this agent.</span></body>`,
      { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }
}
