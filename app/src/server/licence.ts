import { hostname } from 'node:os';
import type { Store } from './db.ts';
import type { Bus } from './events.ts';
import { releaseDevKeyHashes } from './dev-keys.ts' with { type: 'macro' };
import { FREE_LIMITS, type LicenceStatus } from './types.ts';

/**
 * Kansei Pro. The free version needs no licence, no account and no internet; it has up to two agents (and the
 * native app one environment). A Kansei Pro licence key, bought through Polar, lifts both limits.
 *
 * A key is activated once, online, for this Mac (Polar counts the Macs a key is active on). After that Kansei
 * checks it again at most once a day, in the background, and keeps Pro on for 30 days after the last check that
 * worked, so it goes on working offline. Only a definite answer from Polar (the key or this Mac's activation is
 * unknown, revoked or disabled) turns Pro off; not being able to reach Polar never does.
 *
 * Polar's customer-portal license-key endpoints need no token, so nothing secret is kept in the app. The key itself
 * is kept in the settings table, outside the Workspace. Kansei is fair source: this is the whole of the licence check.
 */

/** Kansei's live Polar account. A development copy can use Polar's sandbox instead: see app/README.md, Kansei Pro. */
const POLAR_API = 'https://api.polar.sh';
const POLAR_ORG = 'b438170c-7050-43eb-bd27-d33f2a3e860a';
const POLAR_CHECKOUT = 'https://buy.polar.sh/polar_cl_ciFfYR2cgFIQD9tfKdUNVTesHtKEEWsqH6bkv0PNsm9';

export interface PolarConfig { api: string; organizationId: string; checkoutUrl: string }

/** Where to reach Polar: the defaults above, or `KANSEI_POLAR_API`, `KANSEI_POLAR_ORG` and `KANSEI_POLAR_CHECKOUT`. */
export function polarConfig(env: Record<string, string | undefined> = process.env): PolarConfig {
  return {
    api: (env.KANSEI_POLAR_API?.trim() || POLAR_API).replace(/\/+$/, ''),
    organizationId: env.KANSEI_POLAR_ORG?.trim() || POLAR_ORG,
    checkoutUrl: env.KANSEI_POLAR_CHECKOUT?.trim() || POLAR_CHECKOUT,
  };
}

/**
 * The keys that may follow the dev release channel, as SHA-256 hashes of the whole key (only Kansei's own keys; the
 * keys themselves are never in the code). They come from the private release configuration (`dev-keys.ts`), so a
 * build from the public source has none; `KANSEI_DEV_KEYS` adds more, as hashes separated by commas. Everyone else
 * sees Stable and Beta.
 */
const DEV_KEY_HASHES: string[] = releaseDevKeyHashes();

export const keyHash = (key: string): string => new Bun.CryptoHasher('sha256').update(key.trim()).digest('hex');

/**
 * What a dev key shows the dev feed (`updates-worker/`) instead of the key itself: the key never leaves this Mac,
 * and the token opens nothing but the dev builds. The Worker keeps the tokens it accepts as a secret.
 */
export const devFeedToken = (key: string): string => new Bun.CryptoHasher('sha256').update(`kansei-dev-feed:${key.trim()}`).digest('hex');

function devKeyHashes(env: Record<string, string | undefined> = process.env): Set<string> {
  const extra = (env.KANSEI_DEV_KEYS ?? '').split(',').map((hash) => hash.trim().toLowerCase()).filter(Boolean);
  return new Set([...DEV_KEY_HASHES, ...extra]);
}

/** Pro stays on this long after the last check Polar answered. */
export const GRACE_MS = 30 * 86_400_000;
/** How often the key is checked again while Kansei can reach Polar. */
export const CHECK_EVERY_MS = 86_400_000;
/** After a check that could not reach Polar, the next try waits this long. */
const RETRY_MS = 3_600_000;
const TIMEOUT_MS = 15_000;

export const AGENT_LIMIT_MESSAGE = `The free version has up to ${FREE_LIMITS.agents} agents. Upgrade to Kansei Pro for more.`;

/** A request that cannot be done, with the HTTP status that says why. */
export class LicenceError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

/** What Polar answered: its HTTP status and JSON body. Throws only when Polar could not be reached. */
export interface PolarReply { status: number; body: Record<string, unknown> }
export type PolarTransport = (path: string, body: Record<string, unknown>) => Promise<PolarReply>;

/** What is kept in the settings table under `licence`. */
interface Saved {
  key: string;
  /** Polar's id for this Mac's activation, or null for a key that needs none. */
  activationId: string | null;
  email: string | null;
  /** The last time Polar said the key is good. */
  validatedAt: string;
  /** Polar said the key or this Mac's activation is no longer good. */
  revoked?: boolean;
}

const UNREACHABLE = 'Could not reach Polar to check the key. Connect to the internet and try again.';
const UNKNOWN_KEY = 'Polar does not know this key. Check that it was copied in full.';

/** The name Polar shows for this Mac's activation: its name in System Settings → General → About. */
let knownMachineName: string | null = null;

/** This computer's name as the owner set it ("laptop"), as Settings → Updates and the licence's activation show it. */
export function machineName(): string {
  knownMachineName ??= readMachineName();
  return knownMachineName;
}

function readMachineName(): string {
  if (process.platform === 'darwin') {
    try {
      const result = Bun.spawnSync(['scutil', '--get', 'ComputerName'], { stdout: 'pipe', stderr: 'ignore' });
      const name = result.stdout.toString().trim();
      if (result.success && name) return name.slice(0, 100);
    } catch { /* fall back to the host name */ }
  }
  return hostname().replace(/\.local$/, '').slice(0, 100) || 'Kansei';
}

const detailOf = (reply: PolarReply): string => (typeof reply.body.detail === 'string' ? reply.body.detail : '');

export class Licence {
  /** Tests stand in for Polar and the clock. */
  transport: PolarTransport = (path, body) => this.#post(path, body);
  now = () => Date.now();
  devKeys = devKeyHashes();
  #timer: ReturnType<typeof setInterval> | null = null;
  #lastTry = 0;
  #checking: Promise<void> | null = null;
  /** Goes up whenever the saved licence changes, so a check that took a while can tell it no longer applies. */
  #generation = 0;

  constructor(private readonly store: Store, private readonly bus: Bus, readonly polar: PolarConfig = polarConfig()) {}

  #saved(): Saved | null {
    try {
      const saved = JSON.parse(this.store.setting('licence') ?? 'null') as Saved | null;
      return saved?.key && saved.validatedAt ? saved : null;
    } catch { return null; }
  }

  #save(saved: Saved | null): LicenceStatus {
    this.#generation += 1;
    if (saved) this.store.setSetting('licence', JSON.stringify(saved));
    else this.store.db.run(`delete from settings where key = 'licence'`);
    const status = this.status();
    this.bus.emit('licence', status);
    return status;
  }

  get pro(): boolean {
    const saved = this.#saved();
    return Boolean(saved && !saved.revoked && this.now() - Date.parse(saved.validatedAt) <= GRACE_MS);
  }

  /** Whether this Kansei may follow the dev release channel: Pro, with one of Kansei's own keys. */
  get devBuilds(): boolean {
    const saved = this.#saved();
    return Boolean(saved && this.pro && this.devKeys.has(keyHash(saved.key)));
  }

  /** The token for the dev feed, while this Kansei may follow the dev channel. */
  devFeedToken(): string | null {
    const saved = this.#saved();
    return saved && this.devBuilds ? devFeedToken(saved.key) : null;
  }

  status(): LicenceStatus {
    const saved = this.#saved();
    const pro = this.pro;
    const graceUntil = saved && !saved.revoked ? new Date(Date.parse(saved.validatedAt) + GRACE_MS).toISOString() : null;
    const problem = !saved || pro ? null
      : saved.revoked ? 'Polar says this key is no longer active on this Mac. Activate it again, or use another key.'
      : 'Kansei Pro could not check the key for 30 days. Connect to the internet and it turns back on.';
    return {
      plan: pro ? 'pro' : 'free',
      limits: pro ? { agents: null, environments: null } : { ...FREE_LIMITS },
      email: saved?.email ?? null,
      keyEnding: saved ? saved.key.slice(-6) : null,
      checkedAt: saved?.validatedAt ?? null,
      graceUntil: pro ? graceUntil : null,
      problem,
      upgradeUrl: this.polar.checkoutUrl,
      devBuilds: this.devBuilds,
    };
  }

  /** Throws the free version's limit unless one more agent fits. */
  ensureRoomForAgent(agents: number): void {
    if (!this.pro && agents >= FREE_LIMITS.agents) throw new LicenceError(403, AGENT_LIMIT_MESSAGE, 'licence-limit');
  }

  // ─── Polar ────────────────────────────────────────────────────────────────────────────────────────────────────────

  async #post(path: string, body: Record<string, unknown>): Promise<PolarReply> {
    const response = await fetch(`${this.polar.api}/v1/customer-portal/license-keys/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let parsed: unknown = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON: only the status counts */ }
    return { status: response.status, body: parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {} };
  }

  async #call(path: string, body: Record<string, unknown>): Promise<PolarReply> {
    try { return await this.transport(path, { ...body, organization_id: this.polar.organizationId }); }
    catch { throw new LicenceError(502, UNREACHABLE); }
  }

  /** Activates a key for this Mac and turns Pro on: `{ key }`. */
  async activate(input: Record<string, unknown>): Promise<LicenceStatus> {
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key) throw new LicenceError(400, 'Paste your Kansei Pro licence key.');
    if (key.length > 200 || /\s/.test(key)) throw new LicenceError(400, 'That does not look like a licence key. Copy it again from your Polar receipt.');
    const previous = this.#saved();

    let activationId: string | null = null;
    if (previous?.key === key && previous.activationId && !previous.revoked) activationId = previous.activationId;
    else {
      const reply = await this.#call('activate', { key, label: machineName() });
      if (reply.status >= 200 && reply.status < 300 && typeof reply.body.id === 'string') activationId = reply.body.id;
      else if (reply.status === 404) throw new LicenceError(400, UNKNOWN_KEY);
      else if (reply.status >= 500 || reply.status === 429) throw new LicenceError(502, 'Polar could not activate the key just now. Try again in a minute.');
      else {
        // Polar refused the activation: say why, from what the key itself reports.
        const check = await this.#call('validate', { key });
        if (check.status === 404) throw new LicenceError(400, UNKNOWN_KEY);
        const { status, usage, limit_activations: limit } = check.body;
        if (check.status === 200 && status !== 'granted') throw new LicenceError(400, 'This key has been revoked or disabled. Contact us if you think that is a mistake.');
        if (typeof limit === 'number' && typeof usage === 'number' && usage >= limit) {
          throw new LicenceError(400, `This key is already active on ${limit} Mac${limit === 1 ? '' : 's'}. Free one up from your Polar account.`);
        }
        // A key without an activation limit needs no activation.
        if (!(check.status === 200 && status === 'granted' && limit == null)) {
          throw new LicenceError(400, detailOf(reply) ? `Polar did not activate the key: ${detailOf(reply)}` : 'Polar did not activate the key.');
        }
      }
    }

    const reply = await this.#call('validate', { key, ...(activationId ? { activation_id: activationId } : {}) });
    if (reply.status === 404) throw new LicenceError(400, UNKNOWN_KEY);
    if (reply.status !== 200) throw new LicenceError(502, 'Polar could not check the key just now. Try again in a minute.');
    if (reply.body.status !== 'granted') throw new LicenceError(400, 'This key has been revoked or disabled. Contact us if you think that is a mistake.');
    this.#lastTry = this.now();
    return this.#save({ key, activationId, email: emailOf(reply.body), validatedAt: new Date(this.now()).toISOString() });
  }

  /** Frees this Mac's activation so the key can be used on another Mac, and goes back to the free version. */
  async deactivate(): Promise<LicenceStatus> {
    const saved = this.#saved();
    if (!saved) return this.status();
    if (saved.activationId && !saved.revoked) {
      const reply = await this.#call('deactivate', { key: saved.key, activation_id: saved.activationId });
      // 404: Polar has already forgotten this activation, which is what was asked for. 422: Polar cannot read the
      // saved activation at all, so there is nothing of it to free there either.
      if (!(reply.status >= 200 && reply.status < 300) && reply.status !== 404 && reply.status !== 422) {
        throw new LicenceError(502, detailOf(reply) ? `Polar did not deactivate this Mac: ${detailOf(reply)}` : 'Polar did not deactivate this Mac. Try again in a minute.');
      }
    }
    return this.#save(null);
  }

  /**
   * Asks Polar about the saved key now. Polar's "not found", "revoked" or "disabled" turns Pro off; anything else
   * that goes wrong (no internet, Polar down) leaves everything as it was.
   */
  async check(): Promise<void> {
    if (this.#checking) return this.#checking;
    this.#checking = (async () => {
      const saved = this.#saved();
      if (!saved || saved.revoked) return;
      const generation = this.#generation;
      this.#lastTry = this.now();
      let reply: PolarReply;
      try { reply = await this.#call('validate', { key: saved.key, ...(saved.activationId ? { activation_id: saved.activationId } : {}) }); }
      catch { return; }
      // While Polar was answering, the key may have been deactivated, or replaced by another: then this answer is
      // about a licence that is gone, and saving it would bring that licence back.
      const current = this.#saved();
      if (generation !== this.#generation || !current || current.revoked || current.key !== saved.key || current.activationId !== saved.activationId) return;
      if (reply.status === 404 || (reply.status === 200 && reply.body.status !== 'granted')) {
        this.#save({ ...current, revoked: true });
      } else if (reply.status === 200) {
        this.#save({ ...current, email: emailOf(reply.body) ?? current.email, validatedAt: new Date(this.now()).toISOString() });
      }
    })().finally(() => { this.#checking = null; });
    return this.#checking;
  }

  /** Checks the key if a day has passed since the last good check (and an hour since the last try). */
  checkIfDue(): Promise<void> {
    const saved = this.#saved();
    if (!saved || saved.revoked) return Promise.resolve();
    const now = this.now();
    if (now - Date.parse(saved.validatedAt) < CHECK_EVERY_MS || now - this.#lastTry < RETRY_MS) return Promise.resolve();
    return this.check();
  }

  start(): void {
    void this.checkIfDue();
    this.#timer = setInterval(() => { void this.checkIfDue(); }, RETRY_MS);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

function emailOf(body: Record<string, unknown>): string | null {
  const customer = body.customer as { email?: unknown } | undefined;
  return typeof customer?.email === 'string' ? customer.email : null;
}
