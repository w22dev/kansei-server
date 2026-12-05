import { fstatSync } from 'node:fs';
import page from '../web/index.html';
import { Admin, serveAdminChannel } from './admin.ts';
import { handleAppRequest, handleLookOrigin, handleWorkspaceOrigin } from './app.ts';
import { appOrigin, loadConfig, workspaceOrigin } from './config.ts';
import { Core } from './core.ts';
import { adoptLoginPath } from './login-path.ts';
import { logToFile, serviceLogPath } from './service-log.ts';

const config = loadConfig();
const appUrl = appOrigin(config);
/** Started in the background by the Mac app: there is no terminal, so what is printed goes to a file too. */
const service = process.argv.includes('--service');
const open = process.argv.includes('--open') && !service;
if (service) {
  logToFile(serviceLogPath(config.home));
  // Started by hand, the terminal's PATH is the one to use. In the background, Kansei asks the owner's shell for it.
  await adoptLoginPath();
}
/**
 * The hosting Mac's administration channel (`admin.ts`): a socket the Mac app's broker passed down when it started this
 * server. Read after `adoptLoginPath`, which starts this program again in place and keeps the descriptor, and then taken
 * out of the environment, so nothing this server starts is told of it.
 */
const adminFd = process.env.KANSEI_ADMIN_FD ? Number(process.env.KANSEI_ADMIN_FD) : null;
delete process.env.KANSEI_ADMIN_FD;

/** True when a Kansei server already answers at this address (for example the background service). */
async function kanseiAnswers(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(1500) });
    const body = await response.json() as { agents?: unknown };
    return Array.isArray(body.agents);
  } catch {
    return false;
  }
}

// Only one Kansei may use a data folder. If one is already running here, use it instead of starting another.
/**
 * Whether another Kansei keeps answering here. Under the broker, a restart can start this server while the one before is
 * still on its way out (its broker was killed and its channel closed), so it is given a few seconds to go.
 */
async function anotherKanseiStays(): Promise<boolean> {
  for (let tries = adminFd === null ? 1 : 10; tries > 0; tries--) {
    if (!(await kanseiAnswers(appUrl))) return false;
    if (tries > 1) await Bun.sleep(500);
  }
  return true;
}

if (await anotherKanseiStays()) {
  console.log(`Kansei is already running at ${appUrl}`);
  if (!service) console.log('To restart a copy started by launchd: launchctl kickstart -k gui/$(id -u)/com.kansei.app');
  if (open) Bun.spawn(['open', appUrl]);
  process.exit(0);
}

const development = process.env.NODE_ENV !== 'production';
/** Set once storage is open. The ports are claimed first, so a failed start never touches the data. */
let core: Core | null = null;
const starting = () => new Response('Kansei is starting. Try again in a moment.', { status: 503 });

/** Starts a server, or exits with a plain explanation when its port is taken. */
function listen(name: string, port: number, start: () => ReturnType<typeof Bun.serve>): ReturnType<typeof Bun.serve> {
  try {
    return start();
  } catch (error) {
    if ((error as { code?: string }).code !== 'EADDRINUSE') throw error;
    console.error(`Port ${port} (${name}) is used by another program.`);
    console.error('Stop that program, or start Kansei on other ports, for example: KANSEI_PORT=8810 bun run start');
    process.exit(1);
  }
}

// The Kansei UI, its API and the agents' MCP endpoint.
const appServer = listen('Kansei', config.port, () => Bun.serve({
  hostname: config.host,
  port: config.port,
  idleTimeout: 0, // event streams and long agent tool calls stay open
  development: development ? { hmr: true, console: false } : false,
  routes: { '/': page },
  async fetch(request) {
    if (!core) return starting();
    return (await handleAppRequest(request, core)) ?? new Response('Not found', { status: 404 });
  },
}));

// The Workspace, on its own origin so agent-written pages cannot call the Kansei API.
listen('Workspace', config.workspacePort, () => {
  try {
    return Bun.serve({
      hostname: config.host,
      port: config.workspacePort,
      idleTimeout: 0,
      fetch: (request) => core ? handleWorkspaceOrigin(request, core) : starting(),
    });
  } catch (error) {
    void appServer.stop(true);
    throw error;
  }
});

core = new Core(config);
core.service = service;
core.looks.listen((request) => handleLookOrigin(request, core!));
await core.start();

console.log(`Kansei is running at ${appUrl}`);
console.log(`Workspace: ${workspaceOrigin(config)}  (files in ${core.workspace.root})`);
if (config.publicUrl) console.log(`Also reachable at ${config.publicUrl} (Workspace: ${config.workspacePublicUrl})`);
if (config.mcpPublicUrl) console.log(`External apps connect at ${config.mcpPublicUrl}/mcp/<token> (MCP only)`);
if (open) Bun.spawn(['open', appUrl]);

const shutdown = () => { core?.stop(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Started by the broker: it is the only one holding the other end. When that end closes the broker is gone, and the
// server it supervised goes with it (launchd starts the broker, and so this server, again).
if (adminFd !== null) {
  // Only a socket the broker passed down. Anything else on that number (the broker is not there, or the descriptor was
  // lost) is left alone: reading it could take the server down.
  let socket = false;
  try { socket = Number.isInteger(adminFd) && adminFd > 2 && fstatSync(adminFd).isSocket(); } catch { /* not open */ }
  if (socket) serveAdminChannel(new Admin(core), adminFd, shutdown);
  else console.error('The administration channel is not available: pairing devices needs Kansei started by the Mac app.');
}
