import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth } from '../src/server/auth.ts';
import { migrate, Store } from '../src/server/db.ts';
import { Bus } from '../src/server/events.ts';
import { Health } from '../src/server/health.ts';
import { Push } from '../src/server/push.ts';
import type { Message, MessagePage } from '../src/server/types.ts';
import { OLD_BUILDS, oldDataFolder } from './fixtures/old-databases.ts';
import { createTestApp, type TestApp } from './helpers.ts';

let app: TestApp | null = null;
afterEach(() => { app?.close(); app = null; });

const columns = (db: Database) => Object.fromEntries(
  db.query<{ name: string }, []>(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`).all()
    // Where a column sits differs (old tables get theirs at the end), so compare everything else.
    .map(({ name }) => [name, db.query<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }, []>(`select name, type, "notnull", dflt_value, pk from pragma_table_info('${name}')`).all()]),
);

describe('updating from an older build', () => {
  for (const old of OLD_BUILDS) {
    test(`a chat saved by ${old.build} still loads, with its files, through the API the UI uses`, async () => {
      const chat = oldDataFolder(old);
      app = await createTestApp({}, { home: chat.home });

      const page = await (await app.api('GET', `/api/agents/${chat.agentId}/messages`)).json() as MessagePage;
      expect(page.messages.map(({ id, role, text }) => ({ id, role, text }))).toEqual(chat.messages);
      expect(page.more).toBe(false);
      const first = page.messages[0] as Message;
      expect(first.attachments).toEqual(chat.files.map(({ id, name, type, content }) => ({ id, name, type, size: content.length })));
      expect(page.messages.slice(1).every((message) => message.attachments.length === 0)).toBe(true);

      // Paging back and jumping to a message read the same rows.
      const since = await (await app.api('GET', `/api/agents/${chat.agentId}/messages?since=${first.seq}`)).json() as MessagePage;
      expect(since.messages.map((message) => message.id)).toEqual(chat.messages.map((message) => message.id));
      expect(since.messages[0]!.attachments).toEqual(first.attachments);

      // Each file is still served, and search still finds the chat by a file's name.
      for (const file of chat.files) {
        const response = await app.api('GET', `/api/attachments/${file.id}`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(file.content);
      }
      const search = await (await app.api('GET', `/api/agents/${chat.agentId}/search?q=${encodeURIComponent(chat.files[0]?.name ?? 'Thanks')}`)).json() as { matches: { id: string }[] };
      expect(search.matches.map((match) => match.id)).toContain(chat.files.length ? chat.firstMessageId : chat.messages[2]!.id);

      // The chat carries on: a new message with files gets them in the order they were attached.
      const upload = async (name: string) => ((await (await app!.upload(chat.agentId, name, `${name} body`)).json()) as { attachment: { id: string } }).attachment.id;
      const [a, b] = [await upload('a.txt'), await upload('b.txt')];
      const sent = await app.api('POST', `/api/agents/${chat.agentId}/messages`, { text: 'More files.', attachments: [b, a] });
      expect(sent.status).toBe(201);
      expect(((await sent.json()) as { message: Message }).message.attachments.map((file) => file.id)).toEqual([b, a]);
    });

    test(`the tables ${old.build} made end up as a new database has them`, () => {
      const chat = oldDataFolder(old);
      const fresh = mkdtempSync(join(tmpdir(), 'kansei-fresh-'));
      // The store and the parts of the server that keep tables of their own.
      const openAll = (home: string) => {
        const store = new Store(home);
        new Auth(store);
        new Health(store, new Bus());
        new Push(store, new Bus()).stop();
        store.close();
      };
      try {
        openAll(chat.home);
        // Opening it again is harmless.
        openAll(chat.home);
        openAll(fresh);
        const migrated = new Database(join(chat.home, 'kansei.db'));
        const made = new Database(join(fresh, 'kansei.db'));
        const sorted = (tables: ReturnType<typeof columns>) => Object.fromEntries(Object.entries(tables).map(([table, list]) => [table, [...list].sort((x, y) => x.name.localeCompare(y.name))]));
        expect(sorted(columns(migrated))).toEqual(sorted(columns(made)));
        migrated.close();
        made.close();
      } finally {
        rmSync(chat.home, { recursive: true, force: true });
        rmSync(fresh, { recursive: true, force: true });
      }
    });
  }

  test('migrate adds only what is missing, and can run any number of times', () => {
    const db = new Database(':memory:');
    db.exec('create table things (id text primary key)');
    db.run(`insert into things (id) values ('one')`);
    const schema = `create table if not exists things (id text primary key, label text not null default 'none', count integer, flag integer not null default 0);
      create table if not exists others (id text primary key)`;
    migrate(db, schema);
    migrate(db, schema);
    expect(db.query('select * from things').all()).toEqual([{ id: 'one', label: 'none', count: null, flag: 0 }]);
    expect(db.query(`select name from sqlite_master where type = 'table' and name = 'others'`).get()).toEqual({ name: 'others' });
    db.close();
  });
});
