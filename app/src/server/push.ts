import { createHash } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';
import { migrate, type Store } from './db.ts';
import type { Bus } from './events.ts';
import type { Agent, Message, Notice, PromptPart, PushDevice, PushResult, PushStatus } from './types.ts';

/**
 * Push notifications to the Kansei app on the owner's iPhone and iPad, for when the app is not open: an agent asks
 * something, a reply is finished, a reply failed.
 *
 * Kansei sends them itself, straight to Apple's push service (APNs), signed with an APNs key the owner makes in
 * their Apple Developer account and gives to Kansei on the Mac it runs on. There is no Kansei service in between.
 * A device registers the token APNs gave it (`POST /api/push/devices`); nothing is sent while the owner is using
 * Kansei on any device (see `seen`). The same news goes to every connected client as a `notify` event.
 */

/** A request that cannot be done, with the HTTP status that says why. */
export class PushError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type ApnsHost = 'sandbox' | 'production';
const HOSTS: Record<ApnsHost, string> = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };
const other = (host: ApnsHost): ApnsHost => (host === 'sandbox' ? 'production' : 'sandbox');

/** What APNs said to one notification: `reason` is its own word for a refusal, such as "BadDeviceToken". */
export interface ApnsReply { status: number; reason: string }
/** Delivers one notification to APNs. Tests swap in their own. */
export type ApnsTransport = (host: ApnsHost, token: string, headers: Record<string, string>, body: string) => Promise<ApnsReply>;

/** The owner counts as using Kansei for this long after a client last said so. Clients say so every 30 seconds. */
export const PRESENCE_MS = 75_000;
/** APNs accepts a provider token for an hour and refuses one renewed more often than every 20 minutes. */
const JWT_TTL_MS = 50 * 60_000;
const TIMEOUT_MS = 10_000;
/** The longest text a notification carries. */
const PREVIEW = 180;

interface KeyConfig { keyId: string; teamId: string; key: string }
interface DeviceRow { id: string; name: string; token: string; host: string; topic: string; tag: string; created_at: string; last_seen: string }
const base64url = (data: ArrayBuffer | Uint8Array | string) => Buffer.from(data as ArrayBuffer).toString('base64url');

const text = (value: unknown, what: string, max: number): string => {
  // eslint-disable-next-line no-control-regex
  const cleaned = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (!cleaned) throw new PushError(400, `${what} is required.`);
  return cleaned.slice(0, max);
};

/** Reads an APNs key as Apple hands it out (`AuthKey_XXXXXXXXXX.p8`, a PKCS#8 PEM), or throws a readable error. */
async function importKey(pem: string): Promise<CryptoKey> {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  try {
    if (!body) throw new Error('empty');
    return await crypto.subtle.importKey('pkcs8', Buffer.from(body, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  } catch {
    throw new PushError(400, 'That is not an APNs key. Choose the AuthKey_….p8 file from your Apple Developer account.');
  }
}

/** A reply or a question as one line of plain words: Markdown marks, code fences and line breaks taken out. */
export function previewOf(markdown: string): string {
  const plain = markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)[*_](\S[^*_\n]*?)[*_](?=\s|[.,;:!?)]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > PREVIEW ? `${plain.slice(0, PREVIEW - 1).trimEnd()}…` : plain;
}

/** What to tell the owner about a refusal from APNs. */
function explain(reply: ApnsReply): string {
  switch (reply.reason) {
    case 'InvalidProviderToken': return 'Apple did not accept the APNs key. Check the Key ID and Team ID, and that the key is for Apple Push Notifications.';
    case 'ExpiredProviderToken': return 'Apple says the signature is too old. Check this Mac\'s clock.';
    case 'TopicDisallowed': case 'DeviceTokenNotForTopic': return 'The APNs key belongs to another team or app than the Kansei app on this device.';
    case 'BadDeviceToken': case 'Unregistered': return 'Apple no longer knows this device. Open Kansei on it to register again.';
    case 'Unreachable': return 'Apple\'s push service could not be reached.';
    default: return `Apple answered ${reply.status}${reply.reason ? ` (${reply.reason})` : ''}.`;
  }
}

export class Push {
  /** Tests can stand in for APNs. */
  transport: ApnsTransport = (host, token, headers, body) => this.#post(host, token, headers, body);
  #sessions = new Map<ApnsHost, ClientHttp2Session>();
  #jwt: { for: string; token: string; at: number } | null = null;
  #seenAt = 0;
  /** How long the owner counts as here after a client said so. Tests shorten it. */
  presenceMs = PRESENCE_MS;
  /** By prompt id, what was asked while the owner was here: pushed once they are gone, if it is still open then. */
  #held = new Map<string, Notice>();
  #heldTimer: ReturnType<typeof setTimeout> | undefined;
  /** What went wrong the last time something was sent, for Settings. Null after a notification that arrived. */
  #lastError: string | null = null;

  constructor(private readonly store: Store, private readonly bus: Bus) {
    migrate(store.db, `
      create table if not exists push_devices (
        id text primary key, name text not null, token text not null unique, host text not null, topic text not null,
        tag text not null default '', created_at text not null, last_seen text not null);
    `);
  }

  // ─── Settings ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #key(): KeyConfig | null {
    try {
      const saved = JSON.parse(this.store.setting('apnsKey') ?? 'null') as Partial<KeyConfig> | null;
      return saved?.keyId && saved.teamId && saved.key ? { keyId: saved.keyId, teamId: saved.teamId, key: saved.key } : null;
    } catch { return null; }
  }

  /** Whether notifications carry the words of a reply. Without, they only name the agent. */
  get previews(): boolean { return this.store.setting('pushPreviews') !== 'off'; }

  status(): PushStatus {
    const key = this.#key();
    const devices = this.store.db.query<DeviceRow, []>('select * from push_devices order by name, created_at').all()
      .map((row): PushDevice => ({ id: row.id, name: row.name, lastSeen: row.last_seen }));
    return { key: key ? { keyId: key.keyId, teamId: key.teamId } : null, previews: this.previews, devices, lastError: this.#lastError };
  }

  #changed(): PushStatus {
    const status = this.status();
    this.bus.emit('push', status);
    return status;
  }

  update(input: Record<string, unknown>): PushStatus {
    if (input.previews !== undefined) {
      if (typeof input.previews !== 'boolean') throw new PushError(400, 'Previews must be on or off.');
      this.store.setSetting('pushPreviews', input.previews ? 'on' : 'off');
    }
    return this.#changed();
  }

  /**
   * Saves the APNs key: `{ keyId, teamId, key }`, where `key` is the text of the .p8 file. Apple is asked about it
   * first (with a notification to a device that does not exist), so a wrong Key ID or Team ID is refused here and
   * not found out when a notification fails to arrive.
   */
  async setKey(input: Record<string, unknown>): Promise<PushStatus> {
    const keyId = text(input.keyId, 'The Key ID', 20).toUpperCase();
    const teamId = text(input.teamId, 'The Team ID', 20).toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new PushError(400, 'The Key ID is ten letters and digits, as in AuthKey_ABCDE12345.p8.');
    if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new PushError(400, 'The Team ID is ten letters and digits. It is under Membership details in your Apple Developer account.');
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key) throw new PushError(400, 'Choose the AuthKey_….p8 file.');
    const config = { keyId, teamId, key };
    await importKey(key);
    const reply = await this.#send(config, 'sandbox', '0'.repeat(64), 'com.usekansei.kansei', { title: 'Kansei', body: 'Checking the key.', kind: 'test' });
    if (reply.status === 403) throw new PushError(400, explain(reply));
    this.store.setSetting('apnsKey', JSON.stringify(config));
    this.#lastError = null;
    return this.#changed();
  }

  removeKey(): PushStatus {
    this.store.db.run(`delete from settings where key = 'apnsKey'`);
    this.#jwt = null;
    this.#lastError = null;
    return this.#changed();
  }

  // ─── Devices ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A device registers for notifications, or says its token again (the app does at every launch):
   * `{ id, name, token, environment: "sandbox" | "production", topic, tag }`. `topic` is the app's bundle ID, and
   * `tag` is whatever the app wants back in each notification, to know which of its environments it came from.
   */
  register(input: Record<string, unknown>): PushStatus {
    const id = text(input.id, 'id', 100);
    const name = text(input.name, 'name', 80);
    const token = text(input.token, 'token', 200).toLowerCase();
    if (!/^[0-9a-f]{64,200}$/.test(token)) throw new PushError(400, 'The token must be the device token from APNs, in hex.');
    const host: ApnsHost = input.environment === 'production' ? 'production' : 'sandbox';
    const topic = text(input.topic, 'topic', 150);
    if (!/^[A-Za-z0-9.-]+$/.test(topic)) throw new PushError(400, 'The topic must be the app\'s bundle ID.');
    const tag = typeof input.tag === 'string' ? input.tag.slice(0, 100) : '';
    const now = new Date().toISOString();
    const { db } = this.store;
    db.transaction(() => {
      // A token belongs to one device: the same phone under a new id replaces its old entry.
      db.run('delete from push_devices where token = ? and id != ?', [token, id]);
      db.run(`insert into push_devices (id, name, token, host, topic, tag, created_at, last_seen) values (?,?,?,?,?,?,?,?)
        on conflict (id) do update set name = excluded.name, token = excluded.token, host = excluded.host, topic = excluded.topic,
          tag = excluded.tag, last_seen = excluded.last_seen`, [id, name, token, host, topic, tag, now, now]);
    })();
    return this.#changed();
  }

  unregister(id: string): PushStatus {
    this.store.db.run('delete from push_devices where id = ?', [id]);
    return this.#changed();
  }

  #devices(): DeviceRow[] {
    return this.store.db.query<DeviceRow, []>('select * from push_devices order by name, created_at').all();
  }

  // ─── When to notify ───────────────────────────────────────────────────────────────────────────────────────────────

  /** A client says the owner is using Kansei right now (its window is in front and was touched lately). */
  seen(): void { this.#seenAt = Date.now(); }

  /** True while the owner is using Kansei on some device: what happens shows there, so nothing is pushed. */
  get ownerPresent(): boolean { return Date.now() - this.#seenAt < this.presenceMs; }

  /**
   * An agent asks the owner something and waits. Called once for each prompt, when it opens. The notification never
   * says what is asked, whatever the previews setting: a command, a file's path or a secret's name has no place on a
   * lock screen. If the owner is here now but leaves without answering, their phone is told then.
   */
  asked(agent: Agent, messageId: string, part: Pick<PromptPart, 'id'>): void {
    const notice: Notice = { title: agent.name, body: 'Waiting for your decision', kind: 'question', agentId: agent.id, messageId, promptId: part.id };
    this.#notify(notice);
    if (!this.ownerPresent || !this.#key() || !this.#devices().length) return;
    this.#held.set(part.id, notice);
    this.#watchHeld();
  }

  /** A prompt was answered, dismissed, withdrawn or timed out: nothing more is said of it. */
  settled(promptId: string): void { this.#held.delete(promptId); }

  /** Nothing more is said of what an agent asked (its chat was cleared, or it was removed). */
  forget(agentId: string): void {
    for (const [promptId, notice] of this.#held) if (notice.agentId === agentId) this.#held.delete(promptId);
  }

  #watchHeld(): void {
    if (this.#heldTimer || !this.#held.size) return;
    this.#heldTimer = setTimeout(() => {
      this.#heldTimer = undefined;
      if (this.ownerPresent) { this.#watchHeld(); return; }
      // Prompts in one reply share a place on the phone (see `apns-collapse-id`), so they are told of together.
      const notices = new Map([...this.#held.values()].map((notice) => [notice.messageId, notice]));
      this.#held.clear();
      for (const notice of notices.values()) this.#push(notice);
    }, Math.max(0, this.#seenAt + this.presenceMs - Date.now()) + 10);
    this.#heldTimer.unref?.();
  }

  /** An agent's reply is finished, or failed. A turn the owner stopped is no news to them. */
  replied(agent: Agent, reply: Message): void {
    if (reply.status === 'error') {
      this.#notify({ title: agent.name, body: this.previews && reply.error ? `Reply failed: ${previewOf(reply.error)}` : 'Reply failed', kind: 'error', agentId: agent.id, messageId: reply.id });
    } else if (reply.status === 'done') {
      // A reply without words showed something instead (a card, a picture) or only changed the Workspace.
      const body = (this.previews && previewOf(reply.text)) || (reply.text ? 'New reply' : reply.parts.length ? 'Sent you something' : 'Finished');
      this.#notify({ title: agent.name, body, kind: 'reply', agentId: agent.id, messageId: reply.id });
    }
  }

  #notify(notice: Notice): void {
    // Every connected client hears of it too (the `notify` event): the Mac app, which is no APNs device, shows it as
    // a notification of its own while it is not in front.
    this.bus.emit('notify', notice);
    this.#push(notice);
  }

  #push(notice: Notice): void {
    const key = this.#key();
    if (!key || this.ownerPresent) return;
    const devices = this.#devices();
    if (!devices.length) return;
    void Promise.all(devices.map((device) => this.#deliver(key, device, notice))).then((results) => {
      const failed = results.find((result) => !result.ok);
      const next = failed ? failed.detail : null;
      if (next !== this.#lastError) { this.#lastError = next; this.#changed(); }
    });
  }

  /** Sends a notification that says it is a test, whoever is looking, and reports how each device took it. */
  async test(deviceId?: string): Promise<{ results: PushResult[]; status: PushStatus }> {
    const key = this.#key();
    if (!key) throw new PushError(409, 'Add the APNs key first, in Settings on the Mac Kansei runs on.');
    const devices = this.#devices().filter((device) => !deviceId || device.id === deviceId);
    if (!devices.length) throw new PushError(409, deviceId ? 'That device is no longer registered.' : 'No device has notifications turned on yet. Turn them on in Kansei on your iPhone or iPad.');
    const results = await Promise.all(devices.map((device) => this.#deliver(key, device, { title: 'Kansei', body: 'Notifications work.', kind: 'test' })));
    this.#lastError = results.find((result) => !result.ok)?.detail ?? null;
    return { results, status: this.#changed() };
  }

  // ─── Sending ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Sends to one device. A token APNs does not know on the host the app named is tried on the other one (a build
   * from Xcode and one from TestFlight use different hosts); a token neither knows belongs to an app that was
   * removed, so the device is forgotten.
   */
  async #deliver(key: KeyConfig, device: DeviceRow, notice: Notice): Promise<PushResult> {
    const named = device.host === 'production' ? 'production' : 'sandbox';
    let reply = await this.#send(key, named, device.token, device.topic, notice, device.tag);
    if (reply.status === 400 && reply.reason === 'BadDeviceToken') {
      const second = await this.#send(key, other(named), device.token, device.topic, notice, device.tag);
      if (second.status === 200) this.store.db.run('update push_devices set host = ? where id = ?', [other(named), device.id]);
      if (second.status === 200 || second.reason !== 'BadDeviceToken') reply = second;
    }
    const gone = reply.status === 410 || (reply.status === 400 && reply.reason === 'BadDeviceToken');
    if (gone) { this.store.db.run('delete from push_devices where id = ? and token = ?', [device.id, device.token]); this.#changed(); }
    return { device: device.name, ok: reply.status === 200, detail: reply.status === 200 ? 'Sent.' : explain(reply) };
  }

  async #send(key: KeyConfig, host: ApnsHost, token: string, topic: string, notice: Notice, tag = ''): Promise<ApnsReply> {
    const payload = {
      // One conversation per agent in Notification Centre.
      aps: { alert: { title: notice.title, body: notice.body }, sound: 'default', ...(notice.agentId ? { 'thread-id': notice.agentId } : {}) },
      kansei: { kind: notice.kind, ...(tag ? { env: tag } : {}), ...(notice.agentId ? { agent: notice.agentId } : {}), ...(notice.messageId ? { message: notice.messageId } : {}) },
    };
    try {
      return await this.transport(host, token, {
        authorization: `bearer ${await this.#providerToken(key)}`,
        'apns-topic': topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // Undelivered after an hour (the phone was off), it is old news.
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
        // A reply takes the place of the question asked in it, which is settled by then.
        ...(notice.messageId ? { 'apns-collapse-id': notice.messageId } : {}),
        'content-type': 'application/json',
      }, JSON.stringify(payload));
    } catch (error) {
      if (error instanceof PushError) throw error;
      return { status: 0, reason: 'Unreachable' };
    }
  }

  /** The signed token APNs asks of a provider, kept for most of the hour it is good for. */
  async #providerToken(key: KeyConfig): Promise<string> {
    const fingerprint = createHash('sha256').update(`${key.keyId}:${key.teamId}:${key.key}`).digest('hex');
    if (this.#jwt && this.#jwt.for === fingerprint && Date.now() - this.#jwt.at < JWT_TTL_MS) return this.#jwt.token;
    const signer = await importKey(key.key);
    const head = `${base64url(JSON.stringify({ alg: 'ES256', kid: key.keyId }))}.${base64url(JSON.stringify({ iss: key.teamId, iat: Math.floor(Date.now() / 1000) }))}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, Buffer.from(head));
    const token = `${head}.${base64url(signature)}`;
    this.#jwt = { for: fingerprint, token, at: Date.now() };
    return token;
  }

  /** APNs speaks HTTP/2 only, which Bun's fetch does not; one connection per host is kept open between notifications. */
  #post(host: ApnsHost, token: string, headers: Record<string, string>, body: string): Promise<ApnsReply> {
    return new Promise((resolve, reject) => {
      let session = this.#sessions.get(host);
      if (!session || session.closed || session.destroyed) {
        session = connect(HOSTS[host]);
        const opened = session;
        const drop = () => { if (this.#sessions.get(host) === opened) this.#sessions.delete(host); };
        session.on('error', drop);
        session.on('close', drop);
        session.on('goaway', () => { drop(); opened.close(); });
        // An idle connection must not keep Kansei from stopping.
        session.unref();
        this.#sessions.set(host, session);
      }
      const used = session;
      const request = used.request({ ':method': 'POST', ':path': `/3/device/${token}`, ...headers });
      let status = 0;
      let answer = '';
      // A connection that fails takes its requests with it, and the next notification opens a new one.
      const fail = (error: unknown) => {
        used.off('error', fail);
        if (this.#sessions.get(host) === used) this.#sessions.delete(host);
        used.destroy();
        reject(error instanceof Error ? error : new Error('APNs did not answer.'));
      };
      request.setTimeout(TIMEOUT_MS, () => { request.close(); fail(new Error('APNs did not answer in time.')); });
      request.on('response', (head) => { status = Number(head[':status']); });
      request.on('data', (chunk: Buffer) => { answer += chunk.toString(); });
      request.on('end', () => {
        used.off('error', fail);
        let reason = '';
        try { reason = answer ? String((JSON.parse(answer) as { reason?: unknown }).reason ?? '') : ''; } catch { /* no reason given */ }
        resolve({ status, reason });
      });
      request.on('error', fail);
      used.on('error', fail);
      request.end(body);
    });
  }

  stop(): void {
    clearTimeout(this.#heldTimer);
    this.#held.clear();
    for (const session of this.#sessions.values()) session.destroy();
    this.#sessions.clear();
  }
}
