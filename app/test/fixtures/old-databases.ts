/**
 * Data folders as older builds of Kansei left them: each one's tables exactly as that build made them (copied from
 * its db.ts), with a synthetic chat that has files attached. Tests open them with today's server to check that an
 * update keeps every chat readable.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageRole } from '../../src/server/types.ts';

export interface OldBuild {
  /** The commit or tag that made databases like this. */
  build: string;
  schema: string;
  /** Saves one message the way that build did. */
  insertMessage(db: Database, row: { id: string; agentId: string; role: string; text: string; createdAt: string }): void;
  /** Saves one attachment the way that build did, or null when the build had no attachments. */
  insertAttachment: ((db: Database, row: { id: string; agentId: string; messageId: string; position: number; name: string; type: string; size: number; createdAt: string }) => void) | null;
}

const AGENTS_V1 = `create table if not exists agents (
  id text primary key, name text not null, kind text not null, config text not null default '{}',
  color text not null, token text not null unique, session_id text, position integer not null, created_at text not null);`;
const MESSAGES_V1 = `create table if not exists messages (
  seq integer primary key autoincrement, id text not null unique, agent_id text not null, role text not null,
  from_agent_id text, text text not null default '', activity text not null default '[]',
  status text not null default 'done', error text, commit_hash text, created_at text not null);`;
const SETTINGS = 'create table if not exists settings (key text primary key, value text not null);';

const insertMessageV1: OldBuild['insertMessage'] = (db, row) => {
  db.run('insert into messages (id, agent_id, role, from_agent_id, text, status, created_at) values (?,?,?,?,?,?,?)',
    [row.id, row.agentId, row.role, null, row.text, 'done', row.createdAt]);
};

/** The first build of the restarted app (e4ede8f): no attachments yet. */
export const FIRST: OldBuild = {
  build: 'e4ede8f',
  schema: `${AGENTS_V1}\n${MESSAGES_V1}\n${SETTINGS}`,
  insertMessage: insertMessageV1,
  insertAttachment: null,
};

/** The build that added attachments (e5602c4), before they had an order (`position`, added in 9b24016). */
export const FIRST_ATTACHMENTS: OldBuild = {
  build: 'e5602c4',
  schema: `pragma journal_mode = wal;
${AGENTS_V1}
${MESSAGES_V1}
create index if not exists messages_thread on messages (agent_id, seq);
${SETTINGS}
create table if not exists attachments (
  id text primary key, agent_id text not null, message_id text, name text not null, type text not null,
  size integer not null, created_at text not null);
create index if not exists attachments_message on attachments (message_id);`,
  insertMessage: insertMessageV1,
  // That build attached files as they were sent, in upload order, and had nowhere to keep `position`.
  insertAttachment: (db, row) => {
    db.run('insert into attachments (id, agent_id, message_id, name, type, size, created_at) values (?,?,?,?,?,?,?)',
      [row.id, row.agentId, row.messageId, row.name, row.type, row.size, row.createdAt]);
  },
};

/** Released v0.2.0. */
export const V0_2_0: OldBuild = {
  build: 'v0.2.0',
  schema: `pragma journal_mode = wal;
create table if not exists agents (
  id text primary key, name text not null, kind text not null, config text not null default '{}',
  color text not null, token text not null unique, session_id text, context text, system_hash text, position integer not null, created_at text not null);
create table if not exists messages (
  seq integer primary key autoincrement, id text not null unique, agent_id text not null, role text not null,
  from_agent_id text, text text not null default '', quote text, activity text not null default '[]', parts text not null default '[]',
  status text not null default 'done', error text, commit_hash text, created_at text not null);
create index if not exists messages_thread on messages (agent_id, seq);
${SETTINGS}
create table if not exists attachments (
  id text primary key, agent_id text not null, message_id text, position integer not null default 0, name text not null,
  type text not null, size integer not null, removed integer not null default 0, created_at text not null);
create index if not exists attachments_message on attachments (message_id);
create table if not exists secrets (name text primary key, description text, saved_by text, updated_at text not null, shared integer not null default 0);`,
  insertMessage: (db, row) => {
    db.run('insert into messages (id, agent_id, role, from_agent_id, text, quote, parts, status, created_at) values (?,?,?,?,?,?,?,?,?)',
      [row.id, row.agentId, row.role, null, row.text, null, '[]', 'done', row.createdAt]);
  },
  insertAttachment: (db, row) => {
    db.run('insert into attachments (id, agent_id, message_id, position, name, type, size, created_at) values (?,?,?,?,?,?,?,?)',
      [row.id, row.agentId, row.messageId, row.position, row.name, row.type, row.size, row.createdAt]);
  },
};

/** The tables push.ts and health.ts add, as v0.5.0 and build 23 made them. */
const PUSH_AND_HEALTH = `create table if not exists push_devices (
  id text primary key, name text not null, token text not null unique, host text not null, topic text not null,
  tag text not null default '', created_at text not null, last_seen text not null);
create table if not exists health_buckets (
  type text not null, start text not null, value real, avg real, min real, max real, primary key (type, start));
create table if not exists health_samples (id text primary key, type text not null, start text not null, end text not null, data text not null);
create index if not exists health_samples_time on health_samples (type, start);
create table if not exists health_devices (id text primary key, name text not null, time_zone text not null, last_sync text not null);`;

/** Released v0.5.0 (Kansei Remote 0.5.0's server): the v0.2.0 tables plus push and Health. */
export const V0_5_0: OldBuild = { ...V0_2_0, build: 'v0.5.0', schema: `${V0_2_0.schema}\n${PUSH_AND_HEALTH}` };

/** 0.5.1-dev.2 build 23 (e7273a4), the base of device pairing. Its tables are v0.5.0's. */
export const BUILD_23: OldBuild = { ...V0_5_0, build: 'build-23' };

export const OLD_BUILDS = [FIRST, FIRST_ATTACHMENTS, V0_2_0, V0_5_0, BUILD_23];

/** What an old data folder holds, to check against after the update. */
export interface OldChat {
  home: string;
  agentId: string;
  messages: { id: string; role: MessageRole; text: string }[];
  /** The files of the owner's first message, in the order they were attached. */
  files: { id: string; name: string; type: string; content: string }[];
  firstMessageId: string;
}

/** Makes a data folder like `old` left it: one agent, a chat of three messages, the first with two files. */
export function oldDataFolder(old: OldBuild): OldChat {
  const home = mkdtempSync(join(tmpdir(), `kansei-${old.build}-`));
  const db = new Database(join(home, 'kansei.db'), { create: true });
  db.exec(old.schema);
  const agentId = '11111111-1111-4111-8111-111111111111';
  db.run('insert into agents (id, name, kind, config, color, token, session_id, position, created_at) values (?,?,?,?,?,?,?,?,?)',
    [agentId, 'Scribe', 'command', JSON.stringify({ command: 'cat' }), '#c2410c', 'a'.repeat(48), null, 0, '2026-11-12T10:00:00.000Z']);
  db.run('insert into settings (key, value) values (?, ?)', ['leadAgentId', agentId]);
  const messages: OldChat['messages'] = [
    { id: '22222222-2222-4222-8222-222222222201', role: 'user', text: `Notes from ${old.build}, see the files.` },
    { id: '22222222-2222-4222-8222-222222222202', role: 'agent', text: 'Read them both.' },
    { id: '22222222-2222-4222-8222-222222222203', role: 'user', text: 'Thanks.' },
  ];
  for (const [index, message] of messages.entries()) {
    old.insertMessage(db, { ...message, agentId, createdAt: `2026-11-12T10:0${index + 1}:00.000Z` });
  }
  const files = old.insertAttachment ? [
    { id: '33333333-3333-4333-8333-333333333301', name: 'plan.md', type: 'text/markdown', content: '# Plan\nShip it.' },
    { id: '33333333-3333-4333-8333-333333333302', name: 'screen.png', type: 'image/png', content: 'not really a png' },
  ] : [];
  for (const [position, file] of files.entries()) {
    old.insertAttachment!(db, { id: file.id, agentId, messageId: messages[0]!.id, position, name: file.name, type: file.type, size: file.content.length, createdAt: `2026-11-12T10:00:3${position}.000Z` });
    const folder = join(home, 'attachments', agentId, file.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file.name), file.content);
  }
  db.close();
  return { home, agentId, messages, files, firstMessageId: messages[0]!.id };
}
