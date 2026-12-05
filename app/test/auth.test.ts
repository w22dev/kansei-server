import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth, AuthError, keyThumbprint, LIFETIME, MAX_PENDING, publicKeyFrom } from '../src/server/auth.ts';
import { Store } from '../src/server/db.ts';
import { BUILD_23, oldDataFolder, V0_5_0 } from './fixtures/old-databases.ts';
import { createTestApp, type TestApp } from './helpers.ts';

const homes: string[] = [];
const stores: Store[] = [];
let app: TestApp | null = null;
afterEach(() => {
  app?.close(); app = null;
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed by the test */ } }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const newHome = () => { const home = mkdtempSync(join(tmpdir(), 'kansei-auth-')); homes.push(home); return home; };
const open = (home: string) => { const store = new Store(home); stores.push(store); return store; };

/** A synthetic device key pair, as a native client would make one. */
async function deviceKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { privateJwk: priv, publicJwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y } };
}

/** A clock tests move by hand. */
function clock(auth: Auth, start = Date.parse('2026-11-28T09:00:00.000Z')) {
  let now = start;
  auth.now = () => now;
  return { advance: (ms: number) => { now += ms; }, get now() { return now; } };
}

/** Every text value in every table of a database file, with its write-ahead log. */
function databaseText(file: string): string {
  const db = new Database(file);
  try {
    const tables = db.query<{ name: string }, []>(`select name from sqlite_master where type = 'table'`).all();
    return tables.map(({ name }) => JSON.stringify(db.query(`select * from ${name}`).all())).join('\n');
  } finally { db.close(); }
}

/** Every byte of every file under a folder, as text. */
function folderText(folder: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== '.git') walk(path); } else if (statSync(path).size < 5_000_000) out.push(readFileSync(path).toString('latin1'));
    }
  };
  walk(folder);
  return out.join('\n');
}

describe('updating to a build with paired devices', () => {
  for (const old of [V0_5_0, BUILD_23]) {
    test(`a ${old.build} database keeps its agents, tokens, chats and settings, and gains an instance identity`, async () => {
      const chat = oldDataFolder(old);
      // What else such a data folder holds: an external app's connector token, Workspace and network settings, a push device.
      const seed = new Database(join(chat.home, 'kansei.db'));
      const mcpToken = 'f'.repeat(48);
      seed.run('insert into agents (id, name, kind, config, color, token, session_id, position, created_at) values (?,?,?,?,?,?,?,?,?)',
        ['44444444-4444-4444-8444-444444444444', 'Dots', 'mcp', '{}', '#0f766e', mcpToken, null, 1, '2026-11-12T10:00:00.000Z']);
      seed.run(`insert into settings (key, value) values ('workspaceUpdates', 'ask'), ('publicUrl', 'https://mac.example.ts.net:8800'), ('workspacePublicUrl', 'https://mac.example.ts.net:8801')`);
      seed.run(`insert into push_devices (id, name, token, host, topic, created_at, last_seen) values ('p1', 'iPhone', 'apns-synthetic', 'api.push.apple.com', 'com.example', '2026-11-12T10:00:00.000Z', '2026-11-12T10:00:00.000Z')`);
      seed.close();
      homes.push(chat.home);

      app = await createTestApp({}, { home: chat.home });
      const instanceId = app.core.auth.instanceId;
      expect(instanceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(app.core.store.agent(chat.agentId)?.token).toBe('a'.repeat(48));
      expect(app.core.store.agentByToken(mcpToken)?.name).toBe('Dots');
      expect(app.core.store.messages(chat.agentId).map((message) => message.id)).toEqual(chat.messages.map((message) => message.id));
      expect(app.core.store.setting('workspaceUpdates')).toBe('ask');
      expect(app.core.store.setting('publicUrl')).toBe('https://mac.example.ts.net:8800');
      expect(app.core.push.status().devices.map((device) => device.name)).toEqual(['iPhone']);
      expect(app.core.auth.devices()).toEqual([]);
      // The MCP connector still answers with its old token.
      expect((await app.mcp(mcpToken, 'tools/list')).result?.tools?.length).toBeGreaterThan(0);

      // The identity is made once and kept.
      app.core.stop();
      const reopened = open(chat.home);
      expect(new Auth(reopened).instanceId).toBe(instanceId);
      app = null;
    });
  }
});

describe('device keys', () => {
  test('only a P-256 public key can enroll, and never a private one', async () => {
    const { privateJwk, publicJwk } = await deviceKey();
    expect(() => publicKeyFrom(privateJwk)).toThrow(AuthError);
    expect(() => publicKeyFrom({ ...publicJwk, crv: 'P-384' })).toThrow(AuthError);
    expect(() => publicKeyFrom({ ...publicJwk, x: 'short' })).toThrow(AuthError);
    expect(() => publicKeyFrom({ kty: 'RSA', n: 'x', e: 'AQAB' })).toThrow(AuthError);
    expect(publicKeyFrom(publicJwk)).toEqual(publicJwk as never);
  });

  test('a key that is not a point on P-256 is refused before anything is stored', async () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const { publicJwk } = await deviceKey();
    const good = publicJwk as { kty: string; crv: string; x: string; y: string };
    const bytes = (text: string) => Buffer.from(text, 'base64url');
    const flipped = bytes(good.y); flipped[31]! ^= 1;
    const other = (curve: string) => generateKeyPairSync('ec', { namedCurve: curve }).publicKey.export({ format: 'jwk' }) as typeof good;
    // secp256k1's generator point (SEC 2), as a JWK: a real point, on another curve.
    const secp256k1 = {
      kty: 'EC', crv: 'secp256k1',
      x: Buffer.from('79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798', 'hex').toString('base64url'),
      y: Buffer.from('483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8', 'hex').toString('base64url'),
    };
    // The last character of a 43-character base64url coordinate carries 4 unused bits: setting one decodes to the
    // same bytes, but is not the canonical encoding.
    const sloppy = good.x.slice(0, -1) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.indexOf(good.x.at(-1)!) ^ 1)]!;
    const malformed: [string, unknown][] = [
      ['x one byte short', { ...good, x: bytes(good.x).subarray(1).toString('base64url') }],
      ['x one byte long', { ...good, x: Buffer.concat([Buffer.of(0), bytes(good.x)]).toString('base64url') }],
      ['y left out', { kty: 'EC', crv: 'P-256', x: good.x }],
      ['off the curve (one bit of y flipped)', { ...good, y: flipped.toString('base64url') }],
      ['off the curve (y = x)', { ...good, y: good.x }],
      ['all zeros', { ...good, x: Buffer.alloc(32).toString('base64url'), y: Buffer.alloc(32).toString('base64url') }],
      ['coordinates past the field', { ...good, x: Buffer.alloc(32, 0xff).toString('base64url'), y: Buffer.alloc(32, 0xff).toString('base64url') }],
      ['a P-384 key', other('P-384')],
      ['a secp256k1 key', secp256k1],
      ['a secp256k1 point labelled P-256', { ...secp256k1, crv: 'P-256' }],
      ['garbage base64', { ...good, x: '!!!!not base64!!!!not base64!!!!not base64!', y: good.y }],
      ['padded base64', { ...good, x: `${good.x}=` }],
      // RFC 7517's example key, whose y has an underscore: in standard base64 that is a slash.
      ['standard (not URL) base64', { kty: 'EC', crv: 'P-256', x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x/FEzRu9m36HLN/tue659LNpXW6pCyStikYjKIWI5a0' }],
      ['a non-canonical last character', { ...good, x: sloppy }],
      ['numbers for coordinates', { ...good, x: 1, y: 2 }],
      ['a string', JSON.stringify(good)],
      ['an array', [good]],
      ['null', null],
    ];
    const before = JSON.stringify(store.db.query('select * from auth_devices').all());
    for (const [name, key] of malformed) {
      expect(() => publicKeyFrom(key), name).toThrow(AuthError);
      expect(() => auth.enroll({ publicKey: key, label: 'iPhone', platform: 'iOS' }), name).toThrow(AuthError);
    }
    expect(JSON.stringify(store.db.query('select * from auth_devices').all())).toBe(before);
    expect(auth.devices()).toEqual([]);

    // Only the key's own members are kept, in canonical form.
    expect(publicKeyFrom({ ...good, use: 'sig', kid: 'phone', alg: 'ES256' })).toEqual({ kty: 'EC', crv: 'P-256', x: good.x, y: good.y });

    // A stored key is read back through the same check: one altered in the database no longer names an active device.
    const device = auth.enroll({ publicKey: good, label: 'iPhone', platform: 'iOS' });
    expect(auth.activeDeviceByKey(device.keyId)?.publicKey).toEqual({ kty: 'EC', crv: 'P-256', x: good.x, y: good.y });
    store.db.run('update auth_devices set public_key = ? where id = ?', [JSON.stringify({ ...good, y: flipped.toString('base64url') }), device.id]);
    expect(auth.activeDeviceByKey(device.keyId)).toBeNull();
  });

  test('the thumbprint is RFC 7638\'s', () => {
    // RFC 7638's members in order, hashed; checked against an independent computation.
    const key = { kty: 'EC' as const, crv: 'P-256' as const, x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0' };
    const expected = new Bun.CryptoHasher('sha256').update('{"crv":"P-256","kty":"EC","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"}').digest('base64url');
    expect(keyThumbprint(key)).toBe(expected);
  });

  test('a key enrolls once; a revoked key cannot enroll again', async () => {
    const auth = new Auth(open(newHome()));
    const { publicJwk } = await deviceKey();
    const device = auth.enroll({ publicKey: publicJwk, label: 'iPhone', platform: 'iOS' });
    expect(() => auth.enroll({ publicKey: publicJwk, label: 'iPhone again', platform: 'iOS' })).toThrow(AuthError);
    auth.revoke(device.id);
    expect(() => auth.enroll({ publicKey: publicJwk, label: 'iPhone', platform: 'iOS' })).toThrow(AuthError);
    expect(auth.activeDeviceByKey(device.keyId)).toBeNull();
  });
});

describe('sessions', () => {
  test('a session works for its audience until it expires, and is stored only as a hash', async () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const time = clock(auth);
    const device = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPad', platform: 'iPadOS' });
    const session = auth.issue(device.id, 'app');
    expect(session.token).toMatch(/^kss_[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(session.expiresAt) - time.now).toBe(LIFETIME.session);
    expect(auth.verify(session.token, 'app')?.device.id).toBe(device.id);
    expect(auth.device(device.id)?.lastUsedAt).toBe(new Date(time.now).toISOString());
    // Not the Workspace's, nor a ticket.
    expect(auth.verify(session.token, 'workspace')).toBeNull();
    expect(auth.redeem(session.token, 'app')).toBeNull();
    expect(databaseText(store.db.filename)).not.toContain(session.token);
    expect(databaseText(store.db.filename)).not.toContain(session.token.slice(4));
    time.advance(LIFETIME.session);
    expect(auth.verify(session.token, 'app')).toBeNull();
  });

  test('a session from another instance or for another audience is refused, even with its row copied in', async () => {
    const a = new Auth(open(newHome()));
    const bStore = open(newHome());
    const b = new Auth(bStore);
    expect(a.instanceId).not.toBe(b.instanceId);
    const { publicJwk } = await deviceKey();
    const onA = a.enroll({ publicKey: publicJwk, label: 'iPhone', platform: 'iOS' });
    const session = a.issue(onA.id, 'workspace');
    const ticket = a.issue(onA.id, 'workspace', 'ticket');
    // The same key enrolled on B, and A's session rows copied over as they are.
    const onB = b.enroll({ publicKey: publicJwk, label: 'iPhone', platform: 'iOS' });
    // @ts-expect-error reading A's private store for the test
    const rows = (a.store as Store).db.query<Record<string, unknown>, []>('select * from auth_sessions').all();
    for (const row of rows) {
      bStore.db.run('insert into auth_sessions (hash, device_id, instance_id, audience, kind, generation, created_at, expires_at) values (?,?,?,?,?,?,?,?)',
        [row.hash as string, onB.id, b.instanceId, row.audience as string, row.kind as string, 1, row.created_at as string, row.expires_at as number]);
    }
    expect(b.verify(session.token, 'workspace')).toBeNull();
    expect(b.redeem(ticket.token, 'workspace')).toBeNull();
    // A itself still takes them, but only for their own audience.
    expect(a.verify(session.token, 'app')).toBeNull();
    expect(a.redeem(ticket.token, 'app')).toBeNull();
    expect(a.verify(session.token, 'workspace')?.device.id).toBe(onA.id);
    expect(a.redeem(ticket.token, 'workspace')?.device.id).toBe(onA.id);
  });

  test('a ticket is used once: of concurrent redeemers on two connections, exactly one wins', async () => {
    const home = newHome();
    const first = new Auth(open(home));
    const second = new Auth(open(home));
    expect(second.instanceId).toBe(first.instanceId);
    const device = first.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'Mac', platform: 'macOS' });
    for (let round = 0; round < 20; round++) {
      const ticket = first.issue(device.id, 'workspace', 'ticket');
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => Promise.resolve().then(() => (index % 2 ? first : second).redeem(ticket.token, 'workspace'))));
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  test('a ticket expires after 30 seconds', async () => {
    const auth = new Auth(open(newHome()));
    const time = clock(auth);
    const device = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPhone', platform: 'iOS' });
    const ticket = auth.issue(device.id, 'workspace', 'ticket');
    time.advance(LIFETIME.ticket);
    expect(auth.redeem(ticket.token, 'workspace')).toBeNull();
  });

  test('revoking one device ends its sessions, survives a restart, and leaves the others working', async () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const phone = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPhone', platform: 'iOS' });
    const pad = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPad', platform: 'iPadOS' });
    const phoneApp = auth.issue(phone.id, 'app');
    const phoneWorkspace = auth.issue(phone.id, 'workspace');
    const padApp = auth.issue(pad.id, 'app');
    const ended: string[] = [];
    auth.onSessionsEnded((id) => ended.push(id));

    expect(auth.revoke(phone.id)).toBe(true);
    expect(auth.revoke(phone.id)).toBe(false);
    expect(ended).toEqual([phone.id]);
    expect(auth.verify(phoneApp.token, 'app')).toBeNull();
    expect(auth.verify(phoneWorkspace.token, 'workspace')).toBeNull();
    expect(auth.verify(padApp.token, 'app')?.device.id).toBe(pad.id);
    expect(() => auth.issue(phone.id, 'app')).toThrow(AuthError);

    store.close();
    const after = new Auth(open(home));
    const revoked = after.device(phone.id)!;
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.generation).toBe(phone.generation + 1);
    expect(after.activeDeviceByKey(phone.keyId)).toBeNull();
    expect(() => after.issue(phone.id, 'app')).toThrow(AuthError);
    expect(after.verify(phoneApp.token, 'app')).toBeNull();
    expect(after.verify(padApp.token, 'app')?.device.id).toBe(pad.id);
  });

  test('ending a device\'s sessions raises its generation: old sessions stop, new ones work', async () => {
    const auth = new Auth(open(newHome()));
    const device = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPhone', platform: 'iOS' });
    const before = auth.issue(device.id, 'app');
    auth.endSessions(device.id);
    expect(auth.verify(before.token, 'app')).toBeNull();
    const after = auth.issue(device.id, 'app');
    expect(auth.verify(after.token, 'app')?.device.generation).toBe(2);
  });
});

describe('challenges, replay and invitations', () => {
  test('a challenge is used once, for its own purpose and subject, within a minute', () => {
    const auth = new Auth(open(newHome()));
    const time = clock(auth);
    const one = auth.challenge('renew', 'device-1');
    expect(auth.consumeChallenge(one.nonce, 'enroll', 'device-1')).toBe(false);
    expect(auth.consumeChallenge(one.nonce, 'renew', 'device-1')).toBe(true);
    expect(auth.consumeChallenge(one.nonce, 'renew', 'device-1')).toBe(false);
    const other = auth.challenge('renew', 'device-1');
    expect(auth.consumeChallenge(other.nonce, 'renew', 'device-2')).toBe(false);
    // A failed attempt uses the nonce up too.
    expect(auth.consumeChallenge(other.nonce, 'renew', 'device-1')).toBe(false);
    const late = auth.challenge('renew');
    time.advance(LIFETIME.challenge);
    expect(auth.consumeChallenge(late.nonce, 'renew')).toBe(false);
  });

  test('at most MAX_PENDING challenges wait; the oldest go first', () => {
    const auth = new Auth(open(newHome()));
    const time = clock(auth);
    const nonces = Array.from({ length: MAX_PENDING + 5 }, () => { time.advance(1); return auth.challenge('renew').nonce; });
    // @ts-expect-error reading the private store for the test
    expect((auth.store as Store).db.query<{ n: number }, []>('select count(*) as n from auth_challenges').get()!.n).toBe(MAX_PENDING);
    expect(auth.consumeChallenge(nonces[0]!, 'renew')).toBe(false);
    expect(auth.consumeChallenge(nonces.at(-1)!, 'renew')).toBe(true);
  });

  test('a one-time identifier is accepted once, and still refused after a restart', () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const expires = Date.now() + 60_000;
    expect(auth.firstUse('jti-1', expires)).toBe(true);
    expect(auth.firstUse('jti-1', expires)).toBe(false);
    store.close();
    expect(new Auth(open(home)).firstUse('jti-1', expires)).toBe(false);
  });

  test('invitations last two minutes, are used once, are bound to their origin, and die on restart', () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const time = clock(auth);
    const origin = 'https://mac.example.ts.net:8800';
    const invite = auth.invite(origin);
    expect(invite.secret).toMatch(/^ksi_/);
    expect(Date.parse(invite.expiresAt) - time.now).toBe(LIFETIME.invitation);
    expect(auth.invitation(invite.secret, 'https://other.example:8800')).toBeNull();
    expect(auth.invitation(invite.secret, origin)?.id).toBe(invite.id);
    expect(databaseText(store.db.filename)).not.toContain(invite.secret);
    expect(auth.consumeInvitation(invite.secret, origin)).toBe(invite.id);
    expect(auth.consumeInvitation(invite.secret, origin)).toBeNull();

    const late = auth.invite(origin);
    time.advance(LIFETIME.invitation);
    expect(auth.invitation(late.secret, origin)).toBeNull();
    expect(auth.consumeInvitation(late.secret, origin)).toBeNull();

    const cancelled = auth.invite(origin);
    expect(auth.cancelInvitation(cancelled.id)).toBe(true);
    expect(auth.invitation(cancelled.secret, origin)).toBeNull();

    const pending = auth.invite(origin);
    store.close();
    expect(new Auth(open(home)).invitation(pending.secret, origin)).toBeNull();
  });
});

describe('credentials stay out of what clients, agents and logs see', () => {
  test('no device private key, session, ticket or invitation appears in state, events, logs, the Workspace or saved secrets', async () => {
    const logged: string[] = [];
    const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    for (const name of ['log', 'error', 'warn', 'info'] as const) console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      app = await createTestApp();
      const { privateJwk, publicJwk } = await deviceKey();
      const device = app.core.auth.enroll({ publicKey: publicJwk, label: 'iPhone', platform: 'iOS' });
      const issued = [
        app.core.auth.issue(device.id, 'app').token,
        app.core.auth.issue(device.id, 'workspace').token,
        app.core.auth.issue(device.id, 'workspace', 'ticket').token,
        app.core.auth.invite('https://mac.example.ts.net:8800').secret,
        app.core.auth.challenge('renew', device.id).nonce,
      ];
      const state = await (await app.api('GET', '/api/state')).text();
      const events = JSON.stringify(app.events);
      const home = app.core.config.home;
      const everything = [state, events, logged.join('\n'), folderText(app.core.workspace.root), folderText(join(home, 'secrets')), databaseText(join(home, 'kansei.db'))].join('\n');
      for (const value of issued) {
        expect(everything).not.toContain(value);
        expect(everything).not.toContain(value.replace(/^ks[a-z]_/, ''));
      }
      expect(everything).not.toContain(privateJwk.d!);
      // The backend's environment is the saved secrets; none of these are among them.
      expect(app.core.secrets.list()).toEqual([]);
    } finally {
      Object.assign(console, originals);
    }
  });

  test('copying the database file leaves the copy unable to use the sessions it holds without the bearer secret', async () => {
    const home = newHome();
    const store = open(home);
    const auth = new Auth(store);
    const device = auth.enroll({ publicKey: (await deviceKey()).publicJwk, label: 'iPhone', platform: 'iOS' });
    const session = auth.issue(device.id, 'app');
    store.db.exec('pragma wal_checkpoint(truncate)');
    const copy = newHome();
    copyFileSync(join(home, 'kansei.db'), join(copy, 'kansei.db'));
    const text = databaseText(join(copy, 'kansei.db'));
    expect(text).not.toContain(session.token);
    // The session's row is there, keyed by a hash only.
    expect(text).toContain(device.id);
  });
});
