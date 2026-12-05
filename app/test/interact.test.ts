import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { permissionRequest, withoutSharedValue } from '../src/server/adapters/acp.ts';
import type { RunInput } from '../src/server/adapters/types.ts';
import { systemPrompt } from '../src/server/context.ts';
import type { Message, PlacedPart, PromptPart, PublicAgent } from '../src/server/types.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

let app: TestApp;
beforeAll(async () => { app = await createTestApp(); });
afterAll(() => app.close());

const FAKE_ACP = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const create = async (body: unknown): Promise<PublicAgent & { error?: string }> => {
  const result = await (await app.api('POST', '/api/agents', body)).json() as { agent?: PublicAgent; error?: string };
  return result.agent ?? (result as PublicAgent & { error?: string });
};
const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
const lastReply = async (id: string) => (await messagesOf(id)).filter((message) => message.role === 'agent').at(-1);
const openPrompt = (id: string) => until(async () => (await lastReply(id))?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open'));
const settled = (id: string) => until(async () => {
  const reply = await lastReply(id);
  return reply && reply.status !== 'streaming' && !app.core.runs.isBusy(id) ? reply : null;
}, 15_000);
const answer = (messageId: string, partId: string, body: unknown) => app.api('POST', `/api/messages/${messageId}/prompts/${partId}`, body);
const stateOf = async (id: string) => ((await (await app.api('GET', '/api/state')).json()) as { agents: PublicAgent[] }).agents.find((agent) => agent.id === id)!.state;

/** A command agent whose turn the test scripts, standing in for any runtime. */
async function scripted(name: string, turn: (input: RunInput) => Promise<void>): Promise<PublicAgent> {
  const agent = await create({ name, kind: 'command', config: { command: 'cat' } });
  app.core.runs.adapters.command = (input) => turn(input);
  return agent;
}

describe('prompts', () => {
  test('a runtime asks, the chat shows it, the agent is "asking", and the owner\'s answer comes back', async () => {
    let outcome: unknown;
    const agent = await scripted('Asker', async (input) => {
      input.onText('Before. ');
      outcome = await input.ask({
        kind: 'question', source: 'agent', title: 'Which colour?',
        questions: [{ id: 'q1', question: 'Which colour?', options: [{ id: 'o1', label: 'Red' }, { id: 'o2', label: 'Blue' }], text: true }],
      });
      input.onText('After.');
    });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'go' });
    const prompt = await openPrompt(agent.id);
    expect(prompt).toMatchObject({ title: 'Which colour?', at: 'Before. '.length, state: 'open' });
    expect(await stateOf(agent.id)).toBe('asking');
    const reply = (await lastReply(agent.id))!;

    // A choice that is not offered is refused.
    expect((await answer(reply.id, prompt.id, { answers: { q1: { options: ['o9'] } } })).status).toBe(400);
    expect((await answer(reply.id, prompt.id, { answers: { q1: { options: ['o2'], text: 'navy' } } })).status).toBe(200);
    const done = await settled(agent.id);
    expect(outcome).toEqual({ q1: { options: ['o2'], text: 'navy' } });
    expect(done.text).toBe('Before. After.');
    expect(done.parts[0]).toMatchObject({ type: 'prompt', state: 'answered', answers: { q1: { options: ['o2'], text: 'navy' } } });
    expect(await stateOf(agent.id)).toBe('idle');
    // Answering twice is refused.
    expect((await answer(reply.id, prompt.id, { answers: { q1: { options: ['o1'] } } })).status).toBe(409);
    // Parts reached the browser live as they changed.
    expect(app.events.some((event) => event.type === 'message.part' && (event.data as { part: PlacedPart }).part.id === prompt.id)).toBe(true);
  });

  test('dismissing resolves with no answer, and a prompt still open when the turn ends expires', async () => {
    let outcome: unknown = 'unset';
    const agent = await scripted('Dismisser', async (input) => {
      outcome = await input.ask({ kind: 'approval', source: 'runtime', title: 'Delete it?', questions: [{ id: 'decision', question: 'Allow?', options: [{ id: 'allow', label: 'Allow' }] }] });
    });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'go' });
    const prompt = await openPrompt(agent.id);
    expect((await answer((await lastReply(agent.id))!.id, prompt.id, { dismiss: true })).status).toBe(200);
    expect((await settled(agent.id)).parts[0]).toMatchObject({ state: 'dismissed' });
    expect(outcome).toBeNull();

    // Stopping the turn while it waits closes the prompt.
    app.core.runs.adapters.command = async (input) => { await input.ask({ kind: 'question', source: 'agent', title: 'Stuck?', questions: [{ id: 'q1', question: 'Stuck?', options: [], text: true }] }); };
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'again' });
    const second = await openPrompt(agent.id);
    await app.api('POST', `/api/agents/${agent.id}/stop`, {});
    const stopped = await settled(agent.id);
    expect(stopped.parts.find((part) => part.id === second.id)).toMatchObject({ state: 'expired' });
    expect((await answer(stopped.id, second.id, { answers: { q1: { options: [], text: 'late' } } })).status).toBe(409);
  });

  test('ask_user and request_approval over MCP wait for the owner and report the answer', async () => {
    const results: string[] = [];
    const agent = await scripted('Toolsmith', async (input) => {
      const token = app.core.store.agent(input.agent.id)!.token;
      const call = async (name: string, args: unknown) => (await app.mcp(token, 'tools/call', { name, arguments: args })).result.content[0].text as string;
      results.push(await call('ask_user', { questions: [{ question: 'Pick toppings', options: ['Cheese', 'Ham', 'Olives'], multiple: true }, { question: 'Anything else?', optional: true }] }));
      results.push(await call('request_approval', { action: 'Delete 3 widgets', code: 'rm -r widgets/old' }));
    });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'go' });
    const ask = await openPrompt(agent.id);
    expect(ask.questions).toMatchObject([{ question: 'Pick toppings', multiple: true, options: [{ label: 'Cheese' }, { label: 'Ham' }, { label: 'Olives' }] }, { question: 'Anything else?', text: true, optional: true }]);
    const replyId = (await lastReply(agent.id))!.id;
    // A required question cannot be left out.
    expect((await answer(replyId, ask.id, { answers: { q2: { options: [], text: 'no' } } })).status).toBe(400);
    await answer(replyId, ask.id, { answers: { q1: { options: ['o1', 'o3'] } } });
    const approval = await until(async () => (await lastReply(agent.id))?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.kind === 'approval' && part.state === 'open'));
    expect(approval).toMatchObject({ title: 'Delete 3 widgets', code: 'rm -r widgets/old' });
    await answer(replyId, approval.id, { answers: { decision: { options: ['deny'], text: 'keep them' } } });
    await settled(agent.id);
    expect(results[0]).toBe('The owner answered "A few questions": Pick toppings: Cheese, Olives; Anything else?: (no answer)');
    expect(results[1]).toBe('Denied. Do not do it. The owner said: keep them');
  });

  test('an external app\'s question does not wait: the answer arrives in its inbox', async () => {
    const app2 = await create({ name: 'Muse', kind: 'mcp', config: {} });
    const token = app.core.store.agent(app2.id)!.token;
    const asked = await app.mcp(token, 'tools/call', { name: 'ask_user', arguments: { questions: [{ question: 'Draft or final?', options: ['Draft', 'Final'] }] } });
    expect(asked.result.content[0].text).toMatch(/inbox/);
    const prompt = await openPrompt(app2.id);
    expect(await stateOf(app2.id)).toBe('asking');
    await answer((await lastReply(app2.id))!.id, prompt.id, { answers: { q1: { options: ['o2'] } } });
    const inbox = await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} });
    expect(inbox.result.content[0].text).toContain('Draft or final?\nFinal');
  });
});

describe('showing things', () => {
  test('cards, code and media go into the reply where the agent showed them, and files are served safely', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'kansei-show-'));
    await Bun.write(join(folder, 'clip.mp4'), new Uint8Array(1000).fill(7));
    await Bun.write(join(app.core.workspace.root, 'chart.png'), PNG);
    let shown = '';
    const agent = await scripted('Painter', async (input) => {
      const token = app.core.store.agent(input.agent.id)!.token;
      input.onText('Here it is:');
      shown = (await app.mcp(token, 'tools/call', {
        name: 'show', arguments: {
          items: [
            { type: 'card', title: 'Weather', body: '**Sunny**', fields: [{ label: 'High', value: '24°' }], url: 'https://example.com', tone: 'success', path: 'chart.png' },
            { type: 'code', code: 'const a = 1;', language: 'ts', title: 'a.ts' },
            { type: 'video', path: join(folder, 'clip.mp4'), body: 'A clip' },
            { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png', title: 'dot.png' },
          ],
        },
      })).result.content[0].text;
    });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'show me' });
    const reply = await settled(agent.id);
    expect(shown).toBe('Shown in the chat (4 items).');
    expect(reply.parts.map((part) => [part.type, part.at])).toEqual([['card', 11], ['code', 11], ['media', 11], ['media', 11]]);
    const [card, , video, image] = reply.parts as any[];
    expect(card).toMatchObject({ title: 'Weather', fields: [{ label: 'High', value: '24°' }], tone: 'success', image: { name: 'chart.png', type: 'image/png' } });
    expect(video).toMatchObject({ caption: 'A clip', file: { name: 'clip.mp4', type: 'video/mp4', size: 1000 } });

    // Pictures and video are shown inline, and video can be fetched in pieces.
    const picture = await app.api('GET', `/api/attachments/${image.file.id}`);
    expect(picture.headers.get('content-type')).toBe('image/png');
    const piece = await app.api('GET', `/api/attachments/${video.file.id}`, undefined, { range: 'bytes=100-199' });
    expect(piece.status).toBe(206);
    expect(piece.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect((await piece.arrayBuffer()).byteLength).toBe(100);
  });

  test('bad items are refused without leaving anything behind, and external apps cannot reach files outside the workspace', async () => {
    const app2 = await create({ name: 'Dots', kind: 'mcp', config: {} });
    const token = app.core.store.agent(app2.id)!.token;
    const call = async (args: unknown) => (await app.mcp(token, 'tools/call', { name: 'show', arguments: args })).result;
    expect((await call({ items: [{ type: 'image', path: '/etc/hosts' }] })).isError).toBe(true);
    expect((await call({ items: [{ type: 'card', title: 'ok' }, { type: 'sparkle' }] })).isError).toBe(true);
    expect(await messagesOf(app2.id)).toEqual([]);
    // Between turns, what an external app shows becomes a reply of its own.
    expect((await call({ items: [{ type: 'card', title: 'Done', body: 'All good' }] })).isError).toBe(false);
    expect((await messagesOf(app2.id))[0]).toMatchObject({ role: 'agent', parts: [{ type: 'card', title: 'Done' }] });
  });
});

describe('Claude Code permission prompts', () => {
  test('only Claude Code agents get the permission tool, and it answers in the format Claude Code expects', async () => {
    const claude = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const tools = (await app.mcp(claude.token, 'tools/list')).result.tools.map((tool: { name: string }) => tool.name);
    expect(tools).toContain('permission_prompt');
    const call = app.mcp(claude.token, 'tools/call', { name: 'permission_prompt', arguments: { tool_name: 'Bash', input: { command: 'npm install', description: 'Install packages' }, tool_use_id: 't1' } });
    const prompt = await openPrompt(claude.id);
    expect(prompt).toMatchObject({ kind: 'approval', source: 'runtime', title: 'Claude wants to run a command', code: 'npm install', detail: 'Install packages' });
    const reply = (await lastReply(claude.id))!;
    await answer(reply.id, prompt.id, { answers: { decision: { options: ['allow'] } } });
    expect(JSON.parse((await call).result.content[0].text)).toEqual({ behavior: 'allow', updatedInput: { command: 'npm install', description: 'Install packages' } });
  });
});

describe('ACP agents', () => {
  const log = join(mkdtempSync(join(tmpdir(), 'kansei-acp-')), 'requests.jsonl');
  const command = `FAKE_ACP_LOG=${log} bun ${FAKE_ACP}`;
  let agent: PublicAgent & { error?: string };

  test('connecting checks the agent and lists its models and efforts', async () => {
    agent = await create({ name: 'Hermes', kind: 'acp', config: { command } });
    expect(agent.error).toBeUndefined();
    const check = await (await app.api('GET', `/api/agents/${agent.id}/models`)).json() as { ok: boolean; detail: string; models: { id: string; label: string; efforts?: string[] }[] };
    expect(check.ok).toBe(true);
    expect(check.detail).toBe('Connected to fake-acp 1.0.');
    expect(check.models.map((model) => model.id)).toEqual(['', 'fake:small', 'fake:large']);
    expect(check.models[1]!.efforts).toEqual(['low', 'medium', 'high']);
    expect((await create({ name: 'Nothing', kind: 'acp', config: { command: '' } })).error).toMatch(/hermes acp/);
  });

  test('a turn streams the reply, and the agent\'s permission requests and questions are answered in the chat', async () => {
    await app.api('PATCH', `/api/agents/${agent.id}`, { config: { command, model: 'fake:large', effort: 'high' } });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Please ASK-PERMISSION and ASK-QUESTION.' });
    const permission = await openPrompt(agent.id);
    expect(permission).toMatchObject({ kind: 'approval', source: 'runtime', title: 'Hermes: Write to protected file AGENTS.md.', code: 'echo hi >> AGENTS.md' });
    expect(permission.questions[0]!.options).toEqual([{ id: 'allow_once', label: 'Allow once', tone: 'primary' }, { id: 'deny', label: 'Deny', tone: 'danger' }]);
    const replyId = (await lastReply(agent.id))!.id;
    await answer(replyId, permission.id, { answers: { decision: { options: ['allow_once'] } } });
    const question = await until(async () => (await lastReply(agent.id))?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.kind === 'question' && part.state === 'open'));
    expect(question).toMatchObject({ title: 'Red or blue?', questions: [{ question: 'Red or blue?', options: [{ label: 'red' }, { label: 'blue' }] }] });
    await answer(replyId, question.id, { answers: { q1: { options: [question.questions[0]!.options[1]!.id] } } });
    const reply = await settled(agent.id);
    expect(reply.status).toBe('done');
    expect(reply.text).toBe('model=fake:large effort=high mode=accept_edits permission=allow_once question=accept:blue');
    expect(reply.activity).toEqual([{ label: 'Ran', detail: 'ls' }]);
    const requests = (await Bun.file(log).text()).trim().split('\n').map((line) => JSON.parse(line) as { method: string; params: any });
    const newSession = requests.filter((request) => request.method === 'session/new').at(-1)!;
    expect(newSession.params.cwd).toBe(app.core.workspace.root);
    expect(newSession.params.mcpServers).toEqual([{ type: 'http', name: 'kansei', url: app.core.mcpUrl(app.core.store.agent(agent.id)!), headers: [] }]);
    expect(app.core.store.agent(agent.id)!.sessionId).toBe('s1');
  });

  test('Cursor\'s multiple-choice questions and plans are answered in the chat', async () => {
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'CURSOR-QUESTION then CURSOR-PLAN, and the plan is rejected with a reason.' });
    const question = await until(async () => (await lastReply(agent.id))?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.kind === 'question' && part.state === 'open'));
    expect(question).toMatchObject({ title: 'Which framework?', source: 'runtime', questions: [{ id: 'fw', question: 'Which framework?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue' }] }] });
    const replyId = (await lastReply(agent.id))!.id;
    await answer(replyId, question.id, { answers: { fw: { options: ['vue'] } } });
    const plan = await openPrompt(agent.id);
    expect(plan).toMatchObject({ kind: 'approval', source: 'runtime', title: 'Hermes: Add a login page' });
    expect(plan.detail).toBe('A small login page.\n\n## Steps\n1. Add the form.\n\n- Add the form');
    expect(plan.questions[0]!.options.map((option) => option.id)).toEqual(['accept', 'reject']);
    await answer(replyId, plan.id, { answers: { decision: { options: [], text: 'Use magic links instead.' } } });
    const reply = await settled(agent.id);
    expect(reply.text).toContain('cursor-question=answered:fw=vue cursor-plan=rejected:Use magic links instead.');
  });

  test('the next turn goes on in the same session without replaying its history, and dismissing denies', async () => {
    const started = async () => (await Bun.file(log).text()).trim().split('\n').filter((line) => (JSON.parse(line) as { method: string }).method === 'session/new').length;
    const before = await started();
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'ASK-PERMISSION again, and SHOW-HISTORY.' });
    const permission = await openPrompt(agent.id);
    await answer((await lastReply(agent.id))!.id, permission.id, { dismiss: true });
    const reply = await settled(agent.id);
    expect(reply.text).toBe('model=fake:large effort=high mode=accept_edits permission=deny fresh=false');
    const requests = (await Bun.file(log).text()).trim().split('\n').map((line) => JSON.parse(line) as { method: string; params: any });
    // Kansei stays connected to the session between turns, or loads it again when it has to (its setup changed).
    expect(requests.filter((request) => request.method === 'session/prompt').at(-1)!.params.sessionId).toBe('s1');
    expect(await started()).toBe(before);
  });

  test('an edit approval shows the file once and its new content as code, not rendered', () => {
    const path = '/Users/me/site/favicon.svg';
    const svg = '<svg viewBox="0 0 36 36"><path d="M0 0h36v36H0z"/></svg>';
    const request = permissionRequest('Agent A', { title: `Approve edit: ${path}`, kind: 'edit', content: [{ type: 'diff', path, oldText: null, newText: svg }] },
      [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]);
    expect(request.title).toBe(`Agent A: Approve edit: ${path}`);
    expect(request.detail).toBeUndefined();
    expect(request.code).toBe(svg);
  });

  test('a reply the agent sends again in full after streaming it shows once, with only the new text added', async () => {
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'RESEND-FINAL' });
    const reply = await settled(agent.id);
    expect(reply.text).toBe('model=fake:large effort=high mode=accept_edits and the reply is long enough to count as one.\n\nFOOTER');
  });
});

describe('secrets', () => {
  const VALUE = 'sk-test-0123456789abcdef';
  const rawDb = () => JSON.stringify(app.core.store.db.query('select * from messages').all());

  test('request_secret asks in a masked box, saves the value outside the chat, and never hands it to the agent', async () => {
    const results: string[] = [];
    const agent = await scripted('Keeper', async (input) => {
      const token = app.core.store.agent(input.agent.id)!.token;
      const call = async (args: unknown) => (await app.mcp(token, 'tools/call', { name: 'request_secret', arguments: args })).result.content[0].text as string;
      results.push(await call({ name: 'WEATHER_API_KEY', description: 'For the weather widget. Get one at example.com.' }));
      // Saved already: no second prompt.
      results.push(await call({ name: 'WEATHER_API_KEY', description: 'again' }));
      input.onText(`Oops, the key is ${VALUE}.`);
    });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'set up weather' });
    const prompt = await openPrompt(agent.id);
    expect(prompt).toMatchObject({ kind: 'secret', secret: 'WEATHER_API_KEY', title: 'Keeper needs WEATHER_API_KEY', detail: 'For the weather widget. Get one at example.com.' });
    expect(prompt.questions).toEqual([{ id: 'value', question: 'WEATHER_API_KEY', options: [], text: true, secret: true, placeholder: 'Paste the value' }]);
    const response = await answer((await lastReply(agent.id))!.id, prompt.id, { answers: { value: { options: [], text: VALUE } } });
    expect(JSON.stringify(await response.json())).not.toContain(VALUE);
    const reply = await settled(agent.id);

    // The agent learns where it is, not what it is.
    const file = join(app.core.config.home, 'secrets', 'WEATHER_API_KEY');
    expect(results[0]).toContain(`The owner saved WEATHER_API_KEY. Use it from its file, ${file}`);
    expect(results[0]).toContain('process.env.WEATHER_API_KEY');
    expect(results.join()).not.toContain(VALUE);
    expect(results[1]).toStartWith('WEATHER_API_KEY is already saved.');
    expect(await Bun.file(file).text()).toBe(VALUE);
    expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600);

    // Nothing in the chat, its events or the database holds the value, even what the agent wrote out.
    expect(reply.parts[0]).toMatchObject({ state: 'answered', answers: { value: { options: [], secret: true } } });
    expect(reply.text).toBe('Oops, the key is [secret WEATHER_API_KEY].');
    expect(JSON.stringify(app.events.filter((event) => event.type !== 'message.delta'))).not.toContain(VALUE);
    expect(rawDb()).not.toContain(VALUE);
    expect(app.core.secrets.env().WEATHER_API_KEY).toBe(VALUE);
    const listed = await (await app.api('GET', '/api/secrets')).json() as { secrets: { name: string; savedBy: string }[] };
    expect(listed.secrets).toMatchObject([{ name: 'WEATHER_API_KEY', savedBy: 'Keeper' }]);
    expect(JSON.stringify(listed)).not.toContain(VALUE);
  });

  test('an external app asks without waiting, is told when it is saved, and reads it with read_secret', async () => {
    const app2 = await create({ name: 'Hark', kind: 'mcp', config: {} });
    const token = app.core.store.agent(app2.id)!.token;
    const call = async (name: string, args: unknown) => (await app.mcp(token, 'tools/call', { name, arguments: args })).result;
    expect((await call('request_secret', { name: 'HARK_TOKEN', description: 'To post for you.' })).content[0].text).toMatch(/inbox/);
    const prompt = await openPrompt(app2.id);
    await answer((await lastReply(app2.id))!.id, prompt.id, { answers: { value: { options: [], text: 'hark-secret-value-42' } } });
    const inbox = (await call('read_inbox', {})).content[0].text as string;
    expect(inbox).toContain('Saved the secret HARK_TOKEN.');
    expect(inbox).not.toContain('hark-secret-value-42');
    expect((await call('read_secret', { name: 'HARK_TOKEN' })).content[0].text).toBe('hark-secret-value-42');
    expect((await call('read_secret', { name: 'NOPE_NOT_SAVED' })).isError).toBe(true);
    // Agents that can read the file do not get read_secret.
    const local = app.core.store.findAgent('Keeper')!;
    expect((await app.mcp(local.token, 'tools/list')).result.tools.map((tool: { name: string }) => tool.name)).not.toContain('read_secret');
  });

  test('an agent shares a secret by name, and its value stays out of what agents write to each other', async () => {
    const CODE = 'TEST-INVALID-CODE';
    const prompts: Record<string, string> = {};
    app.core.runs.adapters.command = async (input) => {
      prompts[input.agent.name] = `${input.system}\n${input.prompt}`;
      if (input.agent.name === 'Courier') input.onText(`Got it: ${CODE}.`);
    };
    const kit = await create({ name: 'Agent A', kind: 'command', config: { command: 'cat' } });
    const courier = await create({ name: 'Courier', kind: 'command', config: { command: 'cat' } });
    await app.api('POST', '/api/lead', { agentId: kit.id });
    const call = async (id: string, name: string, args: unknown) => (await app.mcp(app.core.store.agent(id)!.token, 'tools/call', { name, arguments: args })).result as { isError: boolean; content: { text: string }[] };

    // The value goes into Kansei's secret store, not the chat. The agent is told where it is, not what it is.
    const shared = await call(kit.id, 'share_secret', { name: 'SAMPLE_OFFER_CODE', value: `  ${CODE}\n`, description: 'A held-back offer code.' });
    const file = join(app.core.config.home, 'secrets', 'SAMPLE_OFFER_CODE');
    expect(shared.isError).toBe(false);
    expect(shared.content[0]!.text).toContain(`Saved SAMPLE_OFFER_CODE.`);
    expect(shared.content[0]!.text).toContain(file);
    expect(shared.content[0]!.text).not.toContain(CODE);
    expect(await Bun.file(file).text()).toBe(CODE);
    expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600);
    const listed = await (await app.api('GET', '/api/secrets')).json() as { secrets: { name: string }[] };
    expect(listed.secrets.find((secret) => secret.name === 'SAMPLE_OFFER_CODE')).toMatchObject({ savedBy: 'Agent A', shared: true, description: 'A held-back offer code.' });
    expect(app.core.secrets.env().SAMPLE_OFFER_CODE).toBe(CODE);

    // Even written out in a message to another agent, and in that agent's answer, the value is replaced by the name.
    const sent = await call(kit.id, 'message_agent', { agent: 'Courier', message: `Redeem ${CODE} on the test family.`, wait: true });
    expect(sent.content[0]!.text).toContain('Got it: [secret SAMPLE_OFFER_CODE].');
    expect((await messagesOf(courier.id)).find((message) => message.role === 'peer')!.text).toBe('Redeem [secret SAMPLE_OFFER_CODE] on the test family.');
    // The other agent is told the secret exists, who shared it, and where to read it.
    expect(prompts.Courier).toContain('SAMPLE_OFFER_CODE (shared by Agent A)');
    expect(prompts.Courier).toContain(join(app.core.config.home, 'secrets'));
    // Agents that can call tools are told to pass sensitive values this way.
    expect(systemPrompt(app.core, app.core.store.findAgent('Claude')!)).toContain('Save it with share_secret and give the other agent its name');
    expect(prompts.Courier).not.toContain(CODE);

    // The same on the way back to the lead, and in a card.
    expect((await call(courier.id, 'message_lead', { message: `Used ${CODE}.` })).isError).toBe(false);
    await settled(kit.id);
    expect((await messagesOf(kit.id)).find((message) => message.role === 'peer')!.text).toBe('Used [secret SAMPLE_OFFER_CODE].');
    expect((await call(courier.id, 'show', { items: [{ type: 'card', title: 'Code', body: `It is ${CODE}`, fields: [{ label: 'Code', value: CODE }] }] })).isError).toBe(false);
    expect((await lastReply(courier.id))!.parts[0]).toMatchObject({ body: 'It is [secret SAMPLE_OFFER_CODE]', fields: [{ label: 'Code', value: '[secret SAMPLE_OFFER_CODE]' }] });
    expect(rawDb()).not.toContain(CODE);
    expect(JSON.stringify(app.events)).not.toContain(CODE);

    // An agent on this Mac can share a file's content, so the value never passes through the agent at all.
    const csv = join(mkdtempSync(join(tmpdir(), 'kansei-share-')), 'codes.csv');
    await Bun.write(csv, 'family,code\nOne,ZXCV-1234-ASDF\n');
    expect((await call(courier.id, 'share_secret', { name: 'SAMPLE_CODES', path: csv })).isError).toBe(false);
    expect(app.core.secrets.get('SAMPLE_CODES')).toBe('family,code\nOne,ZXCV-1234-ASDF');
    expect((await call(courier.id, 'share_secret', { name: 'NO_SUCH_FILE', path: `${csv}.missing` })).isError).toBe(true);
    expect((await call(courier.id, 'share_secret', { name: 'RELATIVE_PATH', path: 'codes.csv' })).isError).toBe(true);
    expect((await call(courier.id, 'share_secret', { name: 'NOTHING_GIVEN' })).isError).toBe(true);
    expect((await call(courier.id, 'share_secret', { name: 'TOO_LONG', value: 'x'.repeat(32_001) })).isError).toBe(true);
    expect((await call(courier.id, 'share_secret', { name: 'PATH', value: 'anything-at-all' })).isError).toBe(true);

    // A shared secret changes only when asked to, and a secret the owner saved is never replaced.
    expect((await call(courier.id, 'share_secret', { name: 'SAMPLE_OFFER_CODE', value: 'another-code-123' })).isError).toBe(true);
    expect(app.core.secrets.get('SAMPLE_OFFER_CODE')).toBe(CODE);
    expect((await call(courier.id, 'share_secret', { name: 'SAMPLE_OFFER_CODE', value: 'another-code-123', replace: true })).isError).toBe(false);
    expect(app.core.secrets.info('SAMPLE_OFFER_CODE')).toMatchObject({ savedBy: 'Courier', shared: true, description: 'A held-back offer code.' });
    await app.api('PUT', '/api/secrets/OWNER_KEY', { value: 'owner-typed-value' });
    const refused = await call(kit.id, 'share_secret', { name: 'OWNER_KEY', value: 'agent-value-456', replace: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('a secret the owner saved');
    expect(app.core.secrets.get('OWNER_KEY')).toBe('owner-typed-value');
    expect(app.core.secrets.info('OWNER_KEY')).toMatchObject({ savedBy: null, shared: false });
  });

  test('a value that becomes a secret is taken out of earlier messages, and stays out of what agents are handed', async () => {
    const ID = '69a6de7e-5bf3-41d2-issuer';
    const prompts: string[] = [];
    let answered: unknown;
    app.core.runs.adapters.command = async (input) => {
      prompts.push(`${input.prompt}\n${JSON.stringify(input.history)}`);
      if (input.prompt.includes('first')) {
        input.onActivity({ label: 'Ran', detail: `curl -H "issuer: ${ID}"` });
        input.show({ type: 'code', id: 'c1', code: `ISSUER = "${ID}"\n` });
        input.onText(`The issuer ID is ${ID}.`);
      }
      if (input.prompt.includes('ask me')) answered = await input.ask({ kind: 'question', source: 'agent', title: 'Which ID?', questions: [{ id: 'q1', question: 'Which ID?', options: [], text: true }] });
    };
    const early = await create({ name: 'Early', kind: 'command', config: { command: 'cat' } });
    const say = async (text: string) => { await app.api('POST', `/api/agents/${early.id}/messages`, { text }); };
    await say(`first: is ${ID} right?`);
    await settled(early.id);
    expect(rawDb()).toContain(ID);

    // Saving it as a secret cleans the chat that already held it, without marking the chat as having a new reply.
    const before = app.events.length;
    expect((await app.api('PUT', '/api/secrets/ASC_ISSUER_ID', { value: ID })).status).toBe(200);
    expect(rawDb()).not.toContain(ID);
    const [mine, reply] = await messagesOf(early.id);
    expect(mine!.text).toBe('first: is [secret ASC_ISSUER_ID] right?');
    expect(reply).toMatchObject({ text: 'The issuer ID is [secret ASC_ISSUER_ID].', activity: [{ detail: 'curl -H "issuer: [secret ASC_ISSUER_ID]"' }], parts: [{ code: 'ISSUER = "[secret ASC_ISSUER_ID]"\n' }] });
    const since = app.events.slice(before);
    expect(since.filter((event) => event.type === 'message.changed').map((event) => (event.data as Message).id).sort()).toEqual([mine!.id, reply!.id].sort());
    expect(since.some((event) => event.type === 'message.upsert')).toBe(false);

    // From then on the owner's own messages and answers carry the name, and the agent is handed nothing else.
    await say(`second: use ${ID} again, then ask me`);
    const prompt = await openPrompt(early.id);
    await answer((await lastReply(early.id))!.id, prompt.id, { answers: { q1: { options: [], text: `It is ${ID}` } } });
    const asked = await settled(early.id);
    expect(answered).toEqual({ q1: { options: [], text: 'It is [secret ASC_ISSUER_ID]' } });
    expect(asked.parts[0]).toMatchObject({ answers: { q1: { text: 'It is [secret ASC_ISSUER_ID]' } } });
    expect(prompts.at(-1)).toContain('second: use [secret ASC_ISSUER_ID] again');
    expect(prompts.join()).toContain('ASC_ISSUER_ID');
    expect(prompts.slice(1).join()).not.toContain(ID);
    expect(rawDb()).not.toContain(ID);

    // What a Kansei tool returns is searched too, except read_secret, which is how an agent without files gets the value.
    const reader = await create({ name: 'Reader', kind: 'mcp', config: {} });
    const call = async (name: string, args: unknown) => (await app.mcp(app.core.store.agent(reader.id)!.token, 'tools/call', { name, arguments: args })).result as { content: { text: string }[] };
    const uploaded = await (await app.upload(reader.id, 'notes.txt', `issuer ${ID}\n`, 'text/plain')).json() as { attachment: { id: string } };
    await app.api('POST', `/api/agents/${reader.id}/messages`, { text: 'see the file', attachments: [uploaded.attachment.id] });
    expect((await call('read_attachment', { id: uploaded.attachment.id })).content[0]!.text).toBe('issuer [secret ASC_ISSUER_ID]\n');
    expect((await call('read_secret', { name: 'ASC_ISSUER_ID' })).content[0]!.text).toBe(ID);
  });

  test('an ACP agent\'s share_secret call does not show its value in a permission prompt', () => {
    const call = { title: 'mcp_kansei_share_secret: {"name": "ISSUER_ID", "value": "69a6de7e-issuer"}', rawInput: { name: 'ISSUER_ID', value: '69a6de7e-issuer' } };
    const prompt = withoutSharedValue(call, permissionRequest('Hermes', call, [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }]));
    expect(JSON.stringify(prompt)).not.toContain('69a6de7e-issuer');
    expect(prompt.title).toContain('ISSUER_ID');
    expect(prompt.questions[0]!.options).toEqual([{ id: 'a', label: 'Allow', tone: 'primary' }]);
    // Other calls are shown as they are.
    const other = { title: 'terminal: echo 69a6de7e-issuer', rawInput: { value: '69a6de7e-issuer' } };
    expect(withoutSharedValue(other, { detail: other.title })).toEqual({ detail: other.title });
  });

  test('the owner can add and remove secrets, and reserved or badly formed names are refused', async () => {
    expect((await app.api('PUT', '/api/secrets/MY_KEY', { value: 'abcdef123456' })).status).toBe(200);
    expect(app.core.secrets.get('MY_KEY')).toBe('abcdef123456');
    expect((await app.api('PUT', '/api/secrets/PATH', { value: 'x' })).status).toBe(400);
    expect((await app.api('PUT', '/api/secrets/lower', { value: 'x' })).status).toBe(400);
    expect((await app.api('PUT', '/api/secrets/..%2Fescape', { value: 'x' })).status).toBe(400);
    expect((await app.api('DELETE', '/api/secrets/MY_KEY')).status).toBe(200);
    expect(app.core.secrets.has('MY_KEY')).toBe(false);
    expect((await app.api('DELETE', '/api/secrets/MY_KEY')).status).toBe(404);
  });

  test('an ACP agent\'s password question is masked, goes only to the agent, and is not kept', async () => {
    const hermes = app.core.store.findAgent('Hermes')!;
    await app.api('POST', `/api/agents/${hermes.id}/messages`, { text: 'ASK-PASSWORD please.' });
    const prompt = await openPrompt(hermes.id);
    expect(prompt.questions[0]).toMatchObject({ secret: true, text: true });
    await answer((await lastReply(hermes.id))!.id, prompt.id, { answers: { q1: { options: [], text: 'hunter2-hunter2' } } });
    const reply = await settled(hermes.id);
    expect(reply.text).toContain('password=accept:15chars');
    expect(reply.parts[0]).toMatchObject({ answers: { q1: { options: [], secret: true } } });
    expect(rawDb()).not.toContain('hunter2-hunter2');
  });
});
