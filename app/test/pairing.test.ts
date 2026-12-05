import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Admin, AUTHORIZATION_LIFETIME } from '../src/server/admin.ts';
import { keyThumbprint, LIFETIME, type DevicePublicKey } from '../src/server/auth.ts';
import { Core } from '../src/server/core.ts';
import { CLAIM_LIFETIME, comparisonCode, invitationText, MAX_CLAIM_TRIES, MAX_SIGN_IN_CHALLENGES, readInvitation } from '../src/server/pairing.ts';
import { createTestApp, type TestApp } from './helpers.ts';

const ORIGIN = 'https://mac.example.ts.net:8800';
const HOST = 'mac.example.ts.net:8800';

interface Status { state: string; expiresAt?: string; claim?: { id: string; label: string; platform: string; code: string } }
interface Started { id: string; text: string; expiresAt: string }

/** A synthetic device: a key, and what the native app does with it. */
class Device {
  readonly pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  readonly publicKey = (() => { const { kty, crv, x, y } = this.pair.publicKey.export({ format: 'jwk' }); return { kty, crv, x, y } as DevicePublicKey; })();
  readonly keyId = keyThumbprint(this.publicKey);
  constructor(readonly app: TestApp, readonly label = 'Test iPhone', readonly platform = 'iPhone') {}

  post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return this.app.api('POST', path, body, { host: HOST, ...headers });
  }
  jwt(payload: Record<string, unknown>, header: Record<string, unknown> = {}, key: KeyObject = this.pair.privateKey): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signed = `${encode({ alg: 'ES256', typ: 'kansei-device+jwt', kid: this.keyId, ...header })}.${encode(payload)}`;
    return `${signed}.${sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
  payload(path: string, nonce: string, serverTime: string, extra: Record<string, unknown> = {}) {
    const iat = Math.floor(Date.parse(serverTime) / 1000);
    return { iss: this.keyId, sub: this.keyId, aud: `${ORIGIN}${path}`, instance: this.app.core.auth.instanceId, nonce, iat, exp: iat + 60, jti: randomUUID(), ...extra };
  }
  /** Everything up to sending the claim, so a test can change any of it. */
  async prepareClaim(text: string, change: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key?: KeyObject) {
    const invitation = readInvitation(text)!;
    const challenge = await (await this.post('/api/pair/challenge', { invitation: invitation.id, publicKey: this.publicKey })).json() as { nonce: string; now: string };
    const assertion = this.jwt(this.payload('/api/pair/claim', challenge.nonce, challenge.now, { purpose: 'pair', invitation: invitation.id, label: this.label, platform: this.platform, ...change }), header, key);
    const proof = createHmac('sha256', invitation.secret).update(`kansei-pair-claim-v1\0${assertion}`).digest('base64url');
    return { invitation, challenge, body: { invitation: invitation.id, publicKey: this.publicKey, assertion, proof } };
  }
  async claim(text: string) {
    const { invitation, challenge, body } = await this.prepareClaim(text);
    const response = await this.post('/api/pair/claim', body);
    return { status: response.status, answer: await response.json() as { claim: string; proof: string; error?: string },
      code: comparisonCode({ secret: invitation.secret, instanceId: invitation.instanceId, origin: invitation.origin, keyId: this.keyId, nonce: challenge.nonce }) };
  }
  async state(claim: string): Promise<string> { return ((await (await this.post('/api/pair/status', { claim })).json()) as Status).state; }
  async signInChallenge() { return this.post('/api/device/challenge', { keyId: this.keyId }); }
  async signIn(change: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<Response> {
    const response = await this.signInChallenge();
    if (!response.ok) return response;
    const { nonce, now } = await response.json() as { nonce: string; now: string };
    return this.post('/api/device/session', { assertion: this.jwt(this.payload('/api/device/session', nonce, now, { purpose: 'sign-in', ...change }), header) });
  }
  async token(): Promise<string> { return ((await (await this.signIn()).json()) as { token: string }).token; }
}

describe('pairing a device', () => {
  let app: TestApp;
  let admin: Admin;
  let clock = 0;
  beforeEach(async () => {
    app = await createTestApp({ publicUrl: ORIGIN, workspacePublicUrl: 'https://mac.example.ts.net:8801' });
    clock = Date.parse('2026-12-02T09:00:00.000Z');
    app.core.auth.now = () => clock;
    admin = new Admin(app.core);
  });
  afterEach(() => app.close());

  const start = async () => await admin.handle({ op: 'pair.start' }) as Started;
  const status = async () => await admin.handle({ op: 'pair.status' }) as Status;
  /** What the broker does when the owner presses Pair device and confirms with Touch ID. */
  const approve = async (claim: string, code: string) => {
    const authorization = await admin.handle({ op: 'prepare', action: { type: 'pair.approve', claim, code } }) as { id: string; digest: string; boot: string; summary: string };
    return { authorization, commit: () => admin.handle({ op: 'commit', authorization: authorization.id, digest: authorization.digest, boot: authorization.boot }) };
  };
  const pair = async (device: Device) => {
    const { answer, code } = await device.claim((await start()).text);
    await (await approve(answer.claim, code)).commit();
    return app.core.auth.devices().find((each) => each.keyId === device.keyId)!;
  };
  const enrolled = () => app.core.auth.devices().length;

  test('scan, same code on both, one confirmation, and the device can sign in', async () => {
    const invitation = await start();
    expect(await status()).toMatchObject({ state: 'open' });
    const phone = new Device(app);
    const { answer, code } = await phone.claim(invitation.text);
    expect(code).toMatch(/^\d{6}$/);
    // The Mac shows what the device worked out for itself.
    expect(await status()).toMatchObject({ state: 'claimed', claim: { id: answer.claim, label: 'Test iPhone', platform: 'iPhone', code } });
    expect(await phone.state(answer.claim)).toBe('waiting');
    expect(enrolled()).toBe(0);

    const { authorization, commit } = await approve(answer.claim, code);
    expect(authorization.summary).toBe(`pair “Test iPhone”, which shows ${code.slice(0, 3)} ${code.slice(3)}`);
    expect(enrolled()).toBe(0);
    const done = await commit() as { device: { label: string; keyId: string } };
    expect(done.device).toMatchObject({ label: 'Test iPhone', keyId: phone.keyId });
    expect(await phone.state(answer.claim)).toBe('approved');
    expect(await status()).toMatchObject({ state: 'approved' });

    const response = await phone.signIn();
    expect(response.status).toBe(200);
    const session = await response.json() as { token: string; device: { label: string } };
    expect(session.device.label).toBe('Test iPhone');
    expect((await app.api('GET', '/api/state', undefined, { host: HOST, authorization: `Bearer ${session.token}` })).status).toBe(200);
    expect(app.core.auth.devices()[0]!.lastUsedAt).not.toBeNull();
  });

  test('the QR text is not a link, and carries the instance, origin and purpose', async () => {
    const { text } = await start();
    expect(text).toMatch(/^KANSEI1\.[A-Za-z0-9_-]+$/);
    expect(readInvitation(text)).toMatchObject({ instanceId: app.core.auth.instanceId, origin: ORIGIN, purpose: 'pair' });
    const secret = readInvitation(text)!.secret;
    expect(Buffer.from(secret.replace('ksi_', ''), 'base64url').length).toBeGreaterThanOrEqual(16);
    expect(readInvitation('https://example.com')).toBeNull();
    expect(readInvitation(invitationText({ ...readInvitation(text)!, purpose: 'something' }))).toBeNull();
  });

  test('a wrong code is refused and nothing is paired', async () => {
    const phone = new Device(app);
    const { answer, code } = await phone.claim((await start()).text);
    const wrong = code === '000000' ? '000001' : '000000';
    await expect(admin.handle({ op: 'prepare', action: { type: 'pair.approve', claim: answer.claim, code: wrong } })).rejects.toThrow(/numbers/);
    expect(enrolled()).toBe(0);
    // The right one still works afterwards: the owner did not say no.
    await (await approve(answer.claim, code)).commit();
    expect(enrolled()).toBe(1);
  });

  test('another key, invitation, instance, origin or server number gives another code', () => {
    const base = { secret: 'ksi_a', instanceId: 'i', origin: ORIGIN, keyId: 'k', nonce: 'n' };
    const codes = [base, { ...base, secret: 'ksi_b' }, { ...base, instanceId: 'j' }, { ...base, origin: 'https://x' }, { ...base, keyId: 'l' }, { ...base, nonce: 'm' }].map(comparisonCode);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test('an expired QR code is refused', async () => {
    const invitation = await start();
    const phone = new Device(app);
    const ready = await phone.prepareClaim(invitation.text);
    clock += LIFETIME.invitation;
    expect((await phone.post('/api/pair/claim', ready.body)).status).toBe(410);
    expect((await phone.post('/api/pair/challenge', { invitation: ready.invitation.id, publicKey: phone.publicKey })).status).toBe(410);
    expect(await status()).toMatchObject({ state: 'expired' });
    expect(enrolled()).toBe(0);
  });

  test('a claim nobody approves in time expires, also while the owner is being asked', async () => {
    const phone = new Device(app);
    const { answer, code } = await phone.claim((await start()).text);
    const { commit } = await approve(answer.claim, code);
    clock += Math.min(CLAIM_LIFETIME, AUTHORIZATION_LIFETIME);
    await expect(commit()).rejects.toThrow(/expired/);
    expect(await phone.state(answer.claim)).toBe('expired');
    expect((await phone.signIn()).status).toBe(403);
    expect(enrolled()).toBe(0);
  });

  test('a cancelled Touch ID pairs nothing, and the owner can try again', async () => {
    const phone = new Device(app);
    const { answer, code } = await phone.claim((await start()).text);
    const { authorization, commit } = await approve(answer.claim, code);
    expect(await admin.handle({ op: 'abandon', authorization: authorization.id })).toEqual({ abandoned: true });
    await expect(commit()).rejects.toThrow(/already used|expired/);
    expect(enrolled()).toBe(0);
    expect(await phone.state(answer.claim)).toBe('waiting');
    await (await approve(answer.claim, code)).commit();
    expect(enrolled()).toBe(1);
  });

  test('Cancel on the Mac ends it, also while Touch ID is open', async () => {
    const phone = new Device(app);
    const { id, text } = await start();
    const { answer, code } = await phone.claim(text);
    const { commit } = await approve(answer.claim, code);
    expect(await admin.handle({ op: 'pair.cancel', invitation: id })).toEqual({ cancelled: true });
    await expect(commit()).rejects.toThrow(/no longer waiting/);
    expect(await phone.state(answer.claim)).toBe('cancelled');
    expect(await status()).toMatchObject({ state: 'none' });
    expect(enrolled()).toBe(0);
  });

  test('Cancel on the device ends it, also while Touch ID is open, but not once it is paired', async () => {
    const phone = new Device(app);
    const first = await phone.claim((await start()).text);
    const { commit } = await approve(first.answer.claim, first.code);
    expect((await phone.post('/api/pair/cancel', { claim: 'another' })).status).toBe(404);
    expect(await status()).toMatchObject({ state: 'claimed' });
    expect(await (await phone.post('/api/pair/cancel', { claim: first.answer.claim })).json()).toEqual({ state: 'cancelled' });
    expect(await status()).toEqual({ state: 'none' });
    await expect(commit()).rejects.toThrow(/no longer waiting/);
    expect(enrolled()).toBe(0);

    const second = await phone.claim((await start()).text);
    await (await approve(second.answer.claim, second.code)).commit();
    expect(await (await phone.post('/api/pair/cancel', { claim: second.answer.claim })).json()).toEqual({ state: 'approved' });
    expect((await phone.signIn()).status).toBe(200);
  });

  test('Cancel before anyone scans ends the code', async () => {
    const { id, text } = await start();
    const phone = new Device(app);
    const ready = await phone.prepareClaim(text);
    expect(await admin.handle({ op: 'pair.cancel', invitation: 'another' })).toEqual({ cancelled: false });
    expect(await admin.handle({ op: 'pair.cancel', invitation: id })).toEqual({ cancelled: true });
    expect((await phone.post('/api/pair/claim', ready.body)).status).toBe(410);
    expect((await phone.post('/api/pair/challenge', { invitation: id, publicKey: phone.publicKey })).status).toBe(410);
    expect(await status()).toEqual({ state: 'none' });
  });

  test('one device at a time: the first to scan holds the code, a second is turned away', async () => {
    const { text } = await start();
    const phone = new Device(app);
    const other = new Device(app, 'Someone', 'iPhone');
    const [a, b] = await Promise.all([phone.prepareClaim(text), other.prepareClaim(text)]);
    const answers = await Promise.all([phone.post('/api/pair/claim', a.body), other.post('/api/pair/claim', b.body)]);
    expect(answers.map((each) => each.status).sort()).toEqual([200, 409]);
    expect((await status()).claim!.label).toBe(answers[0]!.status === 200 ? 'Test iPhone' : 'Someone');
  });

  test('a claim whose answer was lost can be sent again by the same key, with the same code', async () => {
    const { text } = await start();
    const phone = new Device(app);
    const first = await phone.prepareClaim(text);
    const one = await (await phone.post('/api/pair/claim', first.body)).json() as { claim: string };
    const again = await phone.claim(text);
    expect(again.status).toBe(200);
    expect(again.answer.claim).toBe(one.claim);
    expect((await status()).claim!.code).toBe(again.code);
    // The very same message replayed is refused.
    expect((await phone.post('/api/pair/claim', first.body)).status).toBe(403);
    // A device that missed the approval signs in with its key.
    await (await approve(again.answer.claim, again.code)).commit();
    expect((await phone.signIn()).status).toBe(200);
  });

  test('the number on the Mac cannot change between showing it and approving', async () => {
    const { text } = await start();
    const phone = new Device(app);
    const first = await phone.claim(text);
    const { commit } = await approve(first.answer.claim, first.code);
    await phone.claim(text);
    await expect(commit()).rejects.toThrow(/changed|numbers/);
    expect(enrolled()).toBe(0);
  });

  test('a claim must be signed by its own key, for this server, address, purpose and number, now', async () => {
    const thief = new Device(app);
    const cases: [string, Record<string, unknown>, Record<string, unknown>, KeyObject?][] = [
      ['another key’s signature', {}, {}, thief.pair.privateKey],
      ['another server', { instance: randomUUID() }, {}],
      ['another address', { aud: 'https://elsewhere.example/api/pair/claim' }, {}],
      ['another endpoint', { aud: `${ORIGIN}/api/device/session` }, {}],
      ['another purpose', { purpose: 'sign-in' }, {}],
      ['another number', { nonce: 'made-up' }, {}],
      ['another invitation', { invitation: randomUUID() }, {}],
      ['already over', { iat: 1, exp: 2 }, {}],
      ['no end', { exp: undefined }, {}],
      ['lasting too long', { exp: Math.floor(clock / 1000) + 3600 }, {}],
      ['another algorithm', {}, { alg: 'HS256' }],
      ['no algorithm', {}, { alg: 'none' }],
      ['another type', {}, { typ: 'JWT' }],
      ['another subject', { sub: thief.keyId }, {}],
      ['no identifier', { jti: undefined }, {}],
    ];
    for (const [name, change, header, key] of cases) {
      const phone = new Device(app);
      const { body } = await phone.prepareClaim((await start()).text, change, header, key);
      const response = await phone.post('/api/pair/claim', body);
      expect([name, response.status]).toEqual([name, 403]);
      expect([name, (await status()).state]).toEqual([name, 'open']);
    }
    // Knowing the invitation's name is not knowing its secret.
    const phone = new Device(app);
    const { body } = await phone.prepareClaim((await start()).text);
    expect((await phone.post('/api/pair/claim', { ...body, proof: 'x'.repeat(43) })).status).toBe(403);
    expect(enrolled()).toBe(0);
  });

  test('tries are bounded: after too many wrong ones the code is closed', async () => {
    const { text } = await start();
    const phone = new Device(app);
    for (let tries = 0; tries < MAX_CLAIM_TRIES; tries++) {
      const { body } = await phone.prepareClaim(text);
      expect((await phone.post('/api/pair/claim', { ...body, proof: 'wrong' })).status).toBe(403);
    }
    const invitation = readInvitation(text)!;
    expect((await phone.post('/api/pair/challenge', { invitation: invitation.id, publicKey: phone.publicKey })).status).toBe(410);
    expect(await status()).toMatchObject({ state: 'closed' });
  });

  test('a bad key is refused before anything is kept; a removed device’s key cannot come back', async () => {
    const phone = new Device(app);
    const { text } = await start();
    const invitation = readInvitation(text)!;
    expect((await phone.post('/api/pair/challenge', { invitation: invitation.id, publicKey: { ...phone.publicKey, y: phone.publicKey.x } })).status).toBe(400);
    const device = await pair(phone);
    app.core.auth.revoke(device.id);
    expect((await phone.claim((await start()).text).catch(() => ({ status: 0 }))).status).not.toBe(200);
    expect(app.core.auth.devices().filter((each) => !each.revokedAt)).toHaveLength(0);
  });

  test('a new code replaces the one before, and a restart leaves none', async () => {
    const first = await start();
    await start();
    const phone = new Device(app);
    const old = readInvitation(first.text)!;
    expect((await phone.post('/api/pair/challenge', { invitation: old.id, publicKey: phone.publicKey })).status).toBe(410);
    const second = await start();
    const { answer } = await phone.claim(second.text);
    const restarted = new Core({ ...app.core.config });
    try {
      const other = new Admin(restarted);
      expect(await other.handle({ op: 'pair.status' })).toMatchObject({ state: 'none' });
      await expect(other.handle({ op: 'prepare', action: { type: 'pair.approve', claim: answer.claim, code: '000000' } })).rejects.toThrow(/no longer waiting/);
    } finally { restarted.store.close(); }
  });

  test('needs an https address other devices can reach', async () => {
    for (const publicUrl of [null, 'http://192.168.1.10:8800']) {
      const local = await createTestApp(publicUrl ? { publicUrl, workspacePublicUrl: 'http://192.168.1.10:8801' } : {});
      try { await expect(new Admin(local.core).handle({ op: 'pair.start' })).rejects.toThrow(/https|other devices/); } finally { local.close(); }
    }
  });

  test('a removed device is refused: its session, its renewal and its open stream end, and others stay', async () => {
    const phone = new Device(app);
    const tablet = new Device(app, 'Test iPad', 'iPad');
    const phoneRecord = await pair(phone);
    await pair(tablet);
    const [token, other] = [await phone.token(), await tablet.token()];
    const read = (bearer: string) => app.api('GET', '/api/state', undefined, { host: HOST, authorization: `Bearer ${bearer}` });
    const stream = async (bearer: string) => {
      const reader = (await app.api('GET', '/api/events', undefined, { host: HOST, authorization: `Bearer ${bearer}` })).body!.getReader();
      await reader.read(); // ": connected"
      return reader;
    };
    const [phoneStream, tabletStream] = [await stream(token), await stream(other)];
    expect((await read(token)).status).toBe(200);

    const authorization = await admin.handle({ op: 'prepare', action: { type: 'device.revoke', deviceId: phoneRecord.id } }) as { id: string; digest: string; boot: string };
    await admin.handle({ op: 'commit', authorization: authorization.id, digest: authorization.digest, boot: authorization.boot });

    expect((await phoneStream.read()).done).toBe(true);
    const refused = await read(token);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code: 'session' });
    const renewal = await phone.signIn();
    expect(renewal.status).toBe(403);
    expect(await renewal.json()).toMatchObject({ code: 'not-paired' });
    // The other device: its session, its renewal, and its stream, which still brings news.
    expect((await read(other)).status).toBe(200);
    expect((await tablet.signIn()).status).toBe(200);
    app.core.bus.emit('test', { news: true });
    expect(new TextDecoder().decode((await tabletStream.read()).value)).toContain('news');
    await tabletStream.cancel();
  });

  test('a session ends and is renewed with the key; a challenge is used once', async () => {
    const phone = new Device(app);
    await pair(phone);
    const token = await phone.token();
    clock += LIFETIME.session;
    expect((await app.api('GET', '/api/state', undefined, { host: HOST, authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await app.api('GET', '/api/events', undefined, { host: HOST, authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await phone.signIn()).status).toBe(200);
    // Replaying one assertion.
    const { nonce, now } = await (await phone.signInChallenge()).json() as { nonce: string; now: string };
    const assertion = phone.jwt(phone.payload('/api/device/session', nonce, now, { purpose: 'sign-in' }));
    expect((await phone.post('/api/device/session', { assertion })).status).toBe(200);
    expect((await phone.post('/api/device/session', { assertion })).status).toBe(403);
    for (const change of [{ instance: randomUUID() }, { aud: `${ORIGIN}/api/pair/claim` }, { purpose: 'pair' }, { exp: undefined }]) expect((await phone.signIn(change)).status).toBe(403);
    expect((await phone.signIn({}, { kid: new Device(app).keyId })).status).toBe(403);
  });

  test('many sign-in challenges for one device do not push out another’s', async () => {
    const phone = new Device(app);
    const tablet = new Device(app, 'Test iPad', 'iPad');
    await pair(phone);
    await pair(tablet);
    const { nonce, now } = await (await tablet.signInChallenge()).json() as { nonce: string; now: string };
    for (let i = 0; i < 200; i++) await phone.signInChallenge();
    const count = app.core.store.db.query<{ n: number }, [string]>('select count(*) as n from auth_challenges where subject = ?').get(phone.keyId)!.n;
    expect(count).toBeLessThanOrEqual(MAX_SIGN_IN_CHALLENGES);
    expect((await tablet.post('/api/device/session', { assertion: tablet.jwt(tablet.payload('/api/device/session', nonce, now, { purpose: 'sign-in' })) })).status).toBe(200);
  });

  test('a device that is not paired connects exactly as before', async () => {
    const phone = new Device(app);
    await pair(phone);
    expect((await app.api('GET', '/api/state', undefined, { host: HOST })).status).toBe(200);
    const events = await app.api('GET', '/api/events', undefined, { host: HOST });
    expect(events.status).toBe(200);
    await events.body!.cancel();
    expect((await app.api('GET', '/api/state', undefined, { host: HOST, authorization: 'Basic b3duZXI6eA==' })).status).toBe(200);
  });

  test('web pages, the wrong address and huge bodies get nothing', async () => {
    const phone = new Device(app);
    const { text } = await start();
    const invitation = readInvitation(text)!;
    const body = { invitation: invitation.id, publicKey: phone.publicKey };
    expect((await phone.post('/api/pair/challenge', body, { origin: ORIGIN })).status).toBe(403);
    // The server's own local address is not the one the code is for.
    expect((await app.api('POST', '/api/pair/challenge', body)).status).toBe(410);
    expect((await phone.post('/api/pair/challenge', { ...body, pad: 'x'.repeat(20_000) })).status).toBe(413);
    expect((await app.api('GET', `/api/pair/status?claim=${invitation.id}`, undefined, { host: HOST })).status).toBe(404);
    expect((await app.page('/api/pair/challenge', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })).status).not.toBe(200);
  });

  test('a device’s name cannot dress up the question the owner is asked', async () => {
    const phone = new Device(app, 'iPhone”, which shows 111 111.‮\nOK “', 'iPhone');
    const { answer, code } = await phone.claim((await start()).text);
    const { authorization } = await approve(answer.claim, code);
    expect(authorization.summary).not.toMatch(/[\u0000-\u001f‪-‮⁦-⁩]/);
    expect(authorization.summary.match(/[“”]/g)).toHaveLength(2);
  });

  test('no secret, number or session reaches the disk, the events or the log', async () => {
    const logged: string[] = [];
    const originals = { log: console.log, error: console.error, warn: console.warn };
    for (const name of ['log', 'error', 'warn'] as const) console[name] = (...parts: unknown[]) => { logged.push(parts.join(' ')); };
    let seen: string[];
    try {
      const { text } = await start();
      const invitation = readInvitation(text)!;
      const phone = new Device(app);
      const { answer, code } = await phone.claim(text);
      await (await approve(answer.claim, code)).commit();
      const token = await phone.token();
      seen = [invitation.secret, text, token, answer.claim];
    } finally { Object.assign(console, originals); }
    const disk: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '.git') walk(path); } else if (statSync(path).size < 5_000_000) disk.push(readFileSync(path).toString('latin1'));
      }
    };
    walk(app.core.config.home);
    const everything = [disk.join('\n'), JSON.stringify(app.events), logged.join('\n'), await (await app.api('GET', '/api/state')).text()].join('\n');
    for (const secret of seen) expect(everything.includes(secret)).toBe(false);
  });
});
