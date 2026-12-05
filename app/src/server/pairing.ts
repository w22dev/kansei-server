import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { errors, importJWK, jwtVerify } from 'jose';
import { AuthError, keyThumbprint, publicKeyFrom, type Auth, type DevicePublicKey } from './auth.ts';
import { originsFor, type Config } from './config.ts';
import type { Core } from './core.ts';
import type { DeviceRecord, PairingState, PairingStatus } from './types.ts';

/**
 * Pairing a device, and how a paired device signs in.
 *
 * 1. The owner presses Pair device on the hosting Mac. The Mac app asks for an invitation over the administration
 *    channel (`admin.ts`) and shows it as a QR code. It lasts two minutes, and there is one at a time.
 * 2. The device reads it, makes a key of its own, and claims the invitation: it signs a fresh server nonce with the key
 *    (`/pair/challenge`, `/pair/claim`). The first device to claim holds the invitation.
 * 3. Both sides work out the same six digits (`comparisonCode`) from the invitation's secret, the device's key and the
 *    nonce. The secret is in the QR code and never sent, so something between the two cannot pick a matching number.
 * 4. The owner compares the numbers and confirms once, with Touch ID or the Mac's password, through the broker
 *    (`pair.approve` in `admin.ts`). Only then is the device enrolled.
 * 5. The device signs in with its key (`/device/challenge`, `/device/session`) and gets a session, now and whenever the
 *    last one ends. A device that missed the answer to step 4 just signs in.
 *
 * Invitations, claims and their secrets are in memory (the database has only a hash of the secret) and end with the
 * server. Nothing here is an event, is logged, or is part of an address.
 */

/** How long a claimed invitation waits for the owner. */
export const CLAIM_LIFETIME = 2 * 60_000;
/** After this many wrong claims an invitation is closed. */
export const MAX_CLAIM_TRIES = 10;
/** How many numbers one invitation hands out at most. */
const MAX_PAIR_CHALLENGES = 32;
/** How many sign-in challenges one device may have waiting. */
export const MAX_SIGN_IN_CHALLENGES = 4;
/** The longest body these endpoints read. */
const MAX_BODY = 16 * 1024;
/** The longest an assertion may last, in seconds. */
const MAX_ASSERTION = 120;
const MAX_ENDED = 8;
const PLATFORMS = ['iPhone', 'iPad', 'Mac'] as const;
const ASSERTION_TYPE = 'kansei-device+jwt';

/** What the QR code carries. */
export interface InvitationCode { id: string; instanceId: string; origin: string; purpose: string; secret: string; expiresAt: number }

/** Not a link, on purpose: nothing offers to open it, and it never lands in a browser's history. */
export function invitationText(code: InvitationCode): string {
  const { id, instanceId, origin, purpose, secret, expiresAt } = code;
  return `KANSEI1.${Buffer.from(JSON.stringify({ n: id, i: instanceId, o: origin, p: purpose, s: secret, e: expiresAt })).toString('base64url')}`;
}

export function readInvitation(text: string): InvitationCode | null {
  const match = /^KANSEI1\.([A-Za-z0-9_-]{1,2000})$/.exec(text.trim());
  if (!match) return null;
  try {
    const { n, i, o, p, s, e } = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (![n, i, o, s].every((each) => typeof each === 'string' && each) || p !== 'pair' || typeof e !== 'number') return null;
    return { id: n as string, instanceId: i as string, origin: o as string, purpose: p, secret: s as string, expiresAt: e };
  } catch { return null; }
}

/** The six digits both sides show. Mirrored by `PairingCode.comparison` in the Apple app. */
export function comparisonCode(input: { secret: string; instanceId: string; origin: string; keyId: string; nonce: string }): string {
  const { secret, instanceId, origin, keyId, nonce } = input;
  const digest = createHmac('sha256', secret).update(['kansei-pair-code-v1', instanceId, origin, keyId, nonce].join('\0')).digest();
  return String(digest.readBigUInt64BE(0) % 1_000_000n).padStart(6, '0');
}

const hmac = (secret: string, ...parts: string[]) => createHmac('sha256', secret).update(parts.join('\0')).digest('base64url');

function same(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** A name as it may be shown in a question to the owner: nothing invisible, no line breaks, no quotes. */
export function shownName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\p{C}|\p{Zl}|\p{Zp}/gu, ' ').replace(/["“”„«»]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

export class PairingError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}
const gone = () => new PairingError(410, 'This code is no longer valid. Make a new one on the Mac.', 'code-ended');
const refused = () => new PairingError(403, 'Kansei could not check this device. Make a new code on the Mac and try again.', 'refused');
const notPaired = () => new PairingError(403, 'This device is not paired with this Kansei. Pair it again on the Mac.', 'not-paired');
const held = () => new PairingError(409, 'Another device is already using this code. Cancel it on the Mac and make a new one.', 'code-in-use');

type ClaimState = 'waiting' | 'approved' | 'expired' | 'cancelled';
export interface Claim { id: string; keyId: string; publicKey: DevicePublicKey; label: string; platform: string; code: string; expiresAt: number; state: ClaimState; device: DeviceRecord | null }
interface Pending { id: string; secret: string; origin: string; expiresAt: number; tries: number; challenges: number; closed: boolean; claim: Claim | null }

export class Pairing {
  #pending: Pending | null = null;
  /** The last claims that ended, so a device asking is told how. */
  #ended: Claim[] = [];

  constructor(private readonly auth: Auth, private readonly config: Config) {}

  // ─── The hosting Mac's side (admin.ts) ─────────────────────────────────────────────────────────────────────────────

  /** A new invitation, in place of any before it. */
  start(): { id: string; text: string; expiresAt: string } {
    const origin = this.#origin();
    this.#drop('cancelled');
    const { id, secret, expiresAt } = this.auth.invite(origin);
    const until = Date.parse(expiresAt);
    this.#pending = { id, secret, origin, expiresAt: until, tries: 0, challenges: 0, closed: false, claim: null };
    return { id, expiresAt, text: invitationText({ id, instanceId: this.auth.instanceId, origin, purpose: 'pair', secret, expiresAt: until }) };
  }

  /** Where other devices reach this Kansei. A key on its way there must not be readable or replaceable: https only. */
  #origin(): string {
    const { publicUrl } = this.config;
    if (!publicUrl) throw new PairingError(400, 'Set the address other devices use first, in Settings under Server.', 'no-address');
    const url = new URL(publicUrl);
    const here = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !here) throw new PairingError(400, 'Pairing needs an address for other devices that starts with https://.', 'no-address');
    return publicUrl;
  }

  status(): PairingStatus {
    const pending = this.#pending;
    if (!pending) return { state: 'none' };
    const { claim } = pending;
    const expiresAt = new Date(claim?.expiresAt ?? pending.expiresAt).toISOString();
    const about = claim ? { claim: { id: claim.id, label: claim.label, platform: claim.platform, code: claim.code } } : {};
    const state: PairingState = claim
      ? ({ waiting: 'claimed', approved: 'approved', expired: 'expired', cancelled: 'none' } as const)[this.#stateOf(claim)]
      : pending.closed ? 'closed' : this.auth.now() >= pending.expiresAt ? 'expired' : 'open';
    return { state, id: pending.id, expiresAt, ...about };
  }

  cancel(id: unknown): boolean {
    if (!this.#pending || this.#pending.id !== id) return false;
    this.#drop('cancelled');
    return true;
  }

  /** The claim waiting for the owner, if it is this one. */
  waiting(id: unknown): Claim | null {
    const claim = this.#pending?.claim;
    return claim && claim.id === id && this.#stateOf(claim) === 'waiting' ? claim : null;
  }

  /** Enrolls the claim's device. Only after the owner's confirmation (`pair.approve`). */
  approve(claim: Claim): DeviceRecord {
    claim.device = this.auth.enroll({ publicKey: claim.publicKey, label: claim.label, platform: claim.platform });
    claim.state = 'approved';
    return claim.device;
  }

  #stateOf(claim: Claim): ClaimState {
    if (claim.state === 'waiting' && this.auth.now() >= claim.expiresAt) claim.state = 'expired';
    return claim.state;
  }

  #drop(state: ClaimState): void {
    const pending = this.#pending;
    if (!pending) return;
    this.auth.cancelInvitation(pending.id);
    if (pending.claim) {
      if (this.#stateOf(pending.claim) === 'waiting') pending.claim.state = state;
      this.#ended = [...this.#ended, pending.claim].slice(-MAX_ENDED);
    }
    this.#pending = null;
  }

  // ─── The device's side ─────────────────────────────────────────────────────────────────────────────────────────────

  /** The invitation a device names, while it can still be claimed (or claimed again by the key that holds it). */
  #invitation(id: unknown, origin: string, keyId: string): Pending {
    const pending = this.#pending;
    if (!pending || pending.id !== id || pending.origin !== origin || pending.closed) throw gone();
    const { claim } = pending;
    if (claim) {
      if (this.#stateOf(claim) !== 'waiting') throw gone();
      if (claim.keyId !== keyId) throw held();
    } else if (this.auth.now() >= pending.expiresAt) throw gone();
    return pending;
  }

  challenge(body: Record<string, unknown>, origin: string) {
    // The invitation first: without one, nothing is worked out for whoever asks.
    if (!this.#pending || this.#pending.id !== body.invitation) throw gone();
    const keyId = keyThumbprint(publicKeyFrom(body.publicKey));
    const pending = this.#invitation(body.invitation, origin, keyId);
    if (this.auth.knowsKey(keyId)) throw new PairingError(409, 'This device key was paired before. Try again with a new one.', 'key-used');
    if (++pending.challenges > MAX_PAIR_CHALLENGES) { this.#close(pending); throw gone(); }
    return { ...this.auth.challenge('pair', `${pending.id}.${keyId}`), now: new Date(this.auth.now()).toISOString() };
  }

  async claim(body: Record<string, unknown>, origin: string): Promise<{ claim: string; proof: string; expiresAt: string }> {
    if (!this.#pending || this.#pending.id !== body.invitation) throw gone();
    const publicKey = publicKeyFrom(body.publicKey);
    const keyId = keyThumbprint(publicKey);
    const pending = this.#invitation(body.invitation, origin, keyId);
    const { assertion } = body;
    let checked: { nonce: string; payload: Record<string, unknown> };
    try {
      if (typeof assertion !== 'string' || !same(body.proof, hmac(pending.secret, 'kansei-pair-claim-v1', assertion))) throw refused();
      checked = await this.#check(assertion, publicKey, keyId, `${origin}/api/pair/claim`, 'pair', `${pending.id}.${keyId}`);
      if (checked.payload.invitation !== pending.id) throw refused();
    } catch (error) {
      if (++pending.tries >= MAX_CLAIM_TRIES && !pending.claim) this.#close(pending);
      throw error;
    }
    // Checking took a moment: the invitation may have ended, or another device may have claimed it.
    if (this.#invitation(pending.id, origin, keyId) !== pending) throw gone();
    const label = shownName(checked.payload.label);
    const platform = PLATFORMS.find((each) => each === checked.payload.platform);
    if (!label || !platform) throw new PairingError(400, 'Name this device first.');
    const code = comparisonCode({ secret: pending.secret, instanceId: this.auth.instanceId, origin, keyId, nonce: checked.nonce });
    if (pending.claim) Object.assign(pending.claim, { label, platform, code });
    else {
      this.auth.consumeInvitation(pending.secret, origin);
      pending.claim = { id: randomBytes(24).toString('base64url'), keyId, publicKey, label, platform, code, expiresAt: this.auth.now() + CLAIM_LIFETIME, state: 'waiting', device: null };
    }
    const { claim } = pending;
    // Shows the device that this is the Kansei the QR code came from: only it knows the secret.
    return { claim: claim.id, proof: hmac(pending.secret, 'kansei-pair-server-v1', claim.id, checked.nonce), expiresAt: new Date(claim.expiresAt).toISOString() };
  }

  claimState(id: unknown): { state: ClaimState } {
    const claim = [this.#pending?.claim, ...this.#ended].find((each) => each && same(id, each.id));
    if (!claim) throw new PairingError(404, 'This Kansei is not pairing this device.', 'unknown-claim');
    return { state: this.#stateOf(claim) };
  }

  /** The device stops pairing. Its claim's id is known to it alone. */
  leave(id: unknown): { state: ClaimState } {
    const claim = this.#pending?.claim;
    if (claim && same(id, claim.id) && this.#stateOf(claim) === 'waiting') this.#drop('cancelled');
    return this.claimState(id);
  }

  signInChallenge(body: Record<string, unknown>) {
    if (typeof body.keyId !== 'string' || !this.auth.activeDeviceByKey(body.keyId)) throw notPaired();
    return { ...this.auth.challenge('sign-in', body.keyId, MAX_SIGN_IN_CHALLENGES), now: new Date(this.auth.now()).toISOString() };
  }

  async signIn(body: Record<string, unknown>, origin: string) {
    const { assertion } = body;
    if (typeof assertion !== 'string') throw refused();
    let keyId: unknown;
    try { keyId = (JSON.parse(Buffer.from(assertion.split('.')[0]!, 'base64url').toString('utf8')) as { kid?: unknown }).kid; } catch { throw refused(); }
    const found = typeof keyId === 'string' ? this.auth.activeDeviceByKey(keyId) : null;
    if (!found) throw notPaired();
    const id = found.device.keyId;
    await this.#check(assertion, found.publicKey, id, `${origin}/api/device/session`, 'sign-in', id);
    // `issue` reads the device again, so one removed in the meantime gets nothing.
    let session;
    try { session = this.auth.issue(found.device.id, 'app'); } catch { throw notPaired(); }
    return { ...session, now: new Date(this.auth.now()).toISOString(), instanceId: this.auth.instanceId, device: { id: found.device.id, label: found.device.label } };
  }

  /** Checks an ES256 assertion: this key, this server, this endpoint, this purpose, a nonce of ours, now, and once. */
  async #check(assertion: string, publicKey: DevicePublicKey, keyId: string, audience: string, purpose: string, subject: string) {
    let payload: Record<string, unknown>;
    try {
      const key = await importJWK({ ...publicKey }, 'ES256');
      const result = await jwtVerify(assertion, key, {
        algorithms: ['ES256'], typ: ASSERTION_TYPE, audience, issuer: keyId, subject: keyId,
        requiredClaims: ['exp', 'iat', 'jti', 'nonce'], maxTokenAge: MAX_ASSERTION, clockTolerance: 5, currentDate: new Date(this.auth.now()),
      });
      payload = result.payload;
      if (result.protectedHeader.kid !== keyId || result.payload.exp! - result.payload.iat! > MAX_ASSERTION) throw refused();
    } catch (error) {
      if (error instanceof errors.JOSEError || error instanceof TypeError) throw refused();
      throw error;
    }
    const { nonce, jti, exp } = payload as { nonce: string; jti: string; exp: number };
    if (payload.aud !== audience || payload.instance !== this.auth.instanceId || payload.purpose !== purpose) throw refused();
    if (!this.auth.consumeChallenge(nonce, purpose, subject) || !this.auth.firstUse(jti, (exp + MAX_ASSERTION) * 1000)) throw refused();
    return { nonce, payload };
  }

  #close(pending: Pending): void {
    pending.closed = true;
    this.auth.cancelInvitation(pending.id);
  }
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

const ENDPOINTS = ['/pair/challenge', '/pair/claim', '/pair/status', '/pair/cancel', '/device/challenge', '/device/session'];

/** Answers the endpoints a device pairs and signs in with, or null for any other path. */
export async function handlePairing(request: Request, core: Core, path: string): Promise<Response | null> {
  if (request.method !== 'POST' || !ENDPOINTS.includes(path)) return null;
  try {
    // Native apps send no Origin; a web page always does.
    if (request.headers.has('origin')) throw new PairingError(403, 'Pair from the Kansei app.');
    if (!request.headers.get('content-type')?.includes('application/json')) throw new PairingError(415, 'Send JSON.');
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw new PairingError(413, 'That is too long.');
    const text = await request.text();
    if (text.length > MAX_BODY) throw new PairingError(413, 'That is too long.');
    let body: Record<string, unknown>;
    try { body = JSON.parse(text); } catch { throw new PairingError(400, 'Send a JSON object.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PairingError(400, 'Send a JSON object.');
    // The address the request came in under, which is also what an assertion must name.
    const host = request.headers.get('host');
    const origin = originsFor(core.config, 'app').find((each) => new URL(each).host === host) ?? '';
    const { pairing } = core;
    switch (path) {
      case '/pair/challenge': return json(pairing.challenge(body, origin));
      case '/pair/claim': return json(await pairing.claim(body, origin));
      case '/pair/status': return json(pairing.claimState(body.claim));
      case '/pair/cancel': return json(pairing.leave(body.claim));
      case '/device/challenge': return json(pairing.signInChallenge(body));
      default: return json(await pairing.signIn(body, origin));
    }
  } catch (error) {
    if (error instanceof PairingError) return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
    if (error instanceof AuthError) return json({ error: error.message }, 400);
    console.error('Pairing:', error instanceof Error ? error.name : 'error');
    return json({ error: 'Something went wrong.' }, 500);
  }
}
