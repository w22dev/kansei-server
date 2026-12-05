import { existsSync } from 'node:fs';
import { checkPublicAddresses, origin, type Config } from './config.ts';
import type { Store } from './db.ts';

export class NetworkError extends Error {}

/** What Tailscale on this machine says, for setting Kansei up on the owner's other devices. */
export interface TailscaleInfo {
  /** This machine's name on the tailnet, such as `my-mac.my-tailnet.ts.net`. */
  name: string;
  /** The two addresses Kansei would have there. */
  publicUrl: string;
  workspacePublicUrl: string;
  /** The commands that make Tailscale pass those addresses on to Kansei. */
  commands: string[];
  /** True when Tailscale already passes both on. */
  forwarded: boolean;
}

export interface NetworkInfo {
  /** Where Kansei is reachable from other devices, or null when it is only on this machine. */
  publicUrl: string | null;
  workspacePublicUrl: string | null;
  /** True when the addresses come from KANSEI_PUBLIC_URL, so Settings cannot change them. */
  fixed: boolean;
  tailscale: TailscaleInfo | null;
}

const NAMES = { app: 'the Kansei address', workspace: 'the Workspace address' };

/**
 * The addresses Kansei answers to from the owner's other devices. They come from the environment
 * (KANSEI_PUBLIC_URL), or else from Settings, which keeps them in the database: a Kansei started by the Mac app has
 * no environment to set them in.
 */
export class Network {
  /** True when the environment set the addresses. */
  readonly fixed: boolean;

  constructor(private readonly config: Config, private readonly store: Store) {
    this.fixed = Boolean(config.publicUrl);
    if (this.fixed) return;
    try {
      const saved = this.#read(store.setting('publicUrl'), store.setting('workspacePublicUrl'));
      config.publicUrl = saved.publicUrl;
      config.workspacePublicUrl = saved.workspacePublicUrl;
    } catch {
      // Saved addresses that no longer fit (the MCP address now uses one of them, say) are left unused.
    }
  }

  #read(app: string | null | undefined, workspace: string | null | undefined): { publicUrl: string | null; workspacePublicUrl: string | null } {
    try {
      const publicUrl = origin('The Kansei address', app);
      const workspacePublicUrl = origin('The Workspace address', workspace);
      checkPublicAddresses({ publicUrl, workspacePublicUrl, mcpPublicUrl: this.config.mcpPublicUrl }, NAMES);
      return { publicUrl, workspacePublicUrl };
    } catch (error) {
      throw new NetworkError(error instanceof Error ? error.message : 'Those addresses cannot be used.');
    }
  }

  async info(): Promise<NetworkInfo> {
    const { publicUrl, workspacePublicUrl } = this.config;
    return { publicUrl, workspacePublicUrl, fixed: this.fixed, tailscale: await tailscale(this.config) };
  }

  /** Changes the addresses, or (with nulls) goes back to this machine only. Takes effect at once. */
  set(input: Record<string, unknown>): void {
    if (this.fixed) throw new NetworkError('These addresses are set with KANSEI_PUBLIC_URL where Kansei is started. Change them there.');
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    const next = this.#read(text(input.publicUrl), text(input.workspacePublicUrl));
    this.store.setSetting('publicUrl', next.publicUrl ?? '');
    this.store.setSetting('workspacePublicUrl', next.workspacePublicUrl ?? '');
    this.config.publicUrl = next.publicUrl;
    this.config.workspacePublicUrl = next.workspacePublicUrl;
  }
}

/** Tailscale's command-line program, which the Mac app keeps inside itself and not on the PATH. */
function tailscaleProgram(): string | null {
  const bundled = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return Bun.which('tailscale') ?? (existsSync(bundled) ? bundled : null);
}

async function run(cmd: string[]): Promise<unknown> {
  try {
    // Tailscale's program on a Mac is the app itself, which acts as the command-line tool only when it sees a terminal.
    const proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 3000, env: { ...process.env, TERM: process.env.TERM ?? 'dumb' } });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

/** Reads this machine's tailnet name and what Tailscale passes on. Changes nothing. */
async function tailscale(config: Config): Promise<TailscaleInfo | null> {
  const program = tailscaleProgram();
  if (!program) return null;
  const status = await run([program, 'status', '--json']) as { BackendState?: string; Self?: { DNSName?: string } } | null;
  const name = status?.Self?.DNSName?.replace(/\.$/, '');
  if (status?.BackendState !== 'Running' || !name) return null;
  const serve = await run([program, 'serve', 'status', '--json']) as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> } | null;
  const forwards = (port: number) => {
    const target = serve?.Web?.[`${name}:${port}`]?.Handlers?.['/']?.Proxy;
    return target === `http://127.0.0.1:${port}` || target === `http://localhost:${port}`;
  };
  return {
    name,
    publicUrl: `https://${name}:${config.port}`,
    workspacePublicUrl: `https://${name}:${config.workspacePort}`,
    commands: [config.port, config.workspacePort].map((port) => `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`),
    forwarded: forwards(config.port) && forwards(config.workspacePort),
  };
}
