import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync, writeSync } from 'node:fs';
import { AuthError } from './auth.ts';
import type { Core } from './core.ts';
import { machineName } from './licence.ts';
import { lookAccess } from './looks.ts';
import { PairingError, shownName } from './pairing.ts';
import type { LookAccess } from './types.ts';
import { BUILD, VERSION } from '../version.ts';

/**
 * The hosting Mac's administration channel: what only the owner, at the Mac Kansei runs on, may do.
 *
 * The Mac app does not reach this over HTTP. Its broker (`apple/Broker`, a signed helper that launchd starts) starts
 * this server with one end of a private socket pair as file descriptor `KANSEI_ADMIN_FD`, and only talks to the app
 * after checking the app's code signature. Nothing on 8800 or 8801 leads here, whatever its Host, address or headers,
 * and no agent, chat answer or Workspace page can send these requests. The descriptor is not passed on to anything this
 * server starts (agents' runtimes, the Workspace backend): `Bun.spawn` and `child_process` hand children only their
 * standard streams.
 *
 * An action that changes who may use Kansei (pairing or removing a device), or what an agent may see of the Workspace,
 * takes two steps:
 * `prepare` names the exact action and returns its digest and the words the owner is asked to confirm; the broker asks
 * for Touch ID (or the Mac's password) with those words, and only then sends `commit` with the same digest. An
 * authorization is used once, lasts two minutes, and belongs to this run of the server: after a restart (`boot`) or a
 * change to what it acts on, it is refused. A cancelled or failed confirmation sends `abandon`, which changes nothing.
 */

export type AdminAction =
  | { type: 'device.revoke'; deviceId: string }
  /** `code` is the number the Mac showed the owner, so what is approved is what was compared. */
  | { type: 'pair.approve'; claim: string; code: string }
  | { type: 'agent.look'; agentId: string; access: LookAccess };

export interface Authorization {
  id: string;
  /** SHA-256 over the action, what it acts on as it is now, this server's run and the authorization's ID. */
  digest: string;
  /** What the owner confirms, as the end of "Kansei is trying to …". */
  summary: string;
  boot: string;
  expiresAt: string;
}

export class AdminError extends Error {}

/** How long the owner has to confirm. */
export const AUTHORIZATION_LIFETIME = 2 * 60_000;
/** At most this many authorizations wait at once; the oldest goes first. */
const MAX_AUTHORIZATIONS = 8;
/** The longest request line the channel reads. */
const MAX_LINE = 64 * 1024;

interface Pending { action: AdminAction; snapshot: string; digest: string; expiresAt: number }

/** One kind of action: what it acts on as it is now (to notice a change before commit), the words to confirm, and doing it. */
interface ActionKind<A extends AdminAction> {
  check(core: Core, action: A): { snapshot: unknown; summary: string };
  run(core: Core, action: A): unknown;
}

const quoted = (text: string) => `“${text}”`;

const ACTIONS: { [K in AdminAction['type']]: ActionKind<Extract<AdminAction, { type: K }>> } = {
  'device.revoke': {
    check(core, action) {
      const device = typeof action.deviceId === 'string' ? core.auth.device(action.deviceId) : null;
      if (!device || device.revokedAt) throw new AdminError('That device is not paired.');
      return { snapshot: { id: device.id, keyId: device.keyId, generation: device.generation }, summary: `remove ${quoted(device.label)} from your devices` };
    },
    run(core, action) {
      if (!core.auth.revoke(action.deviceId)) throw new AdminError('That device is not paired.');
      return { device: core.auth.device(action.deviceId) };
    },
  },
  'pair.approve': {
    check(core, action) {
      const claim = core.pairing.waiting(action.claim);
      if (!claim) throw new AdminError('That device is no longer waiting. Make a new code and try again.');
      if (claim.code !== action.code) throw new AdminError('The numbers do not match. Check the device and try again.');
      return {
        snapshot: { id: claim.id, keyId: claim.keyId, code: claim.code, label: claim.label, platform: claim.platform },
        summary: `pair ${quoted(claim.label)}, which shows ${claim.code.slice(0, 3)} ${claim.code.slice(3)}`,
      };
    },
    run(core, action) {
      const claim = core.pairing.waiting(action.claim);
      if (!claim) throw new AdminError('That device is no longer waiting. Make a new code and try again.');
      return { device: core.pairing.approve(claim) };
    },
  },
  'agent.look': {
    check(core, action) {
      const agent = core.store.agent(action.agentId);
      if (!agent) throw new AdminError('That agent is not in this Kansei.');
      const name = quoted(shownName(agent.name));
      const summary = { off: `stop ${name} from seeing your Workspace`, workspace: `let ${name} see your Workspace, without Health`, health: `let ${name} see your Workspace, including Health` }[action.access];
      return { snapshot: { id: agent.id, name: agent.name, kind: agent.kind, access: lookAccess(agent.config) }, summary };
    },
    run(core, action) {
      if (!core.setLook(action.agentId, action.access)) throw new AdminError('That agent is not in this Kansei.');
      return { access: action.access };
    },
  },
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function sameDigest(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Reads `action` as one of the actions above, with nothing else in it. */
function actionFrom(raw: unknown): AdminAction {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (input.type === 'device.revoke' && typeof input.deviceId === 'string') return { type: 'device.revoke', deviceId: input.deviceId };
  if (input.type === 'pair.approve' && typeof input.claim === 'string' && typeof input.code === 'string') return { type: 'pair.approve', claim: input.claim, code: input.code };
  if (input.type === 'agent.look' && typeof input.agentId === 'string' && (input.access === 'off' || input.access === 'workspace' || input.access === 'health')) {
    return { type: 'agent.look', agentId: input.agentId, access: input.access };
  }
  throw new AdminError('Unknown action.');
}

export class Admin {
  /** This run of the server. Authorizations from another run are refused. */
  readonly boot = randomBytes(16).toString('base64url');
  #pending = new Map<string, Pending>();

  constructor(private readonly core: Core) {}

  #now(): number { return this.core.auth.now(); }

  /** Answers one request from the broker. Throws `AdminError` with words the Mac app can show. */
  async handle(request: unknown): Promise<unknown> {
    const input = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>;
    const { core } = this;
    switch (input.op) {
      case 'hello':
        return { instanceId: core.auth.instanceId, boot: this.boot, version: VERSION, build: BUILD };
      // Settings → General in the Mac app: where this server's Workspace is. It takes no path and changes nothing; the app
      // shows the folder in Finder itself. `origin` is the address this server itself listens on, so the app can tell
      // whether the environment on screen is this Kansei. Null when it is not this Mac's own address.
      case 'workspace.location': {
        const folder = core.workspace.root;
        if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new AdminError('The Workspace folder was not found.');
        return { instanceId: core.auth.instanceId, origin: core.config.host === '127.0.0.1' ? `http://127.0.0.1:${core.config.port}` : null, folder, mac: machineName() };
      }
      case 'devices':
        return { devices: core.auth.devices() };
      // Pairing a device (pairing.ts). These start, follow or end it; only `pair.approve`, which the owner confirms, enrolls.
      case 'pair.start':
        return core.pairing.start();
      case 'pair.status':
        return core.pairing.status();
      case 'pair.cancel':
        return { cancelled: core.pairing.cancel(input.invitation) };
      case 'prepare':
        return this.prepare(actionFrom(input.action));
      case 'commit':
        return this.commit(input.authorization, input.digest, input.boot);
      case 'abandon':
        return { abandoned: typeof input.authorization === 'string' && this.#pending.delete(input.authorization) };
      default:
        throw new AdminError('Unknown request.');
    }
  }

  /** Names an action for the owner to confirm. Nothing changes until `commit`. */
  prepare(action: AdminAction): Authorization {
    this.#prune();
    const kind = ACTIONS[action.type] as ActionKind<AdminAction>;
    const { snapshot, summary } = kind.check(this.core, action);
    const id = randomBytes(18).toString('base64url');
    const expiresAt = this.#now() + AUTHORIZATION_LIFETIME;
    const state = JSON.stringify(snapshot);
    const digest = sha256(JSON.stringify({ v: 1, instance: this.core.auth.instanceId, boot: this.boot, id, action, state }));
    while (this.#pending.size >= MAX_AUTHORIZATIONS) this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(id, { action, snapshot: state, digest, expiresAt });
    return { id, digest, summary, boot: this.boot, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Does a confirmed action, once. Refused after a restart, after expiry, with another digest, or when what it acts on changed. */
  commit(id: unknown, digest: unknown, boot: unknown): unknown {
    if (boot !== this.boot) throw new AdminError('Kansei restarted since you were asked. Try again.');
    const pending = typeof id === 'string' ? this.#pending.get(id) : undefined;
    if (!pending) throw new AdminError('That confirmation was already used or has expired. Try again.');
    // Used up whatever happens next: a second commit of the same confirmation never runs.
    this.#pending.delete(id as string);
    if (!sameDigest(digest, pending.digest)) throw new AdminError('That confirmation was for something else.');
    if (pending.expiresAt <= this.#now()) throw new AdminError('That confirmation has expired. Try again.');
    const kind = ACTIONS[pending.action.type] as ActionKind<AdminAction>;
    const { snapshot } = kind.check(this.core, pending.action);
    if (JSON.stringify(snapshot) !== pending.snapshot) throw new AdminError('That changed while you were confirming. Try again.');
    return kind.run(this.core, pending.action);
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, pending] of this.#pending) if (pending.expiresAt <= now) this.#pending.delete(id);
  }
}

/**
 * Serves the admin channel on an inherited socket: one JSON request per line, `{ id, op, … }` (`id` numbers the
 * request; an authorization is named by `authorization`), each answered with `{ id, ok: true, result }` or
 * `{ id, ok: false, error }`. `onClose` runs when the broker's end closes, which means the
 * broker is gone: the server it supervises should stop then.
 */
export function serveAdminChannel(admin: Admin, fd: number, onClose: () => void): void {
  const send = (message: unknown) => {
    const data = Buffer.from(`${JSON.stringify(message)}\n`);
    let offset = 0;
    while (offset < data.length) {
      try {
        offset += writeSync(fd, data, offset);
      } catch (error) {
        if ((error as { code?: string }).code !== 'EAGAIN') return;
        Bun.sleepSync(2);
      }
    }
  };
  const respond = async (line: string) => {
    let id: unknown = null;
    try {
      const request = JSON.parse(line) as Record<string, unknown>;
      id = request.id ?? null;
      send({ id, ok: true, result: await admin.handle(request) });
    } catch (error) {
      send({ id, ok: false, error: error instanceof AdminError || error instanceof AuthError || error instanceof PairingError ? error.message : 'Kansei could not do that.' });
    }
  };
  void (async () => {
    const decoder = new TextDecoder();
    const reader = Bun.file(fd).stream().getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.trim()) void respond(line);
      }
      if (buffer.length > MAX_LINE) break;
    }
  })().catch(() => {}).finally(onClose);
}
