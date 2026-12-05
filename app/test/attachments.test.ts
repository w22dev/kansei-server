import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { RunInput } from '../src/server/adapters/types.ts';
import type { Attachment, Message, PublicAgent } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/** The smallest valid PNG: one transparent pixel. */
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (char) => char.charCodeAt(0));

/** What the fake model API was sent. */
const apiCalls: { messages: { role: string; content: unknown }[] }[] = [];
const fakeApi = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (request) => {
    if (new URL(request.url).pathname === '/v1/models') return Response.json({ data: [{ id: 'model-a' }] });
    apiCalls.push(await request.json() as (typeof apiCalls)[number]);
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Seen.' } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  },
});

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => { app.close(); fakeApi.stop(true); });

const create = async (body: unknown) => ((await (await app.api('POST', '/api/agents', body)).json()) as { agent: PublicAgent }).agent;
const upload = async (agentId: string, name: string, content: string | Uint8Array<ArrayBuffer>, type?: string) =>
  ((await (await app.upload(agentId, name, content, type)).json()) as { attachment: Attachment }).attachment;
const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
const settled = (id: string) => until(async () => {
  const messages = await messagesOf(id);
  const last = messages.at(-1);
  return last && last.role === 'agent' && last.status !== 'streaming' && !app.core.runs.isBusy(id) ? messages : null;
});
const pathOf = (id: string) => app.core.attachments.path(app.core.store.attachment(id)!);

describe('attaching files to a message', () => {
  let scribe: PublicAgent;

  test('a file is uploaded to a chat, then sent with a message and handed to the agent by path', async () => {
    // The first agent is the lead; this test is about an ordinary agent, so connect one first.
    await create({ name: 'Lead', kind: 'command', config: { command: 'cat' } });
    scribe = await create({ name: 'Scribe', kind: 'command', config: { command: 'cat > /dev/null; printf "%s" "$KANSEI_ATTACHMENTS"' } });
    const runs: RunInput[] = [];
    const real = app.core.runs.adapters.command!;
    app.core.runs.adapters.command = (input) => { runs.push(input); return real(input); };

    const shot = await upload(scribe.id, '../shots/My screen.png', PNG, 'image/png');
    const notes = await upload(scribe.id, 'notes.md', '# Plan\nShip it.');
    expect(shot).toMatchObject({ name: 'My screen.png', type: 'image/png', size: PNG.length });
    expect(notes).toMatchObject({ name: 'notes.md', type: 'text/markdown' });
    expect(pathOf(shot.id)).toBe(`${app.core.attachments.root}/${scribe.id}/${shot.id}/My screen.png`);

    // Attachments alone are a message: no text needed.
    // They are sent in the order given, not the order they were uploaded in.
    const sent = await app.api('POST', `/api/agents/${scribe.id}/messages`, { text: '', attachments: [notes.id, shot.id] });
    expect(sent.status).toBe(201);
    const [message, reply] = await settled(scribe.id);
    expect(message!.attachments).toEqual([notes, shot]);
    expect(reply!.text).toBe(`${pathOf(notes.id)}\n${pathOf(shot.id)}`);

    const run = runs.at(-1)!;
    expect(run.attachments.map((file) => file.path)).toEqual([pathOf(notes.id), pathOf(shot.id)]);
    expect(run.prompt).toContain(`- My screen.png (image/png, ${PNG.length} bytes): ${pathOf(shot.id)}`);
    // An ordinary agent may read its own chat's files only.
    expect(run.attachmentsFolder).toBe(`${app.core.attachments.root}/${scribe.id}`);
    app.core.runs.adapters.command = real;
  });

  test('a message needs text or a file, and only this chat\'s unsent files can be attached', async () => {
    const other = await create({ name: 'Other', kind: 'command', config: { command: 'cat' } });
    const post = (body: unknown) => app.api('POST', `/api/agents/${scribe.id}/messages`, body);
    expect((await post({ text: ' ' })).status).toBe(400);
    const sentAlready = (await messagesOf(scribe.id))[0]!.attachments[0]!;
    expect(await (await post({ text: 'again', attachments: [sentAlready.id] })).json()).toMatchObject({ error: expect.stringMatching(/no longer available/) });
    const theirs = await upload(other.id, 'theirs.txt', 'x');
    expect((await post({ text: 'sneaky', attachments: [theirs.id] })).status).toBe(400);
    expect((await post({ text: 'bad', attachments: 'nope' })).status).toBe(400);
    expect((await app.upload(scribe.id, 'empty.txt', '')).status).toBe(400);
    expect((await messagesOf(scribe.id)).filter((message) => message.role === 'user').length).toBe(1);
  });

  test('images are shown in the page; any other file is only ever a download', async () => {
    const shot = (await messagesOf(scribe.id))[0]!.attachments.find((file) => file.name.endsWith('.png'));
    const image = await app.api('GET', `/api/attachments/${shot!.id}`);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('content-disposition')).toStartWith('inline');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);

    const page = await upload(scribe.id, 'evil.html', '<script>alert(1)</script>', 'text/html');
    const download = await app.api('GET', `/api/attachments/${page.id}`);
    expect(download.headers.get('content-type')).toBe('application/octet-stream');
    expect(download.headers.get('content-disposition')).toStartWith('attachment');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');

    // An upload can be taken back until it is sent.
    expect((await app.api('DELETE', `/api/attachments/${page.id}`)).status).toBe(200);
    expect((await app.api('GET', `/api/attachments/${page.id}`)).status).toBe(404);
    expect((await app.api('DELETE', `/api/attachments/${shot!.id}`)).status).toBe(409);
  });

  test('an API agent gets images as images and text files as text', async () => {
    const agent = await create({ name: 'Api', kind: 'openai', config: { baseUrl: `http://127.0.0.1:${fakeApi.port}/v1`, model: 'model-a' } });
    const shot = await upload(agent.id, 'chart.png', PNG, 'image/png');
    const data = await upload(agent.id, 'data.csv', 'a,b\n1,2', 'text/csv');
    const doc = await upload(agent.id, 'report.pdf', '%PDF-1.4', 'application/pdf');
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'What is in these?', attachments: [shot.id, data.id, doc.id] });
    await settled(agent.id);
    const content = apiCalls.at(-1)!.messages.at(-1)!.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(content.map((part) => part.type)).toEqual(['text', 'image_url', 'text']);
    expect(content[0]!.text).toContain('What is in these?');
    expect(content[0]!.text).toContain(`- report.pdf (application/pdf, 8 bytes): ${pathOf(doc.id)}`);
    expect(content[1]!.image_url!.url).toBe(`data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
    expect(content[2]!.text).toBe('Content of the attached file data.csv:\n\na,b\n1,2');

    // Later turns mention the files but do not send them again.
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Thanks' });
    await settled(agent.id);
    const later = apiCalls.at(-1)!.messages;
    expect(later.at(-1)!.content).toContain('Thanks');
    expect(later.find((turn) => turn.role === 'user')!.content).toContain('- chart.png (image/png');
  });

  test('an external app is told the ids and opens files with read_attachment', async () => {
    const app1 = await create({ name: 'Grokbot', kind: 'mcp', config: {} });
    const token = app.core.store.agent(app1.id)!.token;
    const shot = await upload(app1.id, 'photo.png', PNG, 'image/png');
    const notes = await upload(app1.id, 'todo.txt', 'buy milk', 'text/plain');
    const doc = await upload(app1.id, 'report.pdf', '%PDF-1.4', 'application/pdf');
    const unsent = await upload(app1.id, 'draft.txt', 'not sent');
    await app.api('POST', `/api/agents/${app1.id}/messages`, { text: 'Look at these', attachments: [shot.id, notes.id, doc.id] });

    const call = async (name: string, args: unknown, as = token) => (await app.mcp(as, 'tools/call', { name, arguments: args })).result as { content: any[]; isError: boolean };
    const inbox = (await call('read_inbox', {})).content[0].text as string;
    expect(inbox).toContain('Look at these');
    expect(inbox).toContain(`- photo.png (image/png, ${PNG.length} bytes): id ${shot.id}`);
    expect(inbox).not.toContain(app.core.attachments.root); // a path on this machine is no use to it

    expect((await call('read_attachment', { id: shot.id })).content[1]).toEqual({ type: 'image', data: Buffer.from(PNG).toString('base64'), mimeType: 'image/png' });
    expect((await call('read_attachment', { id: notes.id })).content).toEqual([{ type: 'text', text: 'buy milk' }]);
    expect((await call('read_attachment', { id: doc.id })).content[1]).toMatchObject({ type: 'resource', resource: { mimeType: 'application/pdf', blob: Buffer.from('%PDF-1.4').toString('base64') } });
    expect((await call('read_attachment', { id: unsent.id })).isError).toBe(true);

    // Another external app, which is not the lead, cannot open this chat's files.
    const stranger = await create({ name: 'Muse', kind: 'mcp', config: {} });
    expect((await call('read_attachment', { id: shot.id }, app.core.store.agent(stranger.id)!.token)).isError).toBe(true);
  });

  test('the lead may read every chat\'s files, and removing an agent removes its files', async () => {
    const lead = app.core.store.findAgent('Lead')!;
    const runs: RunInput[] = [];
    const real = app.core.runs.adapters.command!;
    app.core.runs.adapters.command = (input) => { runs.push(input); return real(input); };
    await app.api('POST', `/api/agents/${lead.id}/messages`, { text: 'hi' });
    await settled(lead.id);
    app.core.runs.adapters.command = real;
    expect(runs.at(-1)!.attachmentsFolder).toBe(app.core.attachments.root);

    const folder = `${app.core.attachments.root}/${scribe.id}`;
    const [shot] = (await messagesOf(scribe.id))[0]!.attachments;
    expect(existsSync(folder)).toBe(true);
    await app.api('DELETE', `/api/agents/${scribe.id}`);
    expect(existsSync(folder)).toBe(false);
    expect(app.core.store.attachment(shot!.id)).toBeNull();
  });

  test('uploads that were never sent are dropped after a day', async () => {
    const agent = await create({ name: 'Tidy', kind: 'command', config: { command: 'cat' } });
    const stale = await upload(agent.id, 'old.txt', 'forgotten');
    const path = pathOf(stale.id);
    app.core.attachments.sweep(Date.now() + 23 * 3_600_000);
    expect(existsSync(path)).toBe(true);
    app.core.attachments.sweep(Date.now() + 25 * 3_600_000);
    expect(existsSync(path)).toBe(false);
    expect(app.core.store.attachment(stale.id)).toBeNull();
  });
});
