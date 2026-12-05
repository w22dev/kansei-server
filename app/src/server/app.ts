import { handleApi } from './api.ts';
import { originsFor, type Config } from './config.ts';
import { Core } from './core.ts';
import { handleMcp } from './mcp.ts';
import { handleWorkspaceRequest } from './workspace-server.ts';

const hostsFor = (config: Config, which: 'app' | 'workspace') => new Set(originsFor(config, which).map((origin) => new URL(origin).host));

/**
 * Handles one request to the Kansei origin (API and MCP).
 * Kansei has no login: it listens locally, and optionally behind a private address such as Tailscale's.
 * These checks stop other websites in the owner's browser from reaching it: the Host must be one of ours
 * (DNS rebinding) and so must any Origin (cross-site requests).
 */
export async function handleAppRequest(request: Request, core: Core): Promise<Response | null> {
  const url = new URL(request.url);
  // The internet-facing MCP address answers MCP and nothing else: no API. (Its proxy, such as Tailscale Funnel,
  // should forward only /mcp, because the UI page is served before this check runs.)
  const { mcpPublicUrl } = core.config;
  if (mcpPublicUrl && request.headers.get('host') === new URL(mcpPublicUrl).host) {
    const token = url.pathname.match(/^\/mcp\/([0-9a-f]{16,})$/);
    if (!token || request.headers.get('origin')) return new Response('Not found', { status: 404 });
    return handleMcp(request, core, token[1]!);
  }
  if (!hostsFor(core.config, 'app').has(request.headers.get('host') ?? '')) return new Response('Unknown host', { status: 403 });
  const origin = request.headers.get('origin');
  if (origin && !originsFor(core.config, 'app').includes(origin)) return new Response('Cross-site requests are not allowed', { status: 403 });

  if (url.pathname.startsWith('/api/')) return handleApi(request, core, url.pathname.slice(4));
  const mcp = url.pathname.match(/^\/mcp\/([0-9a-f]{16,})$/);
  if (mcp) return handleMcp(request, core, mcp[1]!);
  return null;
}

/** Methods a browser page may send from anywhere without changing anything (by the HTTP rules a widget follows). */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a request that may change something carries an Origin other than the Workspace's own for its Host. Any
 * Origin a browser sends (`null`, empty, another site, Kansei itself on the app port, another of the Workspace's own
 * addresses) counts unless it is exactly the configured Workspace origin the request arrived under. A request with no
 * Origin at all (the native app, an agent's curl or script) is let through.
 */
export function crossOriginWrite(request: Request, config: Config): boolean {
  if (SAFE_METHODS.has(request.method) || !request.headers.has('origin')) return false;
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  return !originsFor(config, 'workspace').some((own) => own === origin && new URL(own).host === host);
}

export function handleWorkspaceOrigin(request: Request, core: Core): Promise<Response> | Response {
  if (!hostsFor(core.config, 'workspace').has(request.headers.get('host') ?? '')) return new Response('Unknown host', { status: 403 });
  // Before the handler reads the body or reaches the page's backend: other sites in the owner's browser can send
  // simple POSTs (forms, beacons) here, and the Workspace's CORS rules, which widgets set, do not stop those.
  if (crossOriginWrite(request, core.config)) return new Response('Cross-site requests are not allowed', { status: 403 });
  return handleWorkspaceRequest(request, core.workspace, core.backend, core.bus, () => core.settings.value, originsFor(core.config, 'app'));
}

/** A page opened only to be drawn for an agent, at the looks' own address (looks.ts). It changes nothing, and Health stays out of it. */
export function handleLookOrigin(request: Request, core: Core): Promise<Response> {
  return core.looks.serve(request, (passed) => handleWorkspaceRequest(passed, core.workspace, core.backend, core.bus, () => core.settings.value));
}
