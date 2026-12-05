import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where Kansei checks for published releases by default. */
export const DEFAULT_UPDATE_URL = 'https://updates.usekansei.com/appcast.xml';
/**
 * The dev builds' feed: the public feed plus the dev items, served only to Kansei's own licence keys
 * (`updates-worker/`, `Licence.devFeedToken`).
 */
export const DEFAULT_DEV_UPDATE_URL = 'https://dev-updates.usekansei.com/appcast.xml';

const isLoopback = (hostname: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

export interface Config {
  /** App data folder: database, workspaces. */
  home: string;
  host: string;
  /** Port for the Kansei UI and API. */
  port: number;
  /** Port the Workspace is served on. A separate origin keeps agent-written pages away from the Kansei API. */
  workspacePort: number;
  /**
   * Where Kansei is also reachable from other devices, such as a Tailscale HTTPS address
   * (`https://my-mac.tailnet.ts.net:8800`). Requests to this address are accepted alongside local ones.
   */
  publicUrl: string | null;
  /** The matching public address of the Workspace. It must be a different origin from `publicUrl`. */
  workspacePublicUrl: string | null;
  /**
   * An internet-facing address that serves only the MCP endpoint (`/mcp/<token>`), for external apps that
   * run in the cloud and so cannot reach a private address, for example a Tailscale Funnel port.
   * Everything else on this address is refused.
   */
  mcpPublicUrl: string | null;
  /** Sparkle appcast XML URL to check for updates, or null when update checks are disabled. */
  updateUrl: string | null;
  /** The dev channel's feed, which needs a dev key's token. Null or left out: no dev builds. */
  devUpdateUrl?: string | null;
}

/** Reads an address setting as a bare origin (`https://host[:port]`), or throws a readable error. */
export function origin(name: string, value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error(`${name} must be a full address such as https://my-mac.tailnet.ts.net:8800`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${name} must start with https:// or http://`);
  return url.origin;
}

/** Reads `KANSEI_UPDATE_URL`, allowing off/empty to disable checks and requiring https:// (or loopback http://). */
export function updateUrlOption(value: string | undefined, fallback = DEFAULT_UPDATE_URL, name = 'KANSEI_UPDATE_URL'): string | null {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!trimmed || /^(0|false|off|none)$/i.test(trimmed)) return null;
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new Error(`${name} must be a full address such as ${fallback}`); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error(`${name} must start with https:// (http:// is only allowed for localhost).`);
  }
  return url.href;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.KANSEI_PORT ?? 8800);
  const publicUrl = origin('KANSEI_PUBLIC_URL', env.KANSEI_PUBLIC_URL);
  const workspacePublicUrl = origin('KANSEI_WORKSPACE_PUBLIC_URL', env.KANSEI_WORKSPACE_PUBLIC_URL);
  const mcpPublicUrl = origin('KANSEI_MCP_PUBLIC_URL', env.KANSEI_MCP_PUBLIC_URL);
  checkPublicAddresses({ publicUrl, workspacePublicUrl, mcpPublicUrl }, { app: 'KANSEI_PUBLIC_URL', workspace: 'KANSEI_WORKSPACE_PUBLIC_URL' });
  return {
    home: env.KANSEI_HOME ?? join(homedir(), '.kansei', 'app'),
    host: env.KANSEI_HOST ?? '127.0.0.1',
    port,
    workspacePort: Number(env.KANSEI_WORKSPACE_PORT ?? port + 1),
    publicUrl,
    workspacePublicUrl,
    mcpPublicUrl,
    updateUrl: updateUrlOption(env.KANSEI_UPDATE_URL),
    devUpdateUrl: updateUrlOption(env.KANSEI_DEV_UPDATE_URL, DEFAULT_DEV_UPDATE_URL, 'KANSEI_DEV_UPDATE_URL'),
  };
}

/**
 * Throws a readable error unless the addresses for other devices fit together: both or neither, and each its own
 * origin. `names` is what to call the two in the error (the environment variables, or the fields in Settings).
 */
export function checkPublicAddresses(
  addresses: Pick<Config, 'publicUrl' | 'workspacePublicUrl' | 'mcpPublicUrl'>,
  names: { app: string; workspace: string },
): void {
  const { publicUrl, workspacePublicUrl, mcpPublicUrl } = addresses;
  if (mcpPublicUrl && (mcpPublicUrl === publicUrl || mcpPublicUrl === workspacePublicUrl)) {
    throw new Error('KANSEI_MCP_PUBLIC_URL must be its own address (another port), because it only serves the MCP endpoint.');
  }
  if (Boolean(publicUrl) !== Boolean(workspacePublicUrl)) {
    throw new Error(`Set both ${names.app} and ${names.workspace}, or neither.`);
  }
  if (publicUrl && publicUrl === workspacePublicUrl) {
    throw new Error(`${names.workspace} must differ from ${names.app} (use another port), so Workspace pages cannot call the Kansei API.`);
  }
}

export const appOrigin = (c: Config) => `http://${c.host}:${c.port}`;
export const workspaceOrigin = (c: Config) => `http://${c.host}:${c.workspacePort}`;

/** The origins one of Kansei's two servers has on this machine itself. */
export function localOriginsFor(c: Config, which: 'app' | 'workspace'): string[] {
  const port = which === 'app' ? c.port : c.workspacePort;
  return [...new Set([c.host, '127.0.0.1', 'localhost'])].map((host) => `http://${host}:${port}`);
}

/** The origins a request to one of Kansei's two servers may arrive under: local ones, plus the public one if set. */
export function originsFor(c: Config, which: 'app' | 'workspace'): string[] {
  const local = localOriginsFor(c, which);
  const extra = which === 'app' ? c.publicUrl : c.workspacePublicUrl;
  return extra ? [...local, extra] : local;
}
