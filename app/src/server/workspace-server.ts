import { existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { Backend } from './backend.ts';
import type { Bus } from './events.ts';
import { workspaceThemeCss } from './themes.ts';
import type { Settings } from './types.ts';
import { WorkspaceError, type Workspace } from './workspace.ts';
import { installScrollbars, SCROLLBAR_CSS } from '../scrollbars.ts';
import { KEPT_WORKSPACE_KEYS, shortcutOf } from '../shortcuts.ts';
import { HAPTIC_GAP_MS, HAPTIC_KINDS, installWorkspaceHaptics, installWorkspaceKeys } from '../workspace-keys.ts';
import { IDLE_MS, insidePath, installWorkspaceLive, isFramed, planChange, readActivity, readLoaded, reloadBlocker, workspacePath } from '../workspace-live.ts';

/**
 * Injected into every workspace page: takes in or reloads for changed files, when the owner is not using it (see
 * workspace-live.ts), and reports script errors back so agents can see them, naming the frame they came from. The
 * script tag carries the change count the page was served at.
 */
const LIVE_SCRIPT = `(() => {
  const served = document.currentScript && document.currentScript.dataset.served || '';
  const isFramed = ${isFramed.toString()};
  (${installWorkspaceLive.toString()})(served, ${IDLE_MS}, {
    blocker: ${reloadBlocker.toString()}, read: ${readActivity.toString()}, plan: ${planChange.toString()},
    loaded: ${readLoaded.toString()}, pathOf: ${workspacePath.toString()}, isFramed, inside: ${insidePath.toString()},
  });
  const page = isFramed(window) ? { page: location.pathname + location.search } : {};
  const report = (error) => { try { navigator.sendBeacon('/__kansei/error', JSON.stringify({ ...error, ...page })); } catch {} };
  addEventListener('error', (event) => report({ message: String(event.message), source: (event.filename || '') + ':' + (event.lineno || 0) }));
  addEventListener('unhandledrejection', (event) => report({ message: 'Unhandled promise rejection: ' + String(event.reason && event.reason.message || event.reason) }));
})();\n(${installScrollbars.toString()})();`;

/**
 * Keyboard shortcuts shared with Kansei (the framing window, from one of `appOrigins`), `window.kansei.shortcut`, and
 * `window.kansei.haptic`. Loaded first in <head>, so the page's own scripts can use it straight away.
 */
const keysScript = (appOrigins: string[]) =>
  `(${installWorkspaceKeys.toString()})(${JSON.stringify(appOrigins)}, ${JSON.stringify(KEPT_WORKSPACE_KEYS)}, ${shortcutOf.toString()});\n` +
  `(${installWorkspaceHaptics.toString()})(window, ${JSON.stringify(HAPTIC_KINDS)}, ${HAPTIC_GAP_MS});`;

/** What the page hears: changed files, a turn starting or ending, the files still being written, the reload setting, and the theme. */
const PAGE_EVENTS = new Set(['workspace.changed', 'workspace.turn', 'workspace.held', 'workspace.mode', 'workspace.theme']);

/** The live helper's tag (see LIVE_SCRIPT), stamped with the change count the page is served at. */
const liveTag = (workspace: Workspace) => `<script src="/__kansei/live.js" data-served="${workspace.served}"></script>`;

/** A missing page still has the live helper, so it shows the page once an agent adds it. */
const notFound = (workspace: Workspace, message: string) => new Response(
  `<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font:15px system-ui;padding:40px;color:#666">${message}${liveTag(workspace)}</body>`,
  { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
);

/** Handles one request to the workspace origin: static files, the injected helper, and the backend proxy. */
export async function handleWorkspaceRequest(
  request: Request, workspace: Workspace, backend: Backend, bus: Bus, settings: () => Pick<Settings, 'theme' | 'appearance' | 'customPalette' | 'background' | 'panes'>,
  /** Where Kansei itself is served: the only windows allowed to talk to the page about shortcuts. */
  appOrigins: string[] = [],
): Promise<Response> {
  const url = new URL(request.url);
  const path = decodeURIComponent(url.pathname);

  if (path === '/__kansei/live.js') {
    return new Response(LIVE_SCRIPT, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (path === '/__kansei/keys.js') {
    return new Response(keysScript(appOrigins), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (path === '/__kansei/theme.css') {
    return new Response(workspaceThemeCss(settings()), { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (path === '/__kansei/scrollbars.css') {
    return new Response(SCROLLBAR_CSS, { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (path === '/__kansei/changes') {
    const since = url.searchParams.get('since');
    return Response.json(workspace.lastChange(since === null ? undefined : Number(since)), { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/__kansei/events') return bus.sse(request.signal, (event) => PAGE_EVENTS.has(event.type));
  if (path === '/__kansei/error' && request.method === 'POST') {
    const body = await request.json().catch(() => null) as { message?: unknown; source?: unknown; page?: unknown } | null;
    if (body && typeof body.message === 'string') {
      workspace.addPageError({
        at: new Date().toISOString(), message: body.message.slice(0, 500),
        ...(typeof body.source === 'string' ? { source: body.source.slice(0, 200) } : {}),
        ...(typeof body.page === 'string' && body.page ? { page: body.page.slice(0, 200) } : {}),
      });
    }
    return new Response(null, { status: 204 });
  }
  if (path === '/api' || path.startsWith('/api/')) return backend.proxy(request);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });

  const segments = path.split('/').filter(Boolean);
  // Dotfiles, data and server source are not part of the page.
  const hidden = segments.some((s) => s.startsWith('.')) || segments[0] === 'data' || segments[0] === 'node_modules'
    || (segments.length === 1 && /^server\.(ts|js|mjs)$/.test(segments[0]!));
  if (hidden) return notFound(workspace, 'Not found.');

  let file: string | null = null;
  try {
    const candidate = segments.length ? workspace.resolve(segments.join('/')) : workspace.resolve('index.html');
    if (existsSync(candidate)) {
      if (statSync(candidate).isFile()) file = candidate;
      else if (existsSync(`${candidate}/index.html`)) file = `${candidate}/index.html`;
    }
    // Client-side routes fall back to the entry page.
    if (!file && !extname(path) && existsSync(workspace.resolve('index.html'))) file = workspace.resolve('index.html');
  } catch (error) {
    if (!(error instanceof WorkspaceError)) throw error;
  }
  if (!file) return notFound(workspace, segments.length ? 'Not found.' : 'This workspace has no index.html yet. Ask an agent to create one.');

  const headers = { 'cache-control': 'no-store' };
  if (file.endsWith('.html')) {
    let html = await Bun.file(file).text();
    // The theme's colours go first in <head>, so the page's own styles can build on them without a flash.
    const theme = '<link rel="stylesheet" id="kansei-theme" href="/__kansei/theme.css">'
      + '<link rel="stylesheet" href="/__kansei/scrollbars.css">'
      + '<script src="/__kansei/keys.js"></script>';
    const head = html.match(/<head[^>]*>/i);
    html = head ? html.replace(head[0], `${head[0]}${theme}`) : theme + html;
    const tag = liveTag(workspace);
    const index = html.toLowerCase().lastIndexOf('</body>');
    html = index === -1 ? html + tag : html.slice(0, index) + tag + html.slice(index);
    return new Response(html, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
  }
  const blob = Bun.file(file);
  return new Response(blob, { headers: { ...headers, 'content-type': blob.type || 'application/octet-stream' } });
}
