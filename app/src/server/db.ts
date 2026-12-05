import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HELD_NOTICE } from './prompt-rules.ts';
import { mapStrings } from './secrets.ts';
import type { Activity, Agent, AgentConfig, AgentKind, Attachment, ContextUse, Message, MessageRole, MessageStatus, PlacedPart, Quote, SecretInfo } from './types.ts';

/** Why a message of the owner's was not delivered, when Kansei stopped before the agent had it. */
const NOT_PICKED_UP = 'Not delivered: Kansei stopped before the agent picked this up.';
const NOT_CONFIRMED = 'Not delivered: Kansei stopped before the agent confirmed reading this.';

/** How the id of the prompt that asks the owner to let held replies through begins. */
export { HELD_NOTICE };

const COLORS = ['#c2410c', '#0f766e', '#6d28d9', '#b45309', '#be185d', '#1d4ed8', '#4d7c0f', '#0e7490'];

interface AgentRow { id: string; name: string; kind: string; config: string; color: string; token: string; session_id: string | null; context: string | null; system_hash: string | null; position: number; created_at: string }
interface MessageRow { id: string; seq: number; agent_id: string; role: string; from_agent_id: string | null; text: string; quote: string | null; activity: string; parts: string; status: string; error: string | null; commit_hash: string | null; created_at: string }

const toAgent = (r: AgentRow): Agent => ({
  id: r.id, name: r.name, kind: r.kind as AgentKind, config: JSON.parse(r.config) as AgentConfig, color: r.color,
  token: r.token, sessionId: r.session_id, context: r.context ? JSON.parse(r.context) as ContextUse : null, systemHash: r.system_hash,
  position: r.position, createdAt: r.created_at,
});
interface AttachmentRow { id: string; agent_id: string; message_id: string | null; name: string; type: string; size: number; removed: number; created_at: string }
/** An attachment with where it belongs: the chat it was uploaded to and, once sent, its message. */
export interface StoredAttachment extends Attachment { agentId: string; messageId: string | null; createdAt: string }

const toAttachment = (r: AttachmentRow): StoredAttachment => ({
  id: r.id, name: r.name, type: r.type, size: r.size, ...(r.removed ? { removed: true } : {}), agentId: r.agent_id, messageId: r.message_id, createdAt: r.created_at,
});
/** An attachment as a message carries it: without where it is stored. */
const sent = ({ agentId: _agent, messageId: _message, createdAt: _created, ...attachment }: StoredAttachment): Attachment => attachment;

/** A message as the chat's search reads it: only what is needed to look for words in it. */
export interface SearchRow { id: string; seq: number; text: string; parts: PlacedPart[]; files: string[] }
const toMessage = (r: MessageRow, attachments: Attachment[] = []): Message => ({
  id: r.id, seq: r.seq, agentId: r.agent_id, role: r.role as MessageRole, fromAgentId: r.from_agent_id, text: r.text, attachments,
  quote: r.quote ? JSON.parse(r.quote) as Quote : null,
  activity: JSON.parse(r.activity) as Activity[], parts: JSON.parse(r.parts) as PlacedPart[], status: r.status as MessageStatus, error: r.error, commit: r.commit_hash,
  createdAt: r.created_at,
});

/** The tables as this build has them. Columns added later need a default (or to allow null), so older rows get one. */
const SCHEMA = `
  create table if not exists agents (
    id text primary key, name text not null, kind text not null, config text not null default '{}',
    color text not null, token text not null unique, session_id text, context text, system_hash text, position integer not null, created_at text not null);
  create table if not exists messages (
    seq integer primary key autoincrement, id text not null unique, agent_id text not null, role text not null,
    from_agent_id text, text text not null default '', quote text, activity text not null default '[]', parts text not null default '[]',
    status text not null default 'done', error text, commit_hash text, created_at text not null, held integer not null default 0);
  create index if not exists messages_thread on messages (agent_id, seq);
  create table if not exists settings (key text primary key, value text not null);
  create table if not exists attachments (
    id text primary key, agent_id text not null, message_id text, position integer not null default 0, name text not null,
    type text not null, size integer not null, removed integer not null default 0, created_at text not null);
  create index if not exists attachments_message on attachments (message_id);
  create table if not exists secrets (name text primary key, description text, saved_by text, updated_at text not null, shared integer not null default 0);
`;

interface ColumnInfo { name: string; type: string; notnull: number; dflt_value: string | null }
const columnsOf = (db: Database, table: string) => db.query<ColumnInfo, []>(`pragma table_info(${table})`).all();

/**
 * Brings `db` up to `schema` (its "create table if not exists" statements): makes the tables it lacks, then adds every
 * column a table made by an older build is missing, with the type, not-null and default `schema` gives it. The
 * columns are compared with the same tables made fresh in memory, so a column added to `schema` later is migrated
 * without anyone having to remember to. Running it again changes nothing.
 */
export function migrate(db: Database, schema: string): void {
  db.exec(schema);
  const fresh = new Database(':memory:');
  try {
    fresh.exec(schema);
    const tables = fresh.query<{ name: string }, []>(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).all();
    for (const { name: table } of tables) {
      const have = new Set(columnsOf(db, table).map((column) => column.name));
      for (const column of columnsOf(fresh, table)) {
        if (have.has(column.name)) continue;
        const notNull = column.notnull ? ' not null' : '';
        const fallback = column.dflt_value === null ? '' : ` default ${column.dflt_value}`;
        db.exec(`alter table ${table} add column ${column.name} ${column.type}${notNull}${fallback}`);
      }
    }
  } finally {
    fresh.close();
  }
}

export class Store {
  readonly db: Database;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'kansei.db');
    this.db = new Database(file, { create: true });
    // The database holds API keys, so keep it readable by the owner only.
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    this.db.exec('pragma journal_mode = wal');
    // A database made by an older build gets the tables and columns it lacks.
    migrate(this.db, SCHEMA);
    // A new session that was still writing its handoff notes when the app stopped: the old session is over all the same.
    this.db.run(`update agents set session_id = null, context = null, system_hash = null
      where id in (select agent_id from messages where role = 'session' and status = 'streaming')`);
    // A reply left streaming means the app stopped mid-turn.
    this.db.run(`update messages set status = 'error', error = 'Kansei stopped before this reply finished.' where status = 'streaming'`);
    // The queue of messages waiting for a turn is not kept across a restart, so those were never picked up. A message
    // handed to a running turn that the agent had not confirmed reading may never have reached it either. Neither
    // counts as delivered: the owner is offered to send it again (see `canResend`).
    this.db.run(`update messages set status = 'error', error = ? where status = 'queued' and role = 'user'`, [NOT_PICKED_UP]);
    // A reply held for the owner (see `held` in runs.ts) goes on waiting for them.
    this.db.run(`update messages set status = 'done', error = ? where status = 'queued' and held = 0`, [NOT_PICKED_UP]);
    this.db.run(`update messages set status = 'error', error = ? where status = 'unread'`, [NOT_CONFIRMED]);
    // Nobody is waiting for an answer to a prompt any more after a restart, except Kansei itself, for replies still held.
    const holding = new Set(this.heldMessages().map(({ agentId }) => agentId));
    for (const row of this.db.query<{ id: string; agent_id: string; parts: string }, []>(`select id, agent_id, parts from messages where parts like '%"state":"open"%' and agent_id not in (select id from agents where kind = 'mcp')`).all()) {
      const parts = (JSON.parse(row.parts) as PlacedPart[]).map((part) => (part.type === 'prompt' && part.state === 'open' && !(part.id.startsWith(HELD_NOTICE) && holding.has(row.agent_id)) ? { ...part, state: 'expired' as const } : part));
      this.db.run('update messages set parts = ? where id = ?', [JSON.stringify(parts), row.id]);
    }
  }

  // Agents
  agents(): Agent[] {
    return this.db.query<AgentRow, []>('select * from agents order by position, created_at').all().map(toAgent);
  }
  agent(id: string): Agent | null {
    const row = this.db.query<AgentRow, [string]>('select * from agents where id = ?').get(id);
    return row ? toAgent(row) : null;
  }
  agentByToken(token: string): Agent | null {
    const row = this.db.query<AgentRow, [string]>('select * from agents where token = ?').get(token);
    return row ? toAgent(row) : null;
  }
  /** Finds an agent by id or by name, ignoring case. */
  findAgent(ref: string): Agent | null {
    const needle = ref.trim().toLowerCase();
    return this.agents().find((a) => a.id === ref || a.name.toLowerCase() === needle) ?? null;
  }
  createAgent(input: { name: string; kind: AgentKind; config: AgentConfig }): Agent {
    const count = this.db.query<{ n: number }, []>('select count(*) as n from agents').get()?.n ?? 0;
    const max = this.db.query<{ p: number | null }, []>('select max(position) as p from agents').get()?.p ?? -1;
    const agent: Agent = {
      id: randomUUID(), name: input.name, kind: input.kind, config: input.config, color: COLORS[count % COLORS.length]!,
      token: randomBytes(24).toString('hex'), sessionId: null, context: null, systemHash: null, position: max + 1, createdAt: new Date().toISOString(),
    };
    this.db.run('insert into agents (id, name, kind, config, color, token, session_id, position, created_at) values (?,?,?,?,?,?,?,?,?)',
      [agent.id, agent.name, agent.kind, JSON.stringify(agent.config), agent.color, agent.token, null, agent.position, agent.createdAt]);
    return agent;
  }
  updateAgent(id: string, patch: { name?: string; config?: AgentConfig; sessionId?: string | null; context?: ContextUse | null; systemHash?: string | null }): Agent | null {
    const current = this.agent(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db.run('update agents set name = ?, config = ?, session_id = ?, context = ?, system_hash = ? where id = ?',
      [next.name, JSON.stringify(next.config), next.sessionId ?? null, next.context ? JSON.stringify(next.context) : null, next.systemHash ?? null, id]);
    return this.agent(id);
  }
  /** Puts the agents in the given order. Ids it does not know are ignored; agents it leaves out keep their order after the rest. */
  reorderAgents(ids: string[]): void {
    const current = this.agents().map((agent) => agent.id);
    const known = new Set(current);
    const listed = [...new Set(ids)].filter((id) => known.has(id));
    const order = [...listed, ...current.filter((id) => !listed.includes(id))];
    this.db.transaction(() => { for (const [position, id] of order.entries()) this.db.run('update agents set position = ? where id = ?', [position, id]); })();
  }
  deleteAgent(id: string): void {
    this.db.run('delete from messages where agent_id = ?', [id]);
    this.db.run('delete from attachments where agent_id = ?', [id]);
    this.db.run('delete from agents where id = ?', [id]);
    if (this.setting('leadAgentId') === id) this.db.run(`delete from settings where key = 'leadAgentId'`);
    this.db.run('delete from settings where key = ?', [`mcpClient:${id}`]);
  }

  // Settings
  setting(key: string): string | null {
    return this.db.query<{ value: string }, [string]>('select value from settings where key = ?').get(key)?.value ?? null;
  }
  setSetting(key: string, value: string): void {
    this.db.run('insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value', [key, value]);
  }
  leadAgentId(): string | null {
    const id = this.setting('leadAgentId');
    return id && this.agent(id) ? id : null;
  }

  // Messages
  /**
   * The newest messages of a chat, oldest first: at most `limit` of them, and with `before` only those older than
   * that message (by its `seq`), which is how the chat pages back through its history.
   */
  messages(agentId: string, limit = 500, before?: number): Message[] {
    const rows = this.db.query<MessageRow, [string, number, number]>(
      'select * from (select * from messages where agent_id = ? and seq < ? order by seq desc limit ?) order by seq',
    ).all(agentId, before ?? Number.MAX_SAFE_INTEGER, limit);
    return this.#withAttachments(rows);
  }
  /** Every message of a chat from `seq` on, oldest first. */
  messagesSince(agentId: string, seq: number): Message[] {
    return this.#withAttachments(this.db.query<MessageRow, [string, number]>('select * from messages where agent_id = ? and seq >= ? order by seq').all(agentId, seq));
  }
  /** Whether the chat has messages older than `seq`. */
  hasEarlier(agentId: string, seq: number): boolean {
    return Boolean(this.db.query<{ seq: number }, [string, number]>('select seq from messages where agent_id = ? and seq < ? limit 1').get(agentId, seq));
  }
  #withAttachments(rows: MessageRow[]): Message[] {
    if (!rows.length) return [];
    const files = new Map<string, Attachment[]>();
    const attached = this.db.query<AttachmentRow, [string, number, number]>(
      `select a.* from attachments a join messages m on m.id = a.message_id where m.agent_id = ? and m.seq between ? and ? order by a.position`,
    ).all(rows[0]!.agent_id, rows[0]!.seq, rows.at(-1)!.seq);
    for (const row of attached) files.set(row.message_id!, [...(files.get(row.message_id!) ?? []), sent(toAttachment(row))]);
    return rows.map((row) => toMessage(row, files.get(row.id)));
  }
  message(id: string): Message | null {
    const row = this.db.query<MessageRow, [string]>('select * from messages where id = ?').get(id);
    if (!row) return null;
    const attachments = this.db.query<AttachmentRow, [string]>('select * from attachments where message_id = ? order by position').all(id)
      .map((attachment) => sent(toAttachment(attachment)));
    return toMessage(row, attachments);
  }
  /**
   * Where the agent's current session began: the newest "session" mark of the chat, or of the part of it before
   * `before` (a message's `seq`). Null while the chat has had one session only.
   */
  sessionStart(agentId: string, before?: number): Message | null {
    const row = this.db.query<MessageRow, [string, number]>(`select * from messages where agent_id = ? and role = 'session' and seq < ? order by seq desc limit 1`)
      .get(agentId, before ?? Number.MAX_SAFE_INTEGER);
    return row ? toMessage(row) : null;
  }
  /** Every message of a chat as its search reads it, newest first. */
  searchRows(agentId: string): SearchRow[] {
    const files = new Map<string, string[]>();
    for (const row of this.db.query<{ message_id: string; name: string }, [string]>('select message_id, name from attachments where agent_id = ? and message_id is not null').all(agentId)) {
      files.set(row.message_id, [...(files.get(row.message_id) ?? []), row.name]);
    }
    return this.db.query<{ id: string; seq: number; text: string; parts: string }, [string]>(
      `select id, seq, text, parts from messages where agent_id = ? and status != 'streaming' order by seq desc`,
    ).all(agentId).map((row) => ({ id: row.id, seq: row.seq, text: row.text, parts: JSON.parse(row.parts) as PlacedPart[], files: files.get(row.id) ?? [] }));
  }
  /** `attachments` are ids of files already uploaded to this chat; they become part of the message. */
  addMessage(input: { agentId: string; role: MessageRole; text?: string; fromAgentId?: string | null; status?: MessageStatus; attachments?: string[]; parts?: PlacedPart[]; quote?: Quote | null; held?: boolean }): Message {
    const id = randomUUID();
    this.db.run('insert into messages (id, agent_id, role, from_agent_id, text, quote, parts, status, held, created_at) values (?,?,?,?,?,?,?,?,?,?)',
      [id, input.agentId, input.role, input.fromAgentId ?? null, input.text ?? '', input.quote ? JSON.stringify(input.quote) : null, JSON.stringify(input.parts ?? []), input.status ?? 'done', input.held ? 1 : 0, new Date().toISOString()]);
    // Keep the order the owner attached them in, whichever upload finished first.
    for (const [position, attachment] of (input.attachments ?? []).entries()) {
      this.db.run('update attachments set message_id = ?, position = ? where id = ? and agent_id = ? and message_id is null', [id, position, attachment, input.agentId]);
    }
    return this.message(id)!;
  }
  /**
   * Moves the messages of a chat that the agent has yet to read (queued for a turn, or handed to the running one and
   * not read yet) below everything else in it, keeping their own order, and returns them. The chat then reads in the
   * order things happened: a reply, then what the agent has yet to read.
   */
  requeue(agentId: string): Message[] {
    const ids = this.db.query<{ id: string }, [string]>(`select id from messages where agent_id = ? and status in ('queued', 'unread') order by seq`).all(agentId);
    for (const { id } of ids) this.moveDown(id);
    return ids.flatMap(({ id }) => this.message(id) ?? []);
  }
  /** Moves a message below everything else, in every chat. Returns it as it is now. */
  moveDown(id: string): Message | null {
    this.db.run('update messages set seq = (select max(seq) + 1 from messages) where id = ?', [id]);
    return this.message(id);
  }
  updateMessage(id: string, patch: Partial<Pick<Message, 'text' | 'activity' | 'parts' | 'status' | 'error' | 'commit'>>): Message | null {
    const current = this.message(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db.run('update messages set text = ?, activity = ?, parts = ?, status = ?, error = ?, commit_hash = ? where id = ?',
      [next.text, JSON.stringify(next.activity), JSON.stringify(next.parts), next.status, next.error, next.commit, id]);
    return this.message(id);
  }
  /**
   * Replaces `value` with `replacement` wherever a saved chat holds it: text, quotes, steps, parts and errors.
   * Returns the messages that changed. A reply still being written is left alone; its turn hides the value when it ends.
   */
  scrubMessages(value: string, replacement: string): Message[] {
    // Inside the JSON columns the value is stored escaped.
    const escaped = JSON.stringify(value).slice(1, -1);
    const rows = this.db.query<MessageRow, [string, string, string, string, string]>(
      `select * from messages where status != 'streaming' and (instr(text, ?) > 0 or instr(coalesce(error, ''), ?) > 0
        or instr(coalesce(quote, ''), ?) > 0 or instr(activity, ?) > 0 or instr(parts, ?) > 0)`,
    ).all(value, value, escaped, escaped, escaped);
    const swap = (text: string) => text.split(value).join(replacement);
    return rows.map((row) => {
      const message = mapStrings({ text: row.text, error: row.error, quote: row.quote ? JSON.parse(row.quote) as Quote : null, activity: JSON.parse(row.activity) as Activity[], parts: JSON.parse(row.parts) as PlacedPart[] }, swap);
      this.db.run('update messages set text = ?, error = ?, quote = ?, activity = ?, parts = ? where id = ?',
        [message.text, message.error, message.quote ? JSON.stringify(message.quote) : null, JSON.stringify(message.activity), JSON.stringify(message.parts), row.id]);
      return this.message(row.id)!;
    });
  }
  deleteMessage(id: string): void {
    this.db.run('delete from messages where id = ?', [id]);
  }
  clearMessages(agentId: string): void {
    this.db.run('delete from messages where agent_id = ?', [agentId]);
    this.db.run('delete from attachments where agent_id = ?', [agentId]);
  }
  /** Messages from the owner that an externally connected agent has not picked up yet. */
  waitingMessages(agentId: string): Message[] {
    return this.db.query<MessageRow, [string]>(`select * from messages where agent_id = ? and status = 'waiting' order by seq`)
      .all(agentId).map((row) => this.message(row.id)!);
  }

  /** Replies held for the owner that their agent has not picked up, in order, and the chats they wait in. */
  heldMessages(): { id: string; agentId: string }[] {
    return this.db.query<{ id: string; agentId: string }, []>(`select id, agent_id as agentId from messages where held = 1 and status = 'queued' order by seq`).all();
  }
  /** Whether a prompt anywhere in a chat is still open, however much was said since. */
  hasOpenPrompt(agentId: string): boolean {
    return this.db.query<{ parts: string }, [string]>(`select parts from messages where agent_id = ? and parts like '%"state":"open"%'`).all(agentId)
      .some((row) => (JSON.parse(row.parts) as PlacedPart[]).some((part) => part.type === 'prompt' && part.state === 'open'));
  }
  /** The open prompt in a chat that asks the owner to let held replies through. */
  heldNotice(agentId: string): { messageId: string; partId: string } | null {
    const rows = this.db.query<{ id: string; parts: string }, [string, string]>('select id, parts from messages where agent_id = ? and parts like ? order by seq desc').all(agentId, `%"id":"${HELD_NOTICE}%`);
    for (const row of rows) {
      const part = (JSON.parse(row.parts) as PlacedPart[]).find((each) => each.type === 'prompt' && each.state === 'open' && each.id.startsWith(HELD_NOTICE));
      if (part) return { messageId: row.id, partId: part.id };
    }
    return null;
  }

  // Attachments
  /** `messageId` is set for a file an agent shows, which belongs to its reply straight away. */
  addAttachment(input: Attachment & { agentId: string; messageId?: string }): StoredAttachment {
    this.db.run('insert into attachments (id, agent_id, message_id, name, type, size, created_at) values (?,?,?,?,?,?,?)',
      [input.id, input.agentId, input.messageId ?? null, input.name, input.type, input.size, new Date().toISOString()]);
    return this.attachment(input.id)!;
  }
  attachment(id: string): StoredAttachment | null {
    const row = this.db.query<AttachmentRow, [string]>('select * from attachments where id = ?').get(id);
    return row ? toAttachment(row) : null;
  }
  /** The files that belong to one message. */
  attachmentsOf(messageId: string): StoredAttachment[] {
    return this.db.query<AttachmentRow, [string]>('select * from attachments where message_id = ? order by position').all(messageId).map(toAttachment);
  }
  /** Unties a message's files from it, so they can be sent again with another message. Returns them. */
  releaseAttachments(messageId: string): StoredAttachment[] {
    const files = this.attachmentsOf(messageId);
    this.db.run('update attachments set message_id = null, position = 0, created_at = ? where message_id = ?', [new Date().toISOString(), messageId]);
    return files.map((file) => ({ ...file, messageId: null }));
  }
  deleteAttachment(id: string): void {
    this.db.run('delete from attachments where id = ?', [id]);
  }
  /** Files sent or shown before `before` (an ISO time) that are still on disk. */
  sentAttachments(before: string): StoredAttachment[] {
    return this.db.query<AttachmentRow, [string]>('select * from attachments where message_id is not null and removed = 0 and created_at < ?').all(before).map(toAttachment);
  }
  /**
   * Notes that an attachment's file was deleted. Its record stays, so the chat still names it; a picture or file
   * an agent showed is a copy inside the reply, which is marked too. Returns the message that changed, if any.
   */
  markRemoved(attachment: StoredAttachment): Message | null {
    this.db.run('update attachments set removed = 1 where id = ?', [attachment.id]);
    if (!attachment.messageId) return null;
    const row = this.db.query<{ parts: string }, [string]>('select parts from messages where id = ?').get(attachment.messageId);
    if (row?.parts.includes(attachment.id)) {
      const mark = (file: Attachment) => (file.id === attachment.id ? { ...file, removed: true } : file);
      const parts = (JSON.parse(row.parts) as PlacedPart[]).map((part) => (
        part.type === 'media' ? { ...part, file: mark(part.file) } : part.type === 'card' && part.image ? { ...part, image: mark(part.image) } : part
      ));
      this.db.run('update messages set parts = ? where id = ?', [JSON.stringify(parts), attachment.messageId]);
    }
    return this.message(attachment.messageId);
  }
  /** How many messages and files each chat holds, and the size of the files still on disk. */
  chatSizes(): { agentId: string; messages: number; files: number; bytes: number }[] {
    return this.db.query<{ agentId: string; messages: number; files: number; bytes: number }, []>(`
      select a.id as agentId, (select count(*) from messages m where m.agent_id = a.id) as messages,
        (select count(*) from attachments f where f.agent_id = a.id and f.removed = 0) as files,
        (select coalesce(sum(f.size), 0) from attachments f where f.agent_id = a.id and f.removed = 0) as bytes
      from agents a order by bytes desc, messages desc`).all();
  }
  /** The size of the database on disk, with what is still waiting in its write-ahead log. */
  databaseBytes(): number {
    const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
    return size(this.db.filename) + size(`${this.db.filename}-wal`);
  }
  /** Files uploaded before `before` (an ISO time) that were never sent with a message. */
  unsentAttachments(before: string): StoredAttachment[] {
    return this.db.query<AttachmentRow, [string]>('select * from attachments where message_id is null and created_at < ?').all(before).map(toAttachment);
  }

  // Secrets: only their names and notes. The values are files, see secrets.ts.
  secrets(): SecretInfo[] {
    return this.db.query<{ name: string; description: string | null; saved_by: string | null; updated_at: string; shared: number }, []>('select * from secrets order by name').all()
      .map((row) => ({ name: row.name, description: row.description, savedBy: row.saved_by, shared: row.shared === 1, updatedAt: row.updated_at }));
  }
  saveSecret(input: { name: string; description: string | null; savedBy: string | null; shared: boolean }): SecretInfo {
    const updatedAt = new Date().toISOString();
    this.db.run(`insert into secrets (name, description, saved_by, updated_at, shared) values (?,?,?,?,?)
      on conflict (name) do update set description = coalesce(excluded.description, secrets.description), saved_by = excluded.saved_by,
        updated_at = excluded.updated_at, shared = excluded.shared`,
      [input.name, input.description, input.savedBy, updatedAt, input.shared ? 1 : 0]);
    return this.secrets().find((secret) => secret.name === input.name)!;
  }
  deleteSecret(name: string): void {
    this.db.run('delete from secrets where name = ?', [name]);
  }

  close(): void { this.db.close(); }
}
