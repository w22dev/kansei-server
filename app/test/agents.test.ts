import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, until, type TestApp } from './helpers.ts';
import type { Adapter } from '../src/server/adapters/types.ts';
import { systemPrompt } from '../src/server/context.ts';
import { programHarness } from '../src/server/core.ts';
import { MAX_RELAYED } from '../src/server/runs.ts';
import { toolsFor } from '../src/server/tools.ts';
import type { Agent, Message, MessagePage, PublicAgent } from '../src/server/types.ts';

let app: TestApp;
let fakeApi: ReturnType<typeof Bun.serve>;
/** Requests the fake model API received, so tests can check what Kansei sent. */
const apiCalls: { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] }[] = [];
/** What the fake model answers next: a tool call, or plain text. */
let script: ({ tool: string; args: Record<string, unknown> } | { text: string })[] = [];

const sse = (chunks: unknown[]) => new Response(
  chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
);

beforeAll(async () => {
  app = await createTestApp();
  fakeApi = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.headers.get('authorization') !== 'Bearer sk-test') return new Response('no', { status: 401 });
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'model-b' }, { id: 'model-a' }] });
      apiCalls.push(await request.json() as (typeof apiCalls)[number]);
      const step = script.shift() ?? { text: 'done' };
      if ('tool' in step) {
        return sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: step.tool, arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.args) } }] } }] },
        ]);
      }
      const half = Math.ceil(step.text.length / 2);
      return sse([{ choices: [{ delta: { content: step.text.slice(0, half) } }] }, { choices: [{ delta: { content: step.text.slice(half) } }] }]);
    },
  });
});
afterAll(() => { fakeApi.stop(true); app.close(); });

const create = async (body: unknown): Promise<PublicAgent & { error?: string }> => {
  const result = await (await app.api('POST', '/api/agents', body)).json() as { agent?: PublicAgent; error?: string };
  return result.agent ?? (result as PublicAgent & { error?: string });
};
const messagesOf = async (id: string) => ((await (await app.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
const settled = (id: string) => until(async () => {
  const messages = await messagesOf(id);
  const last = messages.at(-1);
  return last && last.role === 'agent' && last.status !== 'streaming' && !app.core.runs.isBusy(id) ? messages : null;
});

describe('connecting agents', () => {
  test('the first agent becomes the lead, and secrets never reach the browser', async () => {
    const lead = await create({ name: 'Grok', kind: 'openai', config: { baseUrl: `http://127.0.0.1:${fakeApi.port}/v1/`, apiKey: 'sk-test', model: 'model-a' } });
    expect(lead.config).toMatchObject({ baseUrl: `http://127.0.0.1:${fakeApi.port}/v1`, apiKeySet: true, tools: true });
    expect(JSON.stringify(lead)).not.toContain('sk-test');
    const state = await (await app.api('GET', '/api/state')).json() as { leadAgentId: string; agents: PublicAgent[]; installed: Record<string, boolean> };
    expect(state.leadAgentId).toBe(lead.id);
    expect(typeof state.installed.antigravity).toBe('boolean');
    expect(typeof state.installed.cursor).toBe('boolean');
    expect(JSON.stringify(state)).not.toContain('sk-test');
    expect(JSON.stringify(state)).not.toContain(app.core.store.agent(lead.id)!.token);
  });

  test('the agent list says what each agent runs on', async () => {
    const tool = await create({ name: 'Tool', kind: 'command', config: { command: 'FOO=1 /bin/cat --verbose' } });
    expect(tool.runsOn).toEqual({ harness: 'Cat', detail: 'cat' });
    const grok = (await (await app.api('GET', '/api/state')).json() as { agents: PublicAgent[] }).agents.find((agent) => agent.name === 'Grok')!;
    expect(grok.runsOn).toEqual({ harness: 'API', model: 'model-a', detail: `127.0.0.1:${fakeApi.port}` });
    // A CLI agent shows its own choice, else what its runtime defaults to.
    const claude = { ...app.core.store.agent(tool.id)!, kind: 'claude-code' as const, config: {} };
    expect(app.core.runsOn(claude)).toEqual({ harness: 'Claude' });
    app.core.learnDefaults('claude-code', { ok: true, detail: '', models: [], defaults: { model: 'Opus 5.5', effort: 'high' } });
    expect(app.core.runsOn(claude)).toEqual({ harness: 'Claude', model: 'Opus 5.5', effort: 'high' });
    expect(app.core.runsOn({ ...claude, config: { model: 'sonnet', modelLabel: 'Sonnet 5.5', effort: 'low' } })).toEqual({ harness: 'Claude', model: 'Sonnet 5.5', effort: 'low' });
    app.core.learnDefaults('codex', { ok: true, detail: '', models: [], defaults: { model: 'GPT-A', modelEfforts: { '': 'medium', 'gpt-b': 'low' } } });
    const codex = { ...claude, kind: 'codex' as const };
    expect(app.core.runsOn(codex)).toEqual({ harness: 'Codex', model: 'GPT-A', effort: 'medium' });
    expect(app.core.runsOn({ ...codex, config: { model: 'gpt-b' } })).toEqual({ harness: 'Codex', model: 'gpt-b', effort: 'low' });
    // An ACP agent is named after the runtime its command starts.
    const hermes = { ...claude, kind: 'acp' as const, config: { command: 'hermes -p default acp', model: 'anthropic/claude-opus-5-5', modelLabel: 'Anthropic · claude-opus-5-5' } };
    expect(app.core.runsOn(hermes)).toEqual({ harness: 'Hermes', model: 'Anthropic · claude-opus-5-5', detail: 'hermes' });
    await app.api('DELETE', `/api/agents/${tool.id}`);
  });

  test('commands are named after the runtime they start', () => {
    expect(programHarness('agy acp', 'ACP')).toBe('Antigravity');
    expect(programHarness('/usr/local/bin/cursor-agent acp', 'ACP')).toBe('Cursor');
    expect(programHarness('HERMES_HOME=/tmp hermes -p default acp', 'ACP')).toBe('Hermes');
    expect(programHarness('npx -y @zed-industries/claude-code-acp@0.5', 'ACP')).toBe('Claude');
    expect(programHarness('myagent --acp', 'ACP')).toBe('Myagent');
    expect(programHarness('', 'ACP')).toBe('ACP');
  });

  test('validates names and settings', async () => {
    expect((await create({ name: 'grok', kind: 'command', config: { command: 'cat' } })).error).toMatch(/already have/);
    expect((await create({ name: 'NoCommand', kind: 'command', config: {} })).error).toMatch(/command/);
    // Connecting checks first, so an agent that cannot run is never saved.
    expect((await create({ name: 'Ghost', kind: 'command', config: { command: 'no-such-agent-xyz --go' } })).error).toMatch(/not installed/);
    expect((await create({ name: 'Down', kind: 'openai', config: { baseUrl: `http://127.0.0.1:${fakeApi.port}/v1`, apiKey: 'wrong' } })).error).toMatch(/API key/);
    expect(app.core.store.findAgent('Ghost') ?? app.core.store.findAgent('Down')).toBeNull();
    expect((await create({ name: 'Odd', kind: 'telepathy', config: {} })).error).toBeTruthy();
  });

  test('connecting an API lists its models, and the model is chosen afterwards', async () => {
    const config = { baseUrl: `http://127.0.0.1:${fakeApi.port}/v1`, apiKey: 'sk-test' };
    const created = await (await app.api('POST', '/api/agents', { name: 'Picky', kind: 'openai', config })).json() as { agent: PublicAgent; check: { ok: boolean; models: { id: string }[] } };
    expect(created.check).toMatchObject({ ok: true, models: [{ id: 'model-a' }, { id: 'model-b' }] });
    expect(created.agent.config.model).toBeUndefined();
    expect(await (await app.api('GET', `/api/agents/${created.agent.id}/models`)).json()).toMatchObject({ ok: true, models: [{ id: 'model-a' }, { id: 'model-b' }] });
    await app.api('PATCH', `/api/agents/${created.agent.id}`, { config: { ...config, model: 'model-a' } });
    expect(app.core.store.agent(created.agent.id)!.config.model).toBe('model-a');
    await app.api('DELETE', `/api/agents/${created.agent.id}`);
  });

  test('checks an API connection and lists its models', async () => {
    const config = { baseUrl: `http://127.0.0.1:${fakeApi.port}/v1`, apiKey: 'sk-test' };
    expect(await (await app.api('POST', '/api/agents/test', { kind: 'openai', config })).json()).toMatchObject({ ok: true, models: [{ id: 'model-a', label: 'model-a' }, { id: 'model-b' }] });
    expect(await (await app.api('POST', '/api/agents/test', { kind: 'openai', config: { ...config, apiKey: 'wrong' } })).json()).toMatchObject({ ok: false });
    // Editing an agent without retyping the key uses the saved one.
    const lead = app.core.store.findAgent('Grok')!;
    expect(await (await app.api('POST', '/api/agents/test', { kind: 'openai', id: lead.id, config: { baseUrl: config.baseUrl } })).json()).toMatchObject({ ok: true });
    await app.api('PATCH', `/api/agents/${lead.id}`, { config: { baseUrl: config.baseUrl, model: 'model-b' } });
    expect(app.core.store.agent(lead.id)!.config).toMatchObject({ apiKey: 'sk-test', model: 'model-b' });
  });
});

describe('chatting', () => {
  test('a command-line agent replies, and what it changed is saved as its version', async () => {
    const agent = await create({ name: 'Scribe', kind: 'command', config: { command: 'cat > /dev/null; echo "<p>hi</p>" > made-by-scribe.html; printf "Added a page for %s." "$KANSEI_AGENT_NAME"' } });
    const sent = await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Make me a page\nplease' });
    expect(sent.status).toBe(201);
    const messages = await settled(agent.id);
    expect(messages.map((message) => [message.role, message.status, message.text])).toEqual([
      ['user', 'done', 'Make me a page\nplease'], ['agent', 'done', 'Added a page for Scribe.'],
    ]);
    const commit = (await app.core.workspace.versions.log(1))[0]!;
    expect(messages[1]!.commit).toBe(commit.hash);
    expect(commit).toMatchObject({ author: 'Scribe', subject: 'Make me a page', files: [{ status: 'A', path: 'made-by-scribe.html' }] });
    expect(app.events.filter((event) => event.type === 'message.delta').length).toBeGreaterThan(0);
  });

  test('a failing agent shows the error instead of hanging', async () => {
    const agent = await create({ name: 'Broken', kind: 'command', config: { command: 'echo "no credits left" >&2; exit 3' } });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'hello' });
    const reply = (await settled(agent.id)).at(-1)!;
    expect(reply).toMatchObject({ status: 'error', error: 'no credits left' });
    expect(app.core.runs.isBusy(agent.id)).toBe(false);
  });

  test('a failed reply can be retried in place, and only the newest one', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'kansei-retry-')), 'tried');
    const agent = await create({ name: 'Flaky', kind: 'command', config: { command: `cat > /dev/null; if [ -f ${flag} ]; then echo "worked"; else touch ${flag}; echo "timed out" >&2; exit 1; fi` } });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'try this' });
    const failed = (await settled(agent.id)).at(-1)!;
    expect(failed).toMatchObject({ status: 'error', error: 'timed out' });
    // A message that did not fail cannot be retried.
    const question = (await messagesOf(agent.id))[0]!;
    expect((await app.api('POST', `/api/messages/${question.id}/retry`, {})).status).toBe(409);

    expect((await app.api('POST', `/api/messages/${failed.id}/retry`, {})).status).toBe(200);
    const messages = await until(async () => {
      const current = await messagesOf(agent.id);
      return current.at(-1)?.status === 'done' && !app.core.runs.isBusy(agent.id) ? current : null;
    });
    expect(messages.map((message) => [message.id, message.status, message.text, message.error])).toEqual([
      [question.id, 'done', 'try this', null], [failed.id, 'done', 'worked', null],
    ]);
    expect((await app.api('POST', `/api/messages/${failed.id}/retry`, {})).status).toBe(409);
  });

  test('a running turn can be stopped, and the chat can be cleared', async () => {
    const agent = await create({ name: 'Slow', kind: 'command', config: { command: 'echo started; sleep 30; echo finished' } });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'take your time' });
    await until(() => app.core.runs.liveMessage(agent.id)?.text.includes('started'));
    // A page that loads mid-turn sees the text written so far.
    expect((await messagesOf(agent.id)).at(-1)).toMatchObject({ status: 'streaming', text: 'started\n' });
    expect((await app.api('POST', `/api/agents/${agent.id}/clear`, {})).status).toBe(409);
    await app.api('POST', `/api/agents/${agent.id}/stop`, {});
    expect((await settled(agent.id)).at(-1)).toMatchObject({ status: 'stopped', text: 'started' });
    await app.api('POST', `/api/agents/${agent.id}/clear`, {});
    expect(await messagesOf(agent.id)).toEqual([]);
  });

  test('a page read mid-turn says which events it already shows', async () => {
    const agent = await create({ name: 'Streamer', kind: 'command', config: { command: 'echo one; sleep 1; echo two; sleep 30' } });
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'go' });
    await until(() => app.core.runs.liveMessage(agent.id)?.text.includes('one'));
    const page = (await (await app.api('GET', `/api/agents/${agent.id}/messages`)).json()) as MessagePage;
    const reply = page.messages.at(-1)!;
    expect(reply.status).toBe('streaming');
    const deltas = () => app.events.filter((event) => event.type === 'message.delta' && (event.data as { id: string }).id === reply.id);
    const text = (events: ReturnType<typeof deltas>) => events.map((event) => (event.data as { delta: string }).delta).join('');
    // The page has every event numbered up to its own, and no other.
    expect(page.event).toBe(app.events.at(-1)!.id);
    expect(text(deltas().filter((event) => event.id <= page.event!))).toBe(reply.text);
    await until(() => app.core.runs.liveMessage(agent.id)?.text.includes('two'));
    const later = deltas().filter((event) => event.id > page.event!);
    expect(later.length).toBeGreaterThan(0);
    expect(reply.text + text(later)).toBe(app.core.runs.liveMessage(agent.id)!.text);
    await app.api('POST', `/api/agents/${agent.id}/stop`, {});
    await settled(agent.id);
  });

  test('an API agent edits the workspace through tools', async () => {
    const grok = app.core.store.findAgent('Grok')!;
    apiCalls.length = 0;
    script = [
      { tool: 'workspace_write_file', args: { path: 'widgets/quote/quote.html', content: '<blockquote>Stay curious.</blockquote>' } },
      { tool: 'workspace_read_file', args: { path: '../kansei.db' } },
      { text: 'Added a quote widget.' },
    ];
    await app.api('POST', `/api/agents/${grok.id}/messages`, { text: 'Add a quote widget' });
    const reply = (await settled(grok.id)).at(-1)!;
    expect(reply).toMatchObject({ status: 'done', text: 'Added a quote widget.' });
    expect(reply.activity).toEqual([{ label: 'Wrote', detail: 'widgets/quote/quote.html' }, { label: 'Read', detail: '../kansei.db' }]);
    expect(app.core.workspace.read('widgets/quote/quote.html')).toContain('Stay curious');
    expect(reply.commit).toBeTruthy();
    // The model was told about the workspace and offered the file tools; the escape attempt came back as an error it can read.
    expect(apiCalls[0]!.messages[0]!.content).toContain('The Workspace');
    expect(apiCalls[0]!.tools!.map((tool) => tool.function.name)).toContain('workspace_edit_file');
    expect(apiCalls[2]!.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringMatching(/not allowed/) });
  });
});

describe('lead agent', () => {
  test('the lead reads other chats and messages another agent; that agent answers in its own chat', async () => {
    const grok = app.core.store.findAgent('Grok')!;
    const scribe = app.core.store.findAgent('Scribe')!;
    apiCalls.length = 0;
    script = [
      { tool: 'read_agent_chat', args: { agent: 'scribe' } },
      { tool: 'message_agent', args: { agent: 'Scribe', message: 'Please add a footer.', wait: true } },
      { text: 'Scribe added it.' },
    ];
    await app.api('POST', `/api/agents/${grok.id}/messages`, { text: 'Ask Scribe for a footer' });
    const reply = (await settled(grok.id)).at(-1)!;
    expect(reply.text).toBe('Scribe added it.');
    expect(reply.activity).toEqual([{ label: 'Read chat with', detail: 'scribe' }, { label: 'Messaged', detail: 'Scribe' }]);

    // The lead's turn starts with a digest of the other chats.
    expect(apiCalls[0]!.messages.at(-1)!.content).toMatch(/You are the lead agent\.[\s\S]*Scribe \(idle\): last message/);
    // It read Scribe's chat, then got Scribe's reply back as the tool result.
    expect(apiCalls[1]!.messages.at(-1)!.content).toContain('Owner: Make me a page');
    expect(apiCalls[2]!.messages.at(-1)!.content).toBe('Scribe replied:\n\nAdded a page for Scribe.');

    // The exchange is visible in Scribe's chat, marked as coming from the lead.
    const thread = await messagesOf(scribe.id);
    expect(thread.slice(-2).map((message) => [message.role, message.fromAgentId, message.text])).toEqual([
      ['peer', grok.id, 'Please add a footer.'], ['agent', null, 'Added a page for Scribe.'],
    ]);
    expect((await messagesOf(grok.id)).filter((message) => message.fromAgentId === scribe.id)).toEqual([]);
  });

  test('other agents cannot read or message other chats, over MCP either', async () => {
    const scribe = app.core.store.findAgent('Scribe')!;
    const grok = app.core.store.findAgent('Grok')!;
    const names = async (token: string) => ((await app.mcp(token, 'tools/list')).result.tools as { name: string }[]).map((tool) => tool.name);
    expect(await names(scribe.token)).toEqual(['workspace_info', 'workspace_history', 'workspace_logs', 'list_agents', 'set_background', 'set_appearance', 'message_lead', 'ask_user', 'request_approval', 'show', 'request_secret', 'share_secret']);
    expect(await names(grok.token)).toEqual(expect.arrayContaining(['workspace_write_file', 'read_agent_chat', 'message_agent']));
    const denied = await app.mcp(scribe.token, 'tools/call', { name: 'read_agent_chat', arguments: { agent: 'Grok' } });
    expect(denied.result).toMatchObject({ isError: true });

    // Making Scribe the lead moves the cross-chat tools with the role.
    await app.api('POST', '/api/lead', { agentId: scribe.id });
    expect(await names(scribe.token)).toContain('message_agent');
    expect(await names(grok.token)).not.toContain('message_agent');
    expect(await names(scribe.token)).not.toContain('message_lead');
    const chat = await app.mcp(scribe.token, 'tools/call', { name: 'read_agent_chat', arguments: { agent: 'Grok', limit: 2 } });
    expect(chat.result.content[0].text).toContain('Grok: Scribe added it.');
    const self = await app.mcp(scribe.token, 'tools/call', { name: 'message_agent', arguments: { agent: 'Scribe', message: 'hi me' } });
    expect(self.result).toMatchObject({ isError: true });
  });

  test('other agents write back to the lead, and an external app\'s answer to the lead goes back to it', async () => {
    const grok = app.core.store.findAgent('Grok')!;
    const scribe = app.core.store.findAgent('Scribe')!;
    await app.api('POST', '/api/lead', { agentId: grok.id });

    // Scribe reports back on its own: the message lands in Grok's chat, and Grok takes a turn on it.
    apiCalls.length = 0;
    script = [{ text: 'Noted.' }];
    const sent = await app.mcp(scribe.token, 'tools/call', { name: 'message_lead', arguments: { message: 'The footer is done.' } });
    expect(sent.result.content[0].text).toBe('Delivered to Grok. Do not wait for an answer.');
    const thread = await settled(grok.id);
    expect(thread.slice(-2).map((message) => [message.role, message.fromAgentId, message.text])).toEqual([
      ['peer', scribe.id, 'The footer is done.'], ['agent', null, 'Noted.'],
    ]);
    expect(apiCalls[0]!.messages.at(-1)!.content).toContain('[From Scribe] The footer is done.');
    expect(apiCalls[0]!.messages[0]!.content).toContain('The other agents can also write to you.');

    // An external app answers the lead with post_reply, and the answer comes back to the lead as a new turn.
    const dots = await create({ name: 'Dots', kind: 'mcp', config: {} });
    const token = dots.mcpUrl!.split('/').pop()!;
    script = [{ tool: 'message_agent', args: { agent: 'Dots', message: 'What is on the list?', wait: true } }, { text: 'Asked Dots.' }];
    await app.api('POST', `/api/agents/${grok.id}/messages`, { text: 'Ask Dots what is on the list' });
    await settled(grok.id);
    expect(apiCalls.at(-1)!.messages.at(-1)!.content).toContain('Its reply will arrive in your chat');
    const inbox = await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} });
    expect(inbox.result.content[0].text).toContain('Grok (lead) to Dots: What is on the list?');
    script = [{ text: 'Dots says milk.' }];
    const posted = await app.mcp(token, 'tools/call', { name: 'post_reply', arguments: { text: 'Milk.' } });
    expect(posted.result.content[0].text).toBe('Posted, and sent back to Grok, who asked.');
    const after = await settled(grok.id);
    expect(after.slice(-2).map((message) => [message.role, message.fromAgentId, message.text])).toEqual([
      ['peer', dots.id, 'Milk.'], ['agent', null, 'Dots says milk.'],
    ]);
    // A reply to the owner stays in the app's chat.
    await app.api('POST', `/api/agents/${dots.id}/messages`, { text: 'Thanks' });
    expect((await app.mcp(token, 'tools/call', { name: 'post_reply', arguments: { text: 'Welcome.' } })).result.content[0].text).toBe('Posted.');

    // Agents cannot keep the lead busy forever: after MAX_RELAYED messages, they wait for the owner.
    for (let sent = 0; sent < MAX_RELAYED; sent += 1) {
      expect((await app.mcp(scribe.token, 'tools/call', { name: 'message_lead', arguments: { message: `Update ${sent}` } })).result.isError).toBe(false);
    }
    const capped = await app.mcp(scribe.token, 'tools/call', { name: 'message_lead', arguments: { message: 'One more' } });
    expect(capped.result).toMatchObject({ isError: true });
    expect(capped.result.content[0].text).toMatch(/Wait for the owner/);
    await settled(grok.id);
    await app.api('POST', `/api/agents/${grok.id}/messages`, { text: 'carry on' });
    await settled(grok.id);
    expect((await app.mcp(scribe.token, 'tools/call', { name: 'message_lead', arguments: { message: 'One more' } })).result.isError).toBe(false);
    await settled(grok.id);

    await app.api('POST', '/api/lead', { agentId: scribe.id });
  });
});

describe('message_agent replies in chat', () => {
  let chatApp: TestApp;
  let lead: Agent;
  let worker: Agent;
  let release: PromiseWithResolvers<void>;
  let answer: Adapter;

  beforeEach(async () => {
    chatApp = await createTestApp();
    const { store, runs } = chatApp.core;
    lead = store.createAgent({ name: 'Agent A', kind: 'command', config: {} });
    worker = store.createAgent({ name: 'Scribe', kind: 'command', config: {} });
    store.setSetting('leadAgentId', lead.id);
    release = Promise.withResolvers<void>();
    answer = async ({ onText }) => {
      await release.promise;
      onText('The footer is ready.');
    };
    runs.adapters.command = async (input) => {
      if (input.agent.id === worker.id) return answer(input);
      if (input.prompt.endsWith('Ask Scribe for a footer.')) {
        const result = await input.tools.call('message_agent', { agent: worker.name, message: 'Add a footer.' });
        input.onText(result.text);
      } else input.onText('Noted.');
    };
  });

  afterEach(async () => {
    release.resolve();
    try {
      await until(() => !chatApp.core.runs.isBusy(worker.id) && !chatApp.core.runs.isBusy(lead.id));
    } finally { chatApp.close(); }
  });

  const leadChat = () => chatApp.core.store.messages(lead.id, 20);
  const relayed = () => leadChat().filter((message) => message.fromAgentId === worker.id);
  const send = () => chatApp.mcp(lead.token, 'tools/call', { name: 'message_agent', arguments: { agent: worker.name, message: 'Add a footer.', wait: false } });
  const expectRelayed = async (text: string) => {
    await until(() => relayed().length && !chatApp.core.runs.isBusy(lead.id));
    expect(relayed()).toEqual([expect.objectContaining({ role: 'peer', fromAgentId: worker.id, text })]);
    expect(leadChat().at(-1)).toMatchObject({ role: 'agent', text: 'Noted.' });
  };
  const expectMessageLeadRefused = async () => {
    await until(() => chatApp.core.runs.answering(worker.id));
    const refused = await chatApp.mcp(worker.token, 'tools/call', { name: 'message_lead', arguments: { message: 'Also, hi.' } });
    expect(refused.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('already goes back') }] });
  };

  test('the default lets the lead finish its turn and read a follow-up before the reply arrives', async () => {
    const { runs } = chatApp.core;
    await runs.send(lead.id, 'Ask Scribe for a footer.').reply;
    expect(leadChat().at(-1)?.text).toBe('Delivered to Scribe. Its reply will arrive in your chat as a message from Scribe when it is done.');
    expect(runs.isBusy(worker.id)).toBe(true);
    expect(relayed()).toEqual([]);
    await expectMessageLeadRefused();
    expect(await runs.send(lead.id, 'I have a follow-up.').reply).toMatchObject({ text: 'Noted.' });
    expect(runs.isBusy(worker.id)).toBe(true);
    release.resolve();
    await expectRelayed('The footer is ready.');
  });

  test('a reply wakes the lead after its turn has ended, with the reply as the message', async () => {
    const { runs } = chatApp.core;
    const prompts: string[] = [];
    const run = runs.adapters.command!;
    runs.adapters.command = (input) => {
      if (input.agent.id === lead.id) prompts.push(input.prompt);
      return run(input);
    };
    await runs.send(lead.id, 'Ask Scribe for a footer.').reply;
    expect(runs.isBusy(lead.id)).toBe(false);
    expect(prompts).toHaveLength(1);
    release.resolve();
    await expectRelayed('The footer is ready.');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEndWith('[From Scribe] The footer is ready.');
  });

  test('a reply that arrives while the lead works starts its next turn', async () => {
    const { runs } = chatApp.core;
    const working = Promise.withResolvers<void>();
    const run = runs.adapters.command!;
    runs.adapters.command = async (input) => {
      if (input.agent.id === lead.id && input.prompt.endsWith('Something long.')) await working.promise;
      return run(input);
    };
    await runs.send(lead.id, 'Ask Scribe for a footer.').reply;
    const long = runs.send(lead.id, 'Something long.').reply;
    release.resolve();
    await until(() => relayed().length);
    expect(relayed()[0]).toMatchObject({ status: 'queued' });
    working.resolve();
    await long;
    await expectRelayed('The footer is ready.');
  });

  test('message_lead wakes an idle lead', async () => {
    expect((await chatApp.mcp(worker.token, 'tools/call', { name: 'message_lead', arguments: { message: 'The build is done.' } })).result.isError).toBe(false);
    await expectRelayed('The build is done.');
  });

  test('a busy agent: the sender is told how many turns are ahead and who is idle', async () => {
    const { runs, store } = chatApp.core;
    const text = async () => (await send()).result.content[0].text as string;
    const busy = (turns: string, idle: string) => `Delivered to Scribe. Scribe is busy: this message is queued behind ${turns}, and will still run. ${idle} Its reply will arrive in your chat as a message from Scribe when it is done.`;
    const first = runs.send(worker.id, 'Do this first.');
    // Counted right away too, before the turn has begun.
    expect(await text()).toBe(busy('1 turn', 'No other agent is idle.'));
    await until(() => runs.answering(worker.id));
    // An external app picks messages up itself, so it is not offered; nor is the sender or a busy agent.
    store.createAgent({ name: 'Dots', kind: 'mcp', config: {} });
    const web = store.createAgent({ name: 'Web', kind: 'codex', config: {} });
    expect(await text()).toBe(busy('2 turns', 'Idle now, for other work: Web (Codex).'));
    // One taken back no longer counts.
    const queued = store.messages(worker.id, 20).filter((message) => message.status === 'queued');
    expect((await chatApp.api('POST', `/api/messages/${queued[0]!.id}/cancel`, {})).ok).toBe(true);
    expect(await text()).toBe(busy('2 turns', 'Idle now, for other work: Web (Codex).'));
    // Waiting for it says the same, when its turn has still not come.
    const tools = toolsFor(chatApp.core, lead, { fileTools: false, messageAgentTimeoutMs: 25 });
    expect((await tools.call('message_agent', { agent: worker.name, message: 'Quick one?', wait: true })).text)
      .toBe(`No reply after 0.025 seconds. ${busy('3 turns', 'Idle now, for other work: Web (Codex).').replace('Delivered to Scribe. ', '')}`);
    const codex = Promise.withResolvers<void>();
    runs.adapters.codex = () => codex.promise;
    const other = runs.send(web.id, 'Work.');
    expect(await text()).toBe(busy('4 turns', 'No other agent is idle.'));
    codex.resolve();
    release.resolve();
    await Promise.all([first.reply, other.reply]);
  });

  test('a busy agent: turns reserved before it starts count, in the order they run', async () => {
    const { runs } = chatApp.core;
    const tools = toolsFor(chatApp.core, lead, { fileTools: false, messageAgentTimeoutMs: 25 });
    const order: string[] = [];
    answer = async ({ prompt, onText }) => { order.push(prompt.split('\n').at(-1)!); await release.promise; onText('Done.'); };
    // All in one go, so not even the first turn has begun when the fourth is sent.
    for (const text of ['First', 'Second', 'Third']) runs.send(worker.id, text);
    expect(runs.liveMessage(worker.id)).toBeNull();
    expect(runs.turnsAhead(worker.id)).toBe(3);
    const fourth = await tools.call('message_agent', { agent: worker.name, message: 'Fourth' });
    expect(fourth.text).toContain('queued behind 3 turns');
    // The same once the first turn has begun, and a turn's end takes one off.
    await until(() => runs.liveMessage(worker.id));
    expect(runs.turnsAhead(worker.id)).toBe(4);
    const peer = chatApp.core.store.messages(worker.id, 20).find((message) => message.text === 'Fourth')!;
    expect(runs.turnsAhead(worker.id, peer.id)).toBe(3);
    release.resolve();
    await until(() => order.length === 4 && !runs.isBusy(worker.id) && !runs.isBusy(lead.id));
    expect(order.map((line) => line.replace(/^\[From .*?\] /, ''))).toEqual(['First', 'Second', 'Third', 'Fourth']);
    expect(runs.turnsAhead(worker.id)).toBe(0);
  });

  test('a busy agent: between two turns, the count is what is still to run', async () => {
    const { runs, store } = chatApp.core;
    const ahead: number[] = [];
    const replies = ['First', 'Second', 'Third'].map((text) => runs.send(worker.id, text).reply);
    for (const reply of replies) void reply.then(() => ahead.push(runs.turnsAhead(worker.id)));
    release.resolve();
    await Promise.all(replies);
    await until(() => ahead.length === 3);
    expect(ahead).toEqual([2, 1, 0]);
    // Handoff notes hold a place too, from the moment they are asked for.
    runs.newSession(worker.id, true);
    expect(runs.liveMessage(worker.id)).toBeNull();
    expect(runs.turnsAhead(worker.id)).toBe(1);
    await until(() => !runs.isBusy(worker.id));
    expect(runs.turnsAhead(worker.id)).toBe(0);
    expect(store.messages(worker.id, 1)[0]).toMatchObject({ role: 'session', status: 'done' });
  });

  test('every agent is told not to wait inside a turn, and new workspaces say so too', async () => {
    const { core } = chatApp;
    const rules = ['Never wait inside a turn', 'Long jobs:', 'end your turn', 'Run independent tool calls together'];
    const kinds = ['claude-code', 'codex', 'openai', 'command', 'acp'] as const;
    for (const kind of kinds) {
      const system = systemPrompt(core, core.store.createAgent({ name: `A ${kind}`, kind, config: {} }));
      for (const rule of rules) expect(system).toContain(rule);
    }
    const written = core.workspace.read('AGENTS.md');
    for (const rule of rules) expect(written).toContain(rule);
    expect(systemPrompt(core, lead)).toContain('do not sleep or check for the reply');
    const tool = toolsFor(core, lead, { fileTools: false }).definitions.find((definition) => definition.name === 'message_agent')!;
    expect(tool.description).toContain('never sleep or poll');
  });

  test('wait: true falls back to the lead chat on timeout', async () => {
    const tools = toolsFor(chatApp.core, lead, { fileTools: false, messageAgentTimeoutMs: 25 });
    const result = await tools.call('message_agent', { agent: worker.name, message: 'Add a footer.', wait: true });
    expect(result).toMatchObject({ isError: false, text: expect.stringMatching(/^Scribe is still working after .*Its reply will arrive in your chat/) });
    expect(relayed()).toEqual([]);
    await expectMessageLeadRefused();
    release.resolve();
    await expectRelayed('The footer is ready.');
  });

  test('wait: false relays a stopped reply with its partial text', async () => {
    answer = async ({ onText }) => { onText('Started the footer.'); await release.promise; };
    expect((await send()).result.isError).toBe(false);
    await until(() => chatApp.core.runs.liveMessage(worker.id)?.text);
    expect((await chatApp.api('POST', `/api/agents/${worker.id}/stop`, {})).ok).toBe(true);
    release.resolve();
    await expectRelayed("Scribe's reply was stopped by the owner. Partial reply:\n\nStarted the footer.");
  });

  test('wait: false relays a notice for an empty or failed reply', async () => {
    answer = async () => {};
    expect((await send()).result.isError).toBe(false);
    await expectRelayed('Scribe did not reply.');
    answer = async () => { throw new Error('Could not write the footer.'); };
    expect((await send()).result.isError).toBe(false);
    await until(() => relayed().length === 2 && !chatApp.core.runs.isBusy(lead.id));
    expect(relayed().at(-1)).toMatchObject({ role: 'peer', text: 'Scribe failed: Could not write the footer.' });
  });

  describe('after agents have messaged the lead MAX_RELAYED times since the owner last wrote', () => {
    /** Every message agents have sent the lead, in the order they stand in its chat. */
    const fromAgents = () => chatApp.core.store.messages(lead.id, 100).filter((message) => message.role === 'peer');
    const prompts: string[] = [];
    const notices = () => chatApp.core.store.messages(lead.id, 100).flatMap((message) => message.parts.flatMap((part) => (
      part.type === 'prompt' ? [{ messageId: message.id, part }] : [])));
    const answerNotice = (answers: unknown) => {
      const { messageId, part } = notices().at(-1)!;
      return chatApp.api('POST', `/api/messages/${messageId}/prompts/${part.id}`, answers ? { answers } : { dismiss: true });
    };
    const proceed = () => answerNotice({ decision: { options: ['continue'] } });
    const idle = () => until(() => !chatApp.core.runs.isBusy(worker.id) && !chatApp.core.runs.isBusy(lead.id));
    const told = (text: string) => prompts.filter((prompt) => prompt.endsWith(text)).length;

    beforeEach(async () => {
      const { runs } = chatApp.core;
      prompts.length = 0;
      let replies = 0;
      answer = async ({ onText }) => { onText(`Report ${replies += 1}.`); };
      runs.adapters.command = async (input) => {
        if (input.agent.id === worker.id) return answer(input);
        prompts.push(input.prompt);
        input.onText('Noted.');
      };
      for (let sent = 0; sent < MAX_RELAYED; sent += 1) {
        expect((await chatApp.mcp(worker.token, 'tools/call', { name: 'message_lead', arguments: { message: `Update ${sent}.` } })).result.isError).toBe(false);
      }
      await idle();
      expect(told(`Update ${MAX_RELAYED - 1}.`)).toBe(1);
    });

    test('replies to briefs are kept and the owner is asked once, and one click delivers them all', async () => {
      const { runs, store } = chatApp.core;
      await send();
      await idle();
      await send();
      await idle();
      // Both replies are in the lead's chat, waiting; the lead takes no turn on them yet.
      expect(fromAgents().slice(MAX_RELAYED).map(({ text, status, fromAgentId }) => [text, status, fromAgentId])).toEqual([
        ['Report 1.', 'queued', worker.id], ['Report 2.', 'queued', worker.id],
      ]);
      expect(told('Report 1.')).toBe(0);
      expect(notices()).toHaveLength(1);
      expect(notices()[0]!.part).toMatchObject({ state: 'open', title: '2 agent messages are waiting. Continue?' });
      // It stands below what waits, is on the lead's row, and reached the owner's devices once.
      expect(store.messages(lead.id, 100).at(-1)!.id).toBe(notices()[0]!.messageId);
      expect(chatApp.core.agentState(store.agent(lead.id)!)).toBe('asking');
      expect(chatApp.events.filter((event) => event.type === 'notify' && (event.data as { agentId: string }).agentId === lead.id && (event.data as { kind: string }).kind === 'question')).toHaveLength(1);

      expect((await proceed()).status).toBe(200);
      await until(() => told('Report 2.'));
      await idle();
      expect([told('Report 1.'), told('Report 2.')]).toEqual([1, 1]);
      expect(fromAgents().slice(MAX_RELAYED).map(({ status }) => status)).toEqual(['done', 'done']);
      expect(notices()[0]!.part).toMatchObject({ state: 'answered' });
      expect(runs.isAsking(lead.id)).toBe(false);
      // The click counts as the owner writing: replies flow again.
      await send();
      await until(() => told('Report 3.'));
      expect(notices()).toHaveLength(1);
    });

    test('the owner writing delivers them too, after what the owner wrote', async () => {
      await send();
      await idle();
      expect(told('Report 1.')).toBe(0);
      await chatApp.api('POST', `/api/agents/${lead.id}/messages`, { text: 'Change of plan.' });
      await until(() => told('Report 1.'));
      await idle();
      expect(prompts.slice(-2).map((prompt) => prompt.split('\n\n').at(-1))).toEqual(['Change of plan.', '[From Scribe] Report 1.']);
      expect(notices().map(({ part }) => part.state)).toEqual(['answered']);
    });

    test('the lead is told what waits if it takes a turn meanwhile', async () => {
      const { turnContext } = await import('../src/server/context.ts');
      const agent = () => chatApp.core.store.agent(lead.id)!;
      expect(await turnContext(chatApp.core, agent())).not.toContain('waiting for the owner');
      await send();
      await idle();
      expect(await turnContext(chatApp.core, agent())).toContain('1 message from other agents is waiting for the owner');
    });

    test('a dismissed notice keeps them waiting, and the next reply asks again', async () => {
      await send();
      await idle();
      expect((await answerNotice(null)).status).toBe(200);
      expect(fromAgents().at(-1)).toMatchObject({ text: 'Report 1.', status: 'queued' });
      expect(told('Report 1.')).toBe(0);
      await send();
      await idle();
      expect(notices().map(({ part }) => part.state)).toEqual(['dismissed', 'open']);
      await proceed();
      await until(() => told('Report 2.'));
      await idle();
      expect([told('Report 1.'), told('Report 2.')]).toEqual([1, 1]);
    });

    test('taking a waiting reply back, or clearing the chat, closes the notice', async () => {
      const { runs, store } = chatApp.core;
      await send();
      await idle();
      expect((await chatApp.api('POST', `/api/messages/${fromAgents().at(-1)!.id}/cancel`, {})).ok).toBe(true);
      expect(notices().at(-1)!.part.state).toBe('expired');
      expect(runs.isAsking(lead.id)).toBe(false);
      await send();
      await idle();
      expect(runs.isAsking(lead.id)).toBe(true);
      expect((await chatApp.api('POST', `/api/agents/${lead.id}/clear`, {})).ok).toBe(true);
      expect(runs.isAsking(lead.id)).toBe(false);
      await runs.send(lead.id, 'Hello').reply;
      expect(store.messages(lead.id, 100).map(({ text }) => text)).toEqual(['Hello', 'Noted.']);
    });

    test("an external app's answer to the lead is kept as well", async () => {
      const { store, runs } = chatApp.core;
      const dots = store.createAgent({ name: 'Dots', kind: 'mcp', config: {} });
      runs.send(dots.id, 'What is on the list?', lead);
      const posted = await chatApp.mcp(dots.token, 'tools/call', { name: 'post_reply', arguments: { text: 'Milk.' } });
      expect(posted.result.content[0].text).toBe('Posted. Agent A gets it once the owner lets the agents go on.');
      expect(fromAgents().at(-1)).toMatchObject({ text: 'Milk.', status: 'queued', fromAgentId: dots.id });
      await proceed();
      await until(() => told('Milk.'));
    });

    describe('and Kansei restarts', () => {
      /** Stops Kansei and starts it again on the same data folder. */
      const restart = async () => {
        const { adapters } = chatApp.core.runs;
        const { home } = chatApp.core.config;
        chatApp.core.stop();
        chatApp = await createTestApp({}, { home });
        chatApp.core.runs.adapters = adapters;
      };
      const waiting = () => fromAgents().slice(MAX_RELAYED).map(({ text, status, error }) => [text, status, error]);
      const questions = () => chatApp.events.filter((event) => event.type === 'notify' && (event.data as { kind: string }).kind === 'question').length;

      test('the replies still wait, the same notice is open, and Continue delivers each once', async () => {
        await send();
        await idle();
        await send();
        await idle();
        const before = notices();
        await restart();
        await restart();
        expect(waiting()).toEqual([['Report 1.', 'queued', null], ['Report 2.', 'queued', null]]);
        expect(notices()).toEqual(before);
        expect(chatApp.core.agentState(chatApp.core.store.agent(lead.id)!)).toBe('asking');
        // The owner was told of it already.
        expect(questions()).toBe(0);
        expect((await proceed()).status).toBe(200);
        await until(() => told('Report 2.'));
        await idle();
        expect([told('Report 1.'), told('Report 2.')]).toEqual([1, 1]);
        expect(waiting()).toEqual([['Report 1.', 'done', null], ['Report 2.', 'done', null]]);
        expect(notices().map(({ part }) => part.state)).toEqual(['answered']);
        // Nothing comes back with the next restart.
        await restart();
        expect(chatApp.core.runs.isAsking(lead.id)).toBe(false);
        expect([told('Report 1.'), told('Report 2.')]).toEqual([1, 1]);
      });

      test('the owner writing delivers them', async () => {
        await send();
        await idle();
        await restart();
        await chatApp.api('POST', `/api/agents/${lead.id}/messages`, { text: 'Where were we?' });
        await until(() => told('Report 1.'));
        await idle();
        expect(prompts.slice(-2).map((prompt) => prompt.split('\n\n').at(-1))).toEqual(['Where were we?', '[From Scribe] Report 1.']);
        expect(notices().map(({ part }) => part.state)).toEqual(['answered']);
      });

      test('the limit still holds: a later reply waits behind them', async () => {
        await send();
        await idle();
        await restart();
        await send();
        await idle();
        expect(waiting().map(([text, status]) => [text, status])).toEqual([['Report 1.', 'queued'], ['Report 2.', 'queued']]);
        expect(notices().map(({ part }) => [part.state, part.title])).toEqual([['open', '2 agent messages are waiting. Continue?']]);
      });

      test('replies let through that the lead had not picked up yet wait again', async () => {
        await send();
        await idle();
        await send();
        await idle();
        // The lead is still on the first when Kansei stops.
        const busy = Promise.withResolvers<void>();
        const { adapters } = chatApp.core.runs;
        chatApp.core.runs.adapters = { ...adapters, command: async (input) => {
          prompts.push(input.prompt);
          await busy.promise;
        } };
        await proceed();
        await until(() => told('Report 1.'));
        chatApp.core.runs.adapters = adapters;
        const { home } = chatApp.core.config;
        const copy = mkdtempSync(join(tmpdir(), 'kansei-test-'));
        cpSync(home, copy, { recursive: true });
        busy.resolve();
        await idle();
        chatApp.close();
        chatApp = await createTestApp({}, { home: copy });
        chatApp.core.runs.adapters = adapters;
        prompts.length = 0;
        expect(waiting()).toEqual([['Report 1.', 'done', null], ['Report 2.', 'queued', null]]);
        expect(notices().map(({ part }) => [part.state, part.title])).toEqual([['answered', '2 agent messages are waiting. Continue?'], ['open', '1 agent message is waiting. Continue?']]);
        await proceed();
        await until(() => told('Report 2.'));
        await idle();
        expect([told('Report 1.'), told('Report 2.')]).toEqual([0, 1]);
      });

      test('a dismissed notice asks again, and a reply taken back stays gone', async () => {
        await send();
        await idle();
        await answerNotice(null);
        await restart();
        expect(notices().map(({ part }) => part.state)).toEqual(['dismissed', 'open']);
        expect((await chatApp.api('POST', `/api/messages/${fromAgents().at(-1)!.id}/cancel`, {})).ok).toBe(true);
        await restart();
        expect(waiting()).toEqual([]);
        expect(notices().map(({ part }) => part.state)).toEqual(['dismissed', 'expired']);
        expect(chatApp.core.runs.isAsking(lead.id)).toBe(false);
      });
    });

    test('a lead and an agent that keep answering each other still stop', async () => {
      const { runs } = chatApp.core;
      runs.adapters.command = async (input) => {
        if (input.agent.id === worker.id) return answer(input);
        prompts.push(input.prompt);
        await input.tools.call('message_agent', { agent: worker.name, message: 'And again.' });
      };
      prompts.length = 0;
      await chatApp.api('POST', `/api/agents/${lead.id}/messages`, { text: 'Go' });
      await until(() => notices().length);
      await idle();
      // The owner's own turn, and one for each message the limit lets through.
      expect(prompts).toHaveLength(1 + MAX_RELAYED);
      expect(fromAgents().at(-1)).toMatchObject({ status: 'queued' });
      // One click lets the waiting reply and another MAX_RELAYED through, then it stops again.
      await proceed();
      await until(() => notices().length === 2);
      await idle();
      expect(prompts).toHaveLength(2 + 2 * MAX_RELAYED);
    });
  });

  test('a reply goes to the agent that asked, whoever leads by then', async () => {
    const { store } = chatApp.core;
    expect((await send()).result.isError).toBe(false);
    store.setSetting('leadAgentId', worker.id);
    release.resolve();
    await until(() => relayed().length);
    expect(relayed()).toEqual([expect.objectContaining({ text: 'The footer is ready.' })]);
  });

  test('wait: false relays a notice when the owner takes back a queued message', async () => {
    const { runs, store } = chatApp.core;
    const first = runs.send(worker.id, 'Do this first.');
    expect((await send()).result.isError).toBe(false);
    const queued = store.messages(worker.id, 20).find((message) => message.role === 'peer')!;
    expect(queued.status).toBe('queued');
    expect((await chatApp.api('POST', `/api/messages/${queued.id}/cancel`, {})).ok).toBe(true);
    release.resolve();
    await first.reply;
    await expectRelayed('The owner took the message back before Scribe read it.');
  });
});

describe('MCP endpoint and external apps', () => {
  test('speaks enough MCP for a client to connect', async () => {
    const scribe = app.core.store.findAgent('Scribe')!;
    const init = await app.mcp(scribe.token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'kansei' } });
    expect((await app.api('POST', `/mcp/${scribe.token}`, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await app.mcp(scribe.token, 'nope')).error.code).toBe(-32601);
    expect((await app.api('POST', `/mcp/${'0'.repeat(48)}`, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect((await app.api('GET', `/mcp/${scribe.token}`)).status).toBe(405);
    const info = await app.mcp(scribe.token, 'tools/call', { name: 'workspace_info', arguments: {} });
    expect(info.result.content[0].text).toContain('index.html');
  });

  test('an external app collects its messages and posts replies itself', async () => {
    const muse = await create({ name: 'Muse', kind: 'mcp', config: {} });
    expect(muse.mcpUrl).toMatch(/\/mcp\/[0-9a-f]{48}$/);
    expect(muse.runsOn).toEqual({ harness: 'MCP' });
    const token = muse.mcpUrl!.split('/').pop()!;
    // The agent list names the app as it introduced itself.
    await app.mcp(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse-desktop', title: 'Muse', version: '2.4.1' } });
    expect(app.core.publicAgent(app.core.store.agent(muse.id)!).runsOn).toEqual({ harness: 'MCP', app: 'Muse 2.4.1' });
    await app.api('POST', `/api/agents/${muse.id}/messages`, { text: 'Draft a tagline' });
    expect((await messagesOf(muse.id))[0]).toMatchObject({ role: 'user', status: 'waiting' });
    expect(app.core.runs.isBusy(muse.id)).toBe(false);

    const inbox = await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} });
    expect(inbox.result.content[0].text).toContain('Owner: Draft a tagline');
    expect((await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} })).result.content[0].text).toBe('No new messages.');
    await app.mcp(token, 'tools/call', { name: 'workspace_write_file', arguments: { path: 'tagline.txt', content: 'Feel the work.' } });
    await app.mcp(token, 'tools/call', { name: 'post_reply', arguments: { text: 'Saved a tagline to the workspace.' } });
    const thread = await messagesOf(muse.id);
    expect(thread.map((message) => [message.role, message.status])).toEqual([['user', 'done'], ['agent', 'done']]);
    expect(thread[1]!.commit).toBeTruthy();
    expect((await app.core.workspace.versions.log(1))[0]).toMatchObject({ author: 'Muse' });
  });
});

describe('local-only protection', () => {
  test('rejects other hosts, other sites and non-JSON writes', async () => {
    expect((await app.api('GET', '/api/state', undefined, { host: 'evil.example' })).status).toBe(403);
    expect((await app.api('GET', '/api/state', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    // The workspace page is a different origin and must not reach the API either.
    expect((await app.api('GET', '/api/state', undefined, { origin: app.core.workspaceUrl })).status).toBe(403);
    expect((await app.api('GET', '/api/state', undefined, { origin: app.core.appUrl })).status).toBe(200);
    const form = await app.api('POST', '/api/agents', undefined, { 'content-type': 'text/plain' });
    expect(form.status).toBe(415);
  });

  test('removing the lead hands the role on and deletes its chat', async () => {
    const scribe = app.core.store.findAgent('Scribe')!;
    await app.api('DELETE', `/api/agents/${scribe.id}`);
    expect(app.core.store.agent(scribe.id)).toBeNull();
    expect(app.core.store.messages(scribe.id)).toEqual([]);
    expect(app.core.store.leadAgentId()).toBe(app.core.store.agents()[0]!.id);
  });
});

describe('agent list order', () => {
  test('the agent list can be put in another order, and every client hears of it', async () => {
    const before = app.core.store.agents().map((agent) => agent.id);
    expect(before.length).toBeGreaterThan(1);
    const heard: unknown[] = [];
    const stop = app.core.bus.subscribe((event) => { if (event.type === 'agents.order') heard.push(event.data); });
    // The last agent goes first; an unknown id is ignored and agents left out keep their order after the rest.
    const moved = [before.at(-1)!, 'nobody'];
    const result = await (await app.api('POST', '/api/agents/order', { ids: moved })).json() as { ids: string[] };
    const expected = [before.at(-1)!, ...before.slice(0, -1)];
    expect(result.ids).toEqual(expected);
    expect(app.core.store.agents().map((agent) => agent.id)).toEqual(expected);
    expect(heard).toEqual([{ ids: expected }]);
    expect((await app.api('POST', '/api/agents/order', { ids: 'nope' })).status).toBe(400);
    stop();
    await app.api('POST', '/api/agents/order', { ids: before });
    expect(app.core.store.agents().map((agent) => agent.id)).toEqual(before);
  });
});
