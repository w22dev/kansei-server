import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
import { migrate, type Store } from './db.ts';
import type { DeviceRecord } from './types.ts';

/**
 * Who may use this Kansei from another device, and the short-lived credentials they hold.
 *
 * - The instance ID names this Kansei. It is made once and kept, so a client can tell this server from another one at
 *   the same address.
 * - An enrollment is one paired device: its public key (P-256), the label and platform the owner saw, when it was
 *   enrolled and last used, its generation and, once revoked, when. Enrollments and revocations are kept across
 *   restarts.
 * - A session is an opaque bearer secret for one audience: the app (`app`, port 8800) or the Workspace (`workspace`,
 *   port 8801). A ticket is a session that can be used once. Only a hash of either is stored, and the hash covers the
 *   instance, audience and kind as well, so the same secret means nothing to another instance or audience.
 * - Challenges (server nonces) and invitations are one-use and short-lived. Both die with the server: a restart
 *   leaves nothing pending.
 *
 * Revoking a device, or ending its sessions, raises its generation. Every session carries the generation it was issued
 * at and stops working when the two differ.
 *
 * None of this is in the Workspace folder, agent settings, the saved secrets agents and the backend get, or the events
 * clients receive. Nothing here logs a secret.
 */

export type Audience = 'app' | 'workspace';
export type CredentialKind = 'session' | 'ticket';
const AUDIENCES: readonly Audience[] = ['app', 'workspace'];

/** An EC P-256 public key as a JWK, the only kind a device may enroll. */
export interface DevicePublicKey { kty: 'EC'; crv: 'P-256'; x: string; y: string }

export interface IssuedCredential {
  /** The bearer secret. Returned once, to the device it is for; never stored or logged. */
  token: string;
  expiresAt: string;
}

export interface VerifiedCredential { device: DeviceRecord; audience: Audience; kind: CredentialKind; expiresAt: string }

export interface Invitation {
  id: string;
  /** The secret the QR code carries. Returned once; only its hash is kept. */
  secret: string;
  origin: string;
  purpose: string;
  expiresAt: string;
}

export class AuthError extends Error {}

/** Proposed lifetimes (device-pairing plan): 60 s per challenge, 10 min per session, 30 s per Workspace ticket, 2 min per invitation. */
export const LIFETIME = { challenge: 60_000, session: 10 * 60_000, ticket: 30_000, invitation: 2 * 60_000 } as const;
/** At most this many challenges or invitations wait at once; older ones go first. */
export const MAX_PENDING = 64;
/** How often a device's "last used" time is written, at most. */
const LAST_USED_EVERY = 60_000;

const SCHEMA = `
  create table if not exists auth_devices (
    id text primary key, instance_id text not null, key_id text not null unique, public_key text not null,
    label text not null, platform text not null, enrolled_at text not null, last_used_at text,
    generation integer not null default 1, revoked_at text);
  create table if not exists auth_sessions (
    hash text primary key, device_id text not null, instance_id text not null, audience text not null, kind text not null,
    generation integer not null, created_at text not null, expires_at integer not null);
  create index if not exists auth_sessions_device on auth_sessions (device_id);
  create table if not exists auth_challenges (
    hash text primary key, instance_id text not null, purpose text not null, subject text, created_at integer not null, expires_at integer not null);
  create table if not exists auth_replays (id text primary key, expires_at integer not null);
  create table if not exists auth_invitations (
    hash text primary key, id text not null unique, instance_id text not null, origin text not null, purpose text not null,
    created_at integer not null, expires_at integer not null);
`;

interface DeviceRow { id: string; instance_id: string; key_id: string; public_key: string; label: string; platform: string; enrolled_at: string; last_used_at: string | null; generation: number; revoked_at: string | null }

const toDevice = (row: DeviceRow): DeviceRecord => ({
  id: row.id, label: row.label, platform: row.platform, keyId: row.key_id, enrolledAt: row.enrolled_at,
  lastUsedAt: row.last_used_at, generation: row.generation, revokedAt: row.revoked_at,
});

/** A P-256 coordinate in base64url: exactly 32 bytes, 43 characters, no padding. */
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;
const b64url = (bytes: Buffer) => bytes.toString('base64url');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** 256 random bits with a prefix that says what the secret is, so a leaked one is recognisable in a log or a scan. */
const secret = (prefix: string) => `${prefix}_${b64url(randomBytes(32))}`;

/**
 * Reads `key` as a P-256 public JWK, and refuses anything else: other curves or key types, a private key, coordinates
 * of the wrong length or in a non-canonical encoding, and any point that is not on the curve. The point is imported with
 * `node:crypto`, the parser signatures are checked with, so a key stored here is one that can verify a signature. This is
 * the only way a key enters: enrolling, and reading an enrolled key back (`activeDeviceByKey`). Only `kty`, `crv`, `x`
 * and `y` are kept.
 */
export function publicKeyFrom(key: unknown): DevicePublicKey {
  if (!key || typeof key !== 'object' || Array.isArray(key)) throw new AuthError('The device key must be a JWK.');
  const jwk = key as Record<string, unknown>;
  if ('d' in jwk) throw new AuthError('Send the public key only.');
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') throw new AuthError('The device key must be an EC P-256 key.');
  for (const name of ['x', 'y'] as const) {
    const value = jwk[name];
    // Re-encoding catches the spare bits of the last character, which decode to the same bytes.
    if (typeof value !== 'string' || !COORDINATE.test(value) || b64url(Buffer.from(value, 'base64url')) !== value) {
      throw new AuthError(`The key's ${name} is not a P-256 coordinate.`);
    }
  }
  let parsed: KeyObject;
  try {
    parsed = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x as string, y: jwk.y as string }, format: 'jwk' });
  } catch {
    throw new AuthError('The device key is not a point on P-256.');
  }
  if (parsed.type !== 'public' || parsed.asymmetricKeyType !== 'ec' || parsed.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new AuthError('The device key must be an EC P-256 key.');
  }
  const canonical = parsed.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (canonical.x !== jwk.x || canonical.y !== jwk.y) throw new AuthError('The device key is not a point on P-256.');
  return { kty: 'EC', crv: 'P-256', x: canonical.x as string, y: canonical.y as string };
}

/** The RFC 7638 thumbprint of a P-256 public key: SHA-256 over its required members in lexicographic order. */
export function keyThumbprint(key: DevicePublicKey): string {
  return createHash('sha256').update(JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })).digest('base64url');
}

export class Auth {
  readonly instanceId: string;
  /** The clock, in milliseconds. Tests replace it. */
  now: () => number = Date.now;
  /** Called after a device is revoked or its sessions end, so its open event streams can be closed. */
  #ended = new Set<(deviceId: string) => void>();

  constructor(private readonly store: Store) {
    migrate(store.db, SCHEMA);
    // Made once: two servers opening the same data folder at once still end up with the same ID.
    store.db.run(`insert or ignore into settings (key, value) values ('instanceId', ?)`, [randomUUID()]);
    this.instanceId = store.setting('instanceId')!;
    // Nothing pending outlives the server that issued it.
    store.db.exec('delete from auth_challenges; delete from auth_invitations;');
    this.prune();
  }

  /** Removes what has expired. Runs on start and whenever something new is issued. */
  prune(): void {
    const now = this.now();
    const { db } = this.store;
    db.run('delete from auth_sessions where expires_at <= ?', [now]);
    db.run('delete from auth_challenges where expires_at <= ?', [now]);
    db.run('delete from auth_invitations where expires_at <= ?', [now]);
    db.run('delete from auth_replays where expires_at <= ?', [now]);
  }

  #hash(kind: string, audienceOrPurpose: string, token: string): string {
    return sha256(`kansei-auth-v1\0${this.instanceId}\0${kind}\0${audienceOrPurpose}\0${token}`);
  }

  #iso(ms = this.now()): string { return new Date(ms).toISOString(); }

  // ─── Devices ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Enrolls a device. Only call this for a claim the owner approved on the hosting Mac. A key that was ever enrolled
   * here, even one since revoked, cannot enroll again: a re-paired device makes a new key.
   */
  enroll(input: { publicKey: unknown; label: string; platform: string }): DeviceRecord {
    const publicKey = publicKeyFrom(input.publicKey);
    const label = input.label.trim().slice(0, 80);
    const platform = input.platform.trim().slice(0, 40);
    if (!label || !platform) throw new AuthError('Name the device and its platform.');
    const keyId = keyThumbprint(publicKey);
    const id = randomUUID();
    const inserted = this.store.db.run(
      `insert or ignore into auth_devices (id, instance_id, key_id, public_key, label, platform, enrolled_at, generation) values (?,?,?,?,?,?,?,1)`,
      [id, this.instanceId, keyId, JSON.stringify(publicKey), label, platform, this.#iso()],
    );
    if (!inserted.changes) throw new AuthError('This device key is already enrolled. Pair with a new key.');
    return this.device(id)!;
  }

  devices(): DeviceRecord[] {
    return this.store.db.query<DeviceRow, [string]>('select * from auth_devices where instance_id = ? order by enrolled_at, id').all(this.instanceId).map(toDevice);
  }

  device(id: string): DeviceRecord | null {
    const row = this.store.db.query<DeviceRow, [string, string]>('select * from auth_devices where id = ? and instance_id = ?').get(id, this.instanceId);
    return row ? toDevice(row) : null;
  }

  /** Whether this key was ever enrolled here, also by a device since removed. */
  knowsKey(keyId: string): boolean {
    return this.store.db.query('select 1 from auth_devices where key_id = ?').get(keyId) !== null;
  }

  /** An active (not revoked) device by its key's thumbprint, with the key to check its signatures against. */
  activeDeviceByKey(keyId: string): { device: DeviceRecord; publicKey: DevicePublicKey } | null {
    const row = this.store.db.query<DeviceRow, [string, string]>('select * from auth_devices where key_id = ? and instance_id = ? and revoked_at is null').get(keyId, this.instanceId);
    if (!row) return null;
    // Read back through the same check it was enrolled with, and it must still be the key its ID names: a row altered
    // in the database names no device.
    try {
      const publicKey = publicKeyFrom(JSON.parse(row.public_key));
      return keyThumbprint(publicKey) === row.key_id ? { device: toDevice(row), publicKey } : null;
    } catch {
      return null;
    }
  }

  /** Revokes a device for good: its sessions end now and it can never renew. Returns false if it was not active. */
  revoke(deviceId: string): boolean {
    const changed = this.store.db.transaction(() => {
      const result = this.store.db.run('update auth_devices set revoked_at = ?, generation = generation + 1 where id = ? and instance_id = ? and revoked_at is null',
        [this.#iso(), deviceId, this.instanceId]);
      this.store.db.run('delete from auth_sessions where device_id = ?', [deviceId]);
      return result.changes > 0;
    })();
    if (changed) this.#announceEnded(deviceId);
    return changed;
  }

  /** Ends every session of a device without revoking it: it can sign in again with its key. */
  endSessions(deviceId: string): void {
    this.store.db.transaction(() => {
      this.store.db.run('update auth_devices set generation = generation + 1 where id = ? and instance_id = ?', [deviceId, this.instanceId]);
      this.store.db.run('delete from auth_sessions where device_id = ?', [deviceId]);
    })();
    this.#announceEnded(deviceId);
  }

  /** Calls `listener` with a device's ID whenever its sessions end. Returns a function that stops it. */
  onSessionsEnded(listener: (deviceId: string) => void): () => void {
    this.#ended.add(listener);
    return () => { this.#ended.delete(listener); };
  }

  #announceEnded(deviceId: string): void {
    for (const listener of this.#ended) { try { listener(deviceId); } catch { /* one listener must not stop the rest */ } }
  }

  // ─── Sessions and tickets ───────────────────────────────────────────────────────────────────────────────────────────

  /** Issues a session (or a one-use ticket) for an active device and one audience. */
  issue(deviceId: string, audience: Audience, kind: CredentialKind = 'session'): IssuedCredential {
    if (!AUDIENCES.includes(audience)) throw new AuthError('Unknown audience.');
    this.prune();
    const device = this.device(deviceId);
    if (!device || device.revokedAt) throw new AuthError('This device is not paired.');
    const token = secret(kind === 'ticket' ? 'kst' : 'kss');
    const expiresAt = this.now() + (kind === 'ticket' ? LIFETIME.ticket : LIFETIME.session);
    this.store.db.run('insert into auth_sessions (hash, device_id, instance_id, audience, kind, generation, created_at, expires_at) values (?,?,?,?,?,?,?,?)',
      [this.#hash(kind, audience, token), device.id, this.instanceId, audience, kind, device.generation, this.#iso(), expiresAt]);
    return { token, expiresAt: this.#iso(expiresAt) };
  }

  /**
   * The device a session belongs to, if the session is for this instance and `audience`, has not expired, and its
   * device is active at the generation it was issued at. Tickets are not sessions: see `redeem`.
   */
  verify(token: string, audience: Audience): VerifiedCredential | null {
    if (typeof token !== 'string' || !token.startsWith('kss_') || !AUDIENCES.includes(audience)) return null;
    const row = this.store.db.query<DeviceRow & { session_expires: number }, [string, string, string]>(
      `select d.*, s.expires_at as session_expires from auth_sessions s join auth_devices d on d.id = s.device_id
        where s.hash = ? and s.instance_id = ? and s.audience = ? and s.kind = 'session'
          and d.instance_id = s.instance_id and d.revoked_at is null and d.generation = s.generation`,
    ).get(this.#hash('session', audience, token), this.instanceId, audience);
    if (!row || row.session_expires <= this.now()) return null;
    this.#touch(row);
    return { device: toDevice(row), audience, kind: 'session', expiresAt: this.#iso(row.session_expires) };
  }

  /** Uses a ticket up: of any number of callers presenting the same ticket, exactly one gets the device. */
  redeem(token: string, audience: Audience): VerifiedCredential | null {
    if (typeof token !== 'string' || !token.startsWith('kst_') || !AUDIENCES.includes(audience)) return null;
    const used = this.store.db.query<{ device_id: string; generation: number; expires_at: number }, [string, string, string]>(
      `delete from auth_sessions where hash = ? and instance_id = ? and audience = ? and kind = 'ticket' returning device_id, generation, expires_at`,
    ).get(this.#hash('ticket', audience, token), this.instanceId, audience);
    if (!used || used.expires_at <= this.now()) return null;
    const row = this.store.db.query<DeviceRow, [string, string, number]>('select * from auth_devices where id = ? and instance_id = ? and generation = ? and revoked_at is null')
      .get(used.device_id, this.instanceId, used.generation);
    if (!row) return null;
    this.#touch(row);
    return { device: toDevice(row), audience, kind: 'ticket', expiresAt: this.#iso(used.expires_at) };
  }

  #touch(row: DeviceRow): void {
    const now = this.now();
    if (row.last_used_at && now - Date.parse(row.last_used_at) < LAST_USED_EVERY) return;
    this.store.db.run('update auth_devices set last_used_at = ? where id = ?', [this.#iso(now), row.id]);
  }

  // ─── Challenges and replay ──────────────────────────────────────────────────────────────────────────────────────────

  /** A fresh server nonce for one purpose (and, if given, one subject such as an invitation or a device, which may have `limit` waiting). */
  challenge(purpose: string, subject: string | null = null, limit = MAX_PENDING): { nonce: string; expiresAt: string } {
    this.prune();
    // Each purpose has its own room, so many challenges for one (pairing, say) never push out another's; `limit` is one subject's.
    this.store.db.run('delete from auth_challenges where hash in (select hash from auth_challenges where purpose = ? order by created_at desc, rowid desc limit -1 offset ?)', [purpose, MAX_PENDING - 1]);
    this.store.db.run('delete from auth_challenges where hash in (select hash from auth_challenges where purpose = ? and subject is ? order by created_at desc, rowid desc limit -1 offset ?)', [purpose, subject, limit - 1]);
    const nonce = b64url(randomBytes(32));
    const now = this.now();
    this.store.db.run('insert into auth_challenges (hash, instance_id, purpose, subject, created_at, expires_at) values (?,?,?,?,?,?)',
      [this.#hash('challenge', purpose, nonce), this.instanceId, purpose, subject, now, now + LIFETIME.challenge]);
    return { nonce, expiresAt: this.#iso(now + LIFETIME.challenge) };
  }

  /** Uses a nonce up. True for exactly one caller, and only for the purpose and subject it was issued for. */
  consumeChallenge(nonce: string, purpose: string, subject: string | null = null): boolean {
    if (typeof nonce !== 'string' || !nonce) return false;
    const used = this.store.db.query<{ subject: string | null; expires_at: number }, [string, string, string]>(
      'delete from auth_challenges where hash = ? and instance_id = ? and purpose = ? returning subject, expires_at',
    ).get(this.#hash('challenge', purpose, nonce), this.instanceId, purpose);
    return Boolean(used && used.expires_at > this.now() && used.subject === subject);
  }

  /** Records a one-time identifier (an assertion's `jti`) until `expiresAt`. True the first time only. */
  firstUse(id: string, expiresAtMs: number): boolean {
    if (typeof id !== 'string' || !id || id.length > 200) return false;
    this.prune();
    return this.store.db.run('insert or ignore into auth_replays (id, expires_at) values (?, ?)', [sha256(`${this.instanceId}\0${id}`), expiresAtMs]).changes > 0;
  }

  // ─── Invitations ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** A pairing invitation for one origin and purpose. It lasts two minutes and dies with the server. */
  invite(origin: string, purpose = 'pair'): Invitation {
    this.prune();
    this.store.db.run('delete from auth_invitations where hash in (select hash from auth_invitations order by created_at desc limit -1 offset ?)', [MAX_PENDING - 1]);
    const value = secret('ksi');
    const id = randomUUID();
    const now = this.now();
    this.store.db.run('insert into auth_invitations (hash, id, instance_id, origin, purpose, created_at, expires_at) values (?,?,?,?,?,?,?)',
      [this.#hash('invitation', purpose, value), id, this.instanceId, origin, purpose, now, now + LIFETIME.invitation]);
    return { id, secret: value, origin, purpose, expiresAt: this.#iso(now + LIFETIME.invitation) };
  }

  /** The invitation a secret names, if it is still pending for this origin and purpose. Does not use it up. */
  invitation(value: string, origin: string, purpose = 'pair'): { id: string; expiresAt: string } | null {
    if (typeof value !== 'string' || !value.startsWith('ksi_')) return null;
    const row = this.store.db.query<{ id: string; origin: string; expires_at: number }, [string, string]>(
      'select id, origin, expires_at from auth_invitations where hash = ? and instance_id = ?',
    ).get(this.#hash('invitation', purpose, value), this.instanceId);
    if (!row || row.expires_at <= this.now() || !sameText(row.origin, origin)) return null;
    return { id: row.id, expiresAt: this.#iso(row.expires_at) };
  }

  /** Uses an invitation up. Exactly one caller gets its ID. */
  consumeInvitation(value: string, origin: string, purpose = 'pair'): string | null {
    if (typeof value !== 'string' || !value.startsWith('ksi_')) return null;
    const row = this.store.db.query<{ id: string; origin: string; expires_at: number }, [string, string]>(
      'delete from auth_invitations where hash = ? and instance_id = ? returning id, origin, expires_at',
    ).get(this.#hash('invitation', purpose, value), this.instanceId);
    return row && row.expires_at > this.now() && sameText(row.origin, origin) ? row.id : null;
  }

  /** Cancels an invitation by its ID, as the Mac's Cancel button does. */
  cancelInvitation(id: string): boolean {
    return this.store.db.run('delete from auth_invitations where id = ? and instance_id = ?', [id, this.instanceId]).changes > 0;
  }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
