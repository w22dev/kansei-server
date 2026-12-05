import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createContext, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formRequest } from '../src/server/adapters/acp-form.ts';
import { answersProblem } from '../src/server/prompt-rules.ts';
import type { Message, PromptPart, PromptQuestion, PublicAgent } from '../src/server/types.ts';
import * as outbox from '../src/web/outbox.ts';
import { notes, noteText, promptAnswers, togglePick } from '../src/web/prompts.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

// Markdown needs a browser's DOM.
mock.module('../src/web/Markdown.tsx', () => ({ Markdown: () => null, MessageIdContext: createContext<string | null>(null) }));
const { ReplyBody } = await import('../src/web/Parts.tsx');
const { api } = await import('../src/web/api.ts');

const choice = (id: string, labels: string[], extra: Partial<PromptQuestion> = {}): PromptQuestion => ({ id, question: `Q ${id}?`, options: labels.map((label, index) => ({ id: `o${index + 1}`, label })), ...extra });
const part = (extra: Partial<PromptPart> = {}): PromptPart => ({ type: 'prompt', id: 'p', kind: 'question', source: 'agent', title: 'Title', state: 'open', questions: [choice('q1', ['Red', 'Blue'])], ...extra });
const card = (extra: Partial<PromptPart> = {}) => renderToStaticMarkup(createElement(ReplyBody, {
  message: { id: 'm', text: '', parts: [{ ...part(extra), at: 0 }], status: 'done' } as unknown as Message, agentName: 'Agent A', onMediaLoad() {},
})).replaceAll('&quot;', '"');
const controls = (html: string) => html.match(/<(button|input|textarea)\b[^>]*>/g) ?? [];

describe('the question card', () => {
  test('every ordinary question has its own text box, with or without options, and Send and Dismiss', () => {
    const html = card({ questions: [choice('a', ['Red', 'Blue']), choice('b', ['X', 'Y'], { multiple: true, optional: true }), choice('c', [], { text: true })] });
    expect(html).toContain('aria-label="Your own words: Q a?"');
    expect(html).toContain('aria-label="Your own words: Q b?"');
    expect(html).toMatch(/<textarea[^>]*aria-label="Your answer: Q c\?"/);
    expect(html).toContain('role="radiogroup" aria-label="Q a?"');
    expect(html).toContain('role="group" aria-label="Q b?"');
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html.match(/role="checkbox"/g)).toHaveLength(2);
    expect(html).toMatch(/<button type="submit"[^>]*disabled="">Send</);
    expect(html).toMatch(/<button type="button" class="chip"[^>]*>.*?Dismiss<\/button>/);
  });

  test('one question with options picks first and is sent with Send, so it can be added to', () => {
    const html = card();
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*role="radio"[^>]*>(Red|Blue)</g)).toHaveLength(2);
    expect(html).toContain('<button type="submit"');
  });

  test('approvals and secrets are as before', () => {
    const approval = card({ kind: 'approval', questions: [choice('decision', ['Allow', 'Deny'])] });
    expect(approval).not.toContain('<input');
    expect(approval).not.toContain('type="submit"');
    const secret = card({ kind: 'secret', questions: [choice('value', [], { text: true, secret: true })] });
    expect(secret).toContain('type="password"');
    for (const kind of ['approval', 'secret'] as const) {
      expect(card({ kind, state: 'dismissed' })).toContain('<span class="part-prompt-answer none">Dismissed</span>');
    }
    // A question that asked only for a password ends as a line too.
    expect(card({ state: 'dismissed', questions: [choice('value', [], { text: true, secret: true })] })).toContain('class="part-prompt settled"');
  });

  test('a dismissed question stays as a card: it says Dismissed, and every control is disabled and empty', () => {
    const html = card({ state: 'dismissed', detail: 'Why', questions: [choice('a', ['Red', 'Blue']), choice('b', ['X', 'Y'], { multiple: true }), choice('c', [], { text: true }), choice('d', [], { text: true, secret: true })] });
    expect(html).toMatch(/class="part-prompt-state">.*?Dismissed<\/span>/);
    expect(html).toContain('aria-label="Agent A asked: dismissed"');
    for (const words of ['Title', 'Q a?', 'Red', 'Blue', 'Q b?', 'X', 'Y', 'Q c?']) expect(html).toContain(words);
    expect(controls(html)).toHaveLength(2 + 1 + 2 + 1 + 1 + 1);
    for (const control of controls(html)) expect(control).toContain('disabled=""');
    expect(html).not.toContain('aria-checked="true"');
    expect(html).not.toMatch(/value="[^"]+"/);
    expect(html).not.toContain('>Dismiss<');
    // Nothing of a masked box is left.
    expect(html).not.toContain('password');
  });

  test('an answer says what was picked and, in quotes, what was typed', () => {
    const settled = (answers: PromptPart['answers']) => card({ state: 'answered', answers });
    expect(settled({ q1: { options: ['o2'], text: 'but darker' } })).toContain('>Blue, “but darker”</span>');
    expect(settled({ q1: { options: [], text: 'Green' } })).toContain('>“Green”</span>');
    expect(controls(settled({ q1: { options: ['o2'] } }))).toEqual([]);
  });
});

describe('what the card sends', () => {
  const questions = [choice('a', ['Red', 'Blue']), choice('b', ['X', 'Y', 'Z'], { multiple: true }), choice('c', ['N'], { optional: true })];
  test('a pick, a pick with words, or words alone; several picks in their order; and nothing for a skipped optional question', () => {
    const form = part({ questions });
    let picked = togglePick({}, questions[0]!, 'o1');
    picked = togglePick(picked, questions[0]!, 'o2');
    picked = togglePick(togglePick(togglePick(picked, questions[1]!, 'o3'), questions[1]!, 'o2'), questions[1]!, 'o1');
    picked = togglePick(picked, questions[1]!, 'o2');
    expect(promptAnswers(form, picked, { a: ' darker ', c: '  ' })).toEqual({ a: { options: ['o2'], text: 'darker' }, b: { options: ['o1', 'o3'] } });
    expect(promptAnswers(form, {}, { a: 'Green', b: 'None of these' })).toEqual({ a: { options: [], text: 'Green' }, b: { options: [], text: 'None of these' } });
    expect(promptAnswers(form, picked, { c: 'extra' })).toMatchObject({ c: { options: [], text: 'extra' } });
    // Taken back, a required question is not answered: Send stays off.
    expect(promptAnswers(form, togglePick(picked, questions[0]!, 'o2'), {})).toBeNull();
    // Nothing is sent for a box that is not there.
    expect(promptAnswers(part({ questions: [choice('q1', ['Yes'], { text: false })] }), {}, { q1: 'words' })).toBeNull();
  });

  test('dismissing sends only that', async () => {
    const real = globalThis.fetch;
    const bodies: string[] = [];
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => { bodies.push(String(init?.body)); return Response.json({ part: part({ state: 'dismissed' }) }); }) as typeof fetch;
    try { await api.answerPrompt('m', 'p', null); } finally { globalThis.fetch = real; }
    expect(bodies).toEqual(['{"dismiss":true}']);
  });
});

describe('what the agent gets', () => {
  let app: TestApp;
  beforeAll(async () => { app = await createTestApp(); });
  afterAll(() => app.close());
  const create = async (name: string, kind: string, config: unknown) => ((await (await app.api('POST', '/api/agents', { name, kind, config })).json()) as { agent: PublicAgent }).agent;
  const messages = async (id: string, from = app) => ((await (await from.api('GET', `/api/agents/${id}/messages`)).json()) as { messages: Message[] }).messages;
  const open = (id: string) => until(async () => {
    for (const message of await messages(id)) for (const each of message.parts) if (each.type === 'prompt' && each.state === 'open') return { message, prompt: each };
    return null;
  });
  const post = (found: { message: Message; prompt: PromptPart }, body: unknown) => app.api('POST', `/api/messages/${found.message.id}/prompts/${found.prompt.id}`, body);

  test('ask_user takes words for every question, and the result tells a pick, words added to it, and words alone apart', async () => {
    const agent = await create('Asker', 'command', { command: 'cat' });
    const results: string[] = [];
    const ask = (token: string, args: unknown) => app.mcp(token, 'tools/call', { name: 'ask_user', arguments: args });
    app.core.runs.adapters.command = async (input) => {
      const token = app.core.store.agent(input.agent.id)!.token;
      const args = { title: 'Colours', questions: [{ question: 'Wall?', options: ['Red', 'Blue'] }, { question: 'Trim?', options: ['White', 'Black'], multiple: true }, { question: 'Door?', options: ['Oak'], allow_text: false }] };
      for (let turn = 0; turn < 2; turn++) results.push((await ask(token, args)).result.content[0].text);
    };
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: 'go' });
    const first = await open(agent.id);
    expect(first.prompt.questions.map((question) => question.text)).toEqual([true, true, true]);
    expect((await post(first, { answers: { q1: { options: ['o2'], text: 'but darker' }, q2: { options: ['o1', 'o2'] }, q3: { options: [], text: 'Pine' } } })).status).toBe(200);
    const second = await open(agent.id);
    // A draft sent along with a dismissal is never an answer.
    expect((await post(second, { dismiss: true, answers: { q1: { options: ['o1'], text: 'DRAFT WORDS' } } })).status).toBe(200);
    await until(() => results.length === 2);
    expect(results[0]).toBe('The owner answered "Colours": Wall?: Blue (added: but darker); Trim?: White, Black; Door?: Pine');
    expect(results[1]).toContain('The owner did not answer "Colours"');
    expect(results[1]).not.toContain('DRAFT');
    await until(() => !app.core.runs.isBusy(agent.id));
    const stored = (await messages(agent.id)).flatMap((message) => message.parts).find((each) => each.id === second.prompt.id)!;
    expect(stored).toMatchObject({ state: 'dismissed', questions: second.prompt.questions });
    expect(stored).not.toHaveProperty('answers');
    expect(JSON.stringify(app.core.store.db.query('select * from messages').all())).not.toContain('DRAFT');
    expect((await post(second, { answers: { q1: { options: ['o1'], text: 'late' } } })).status).toBe(409);
  });

  test('a dismissed question is still dismissed, and still there, after Kansei starts again', async () => {
    const agent = await create('Muse', 'mcp', {});
    const token = app.core.store.agent(agent.id)!.token;
    await app.mcp(token, 'tools/call', { name: 'ask_user', arguments: { questions: [{ question: 'Draft or final?', options: ['Draft', 'Final'] }] } });
    const found = await open(agent.id);
    await post(found, { dismiss: true });
    const inbox = (await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} })).result.content[0].text as string;
    expect(inbox).toContain('(Dismissed "Draft or final?" without answering.)');
    await app.mcp(token, 'tools/call', { name: 'ask_user', arguments: { questions: [{ question: 'Which part?', options: ['Intro', 'All'] }] } });
    await post(await open(agent.id), { answers: { q1: { options: ['o1'], text: 'only page 1' } } });
    expect((await app.mcp(token, 'tools/call', { name: 'read_inbox', arguments: {} })).result.content[0].text).toContain('Which part?\nIntro (added: only page 1)');

    const home = mkdtempSync(join(tmpdir(), 'kansei-again-'));
    app.core.store.db.run('pragma wal_checkpoint(truncate)');
    cpSync(app.core.config.home, home, { recursive: true });
    const again = await createTestApp({}, { home });
    try {
      const kept = (await messages(agent.id, again)).find((message) => message.id === found.message.id)!;
      expect(kept.parts[0]).toMatchObject({ state: 'dismissed', title: 'Draft or final?' });
      const html = renderToStaticMarkup(createElement(ReplyBody, { message: kept, agentName: 'Muse', onMediaLoad() {} }));
      expect(html).toContain('part-prompt-state');
      for (const control of controls(html)) expect(control).toContain('disabled=""');
      expect((await again.api('POST', `/api/messages/${kept.id}/prompts/${found.prompt.id}`, { answers: { q1: { options: ['o1'] } } })).status).toBe(409);
    } finally { again.close(); }
  });
});

describe('what a runtime with a fixed form gets', () => {
  let app: TestApp;
  let agent: PublicAgent;
  const log = join(mkdtempSync(join(tmpdir(), 'kansei-form-')), 'log.jsonl');
  beforeAll(async () => {
    app = await createTestApp();
    agent = ((await (await app.api('POST', '/api/agents', { name: 'Former', kind: 'acp', config: { command: `FORM_ACP_LOG=${log} bun ${join(import.meta.dir, 'fixtures', 'form-acp.ts')}` } })).json()) as { agent: PublicAgent }).agent;
  });
  afterAll(() => app.close());

  const messages = async () => ((await (await app.api('GET', `/api/agents/${agent.id}/messages`)).json()) as { messages: Message[] }).messages;
  const lastReply = async () => (await messages()).filter((message) => message.role === 'agent').at(-1)!;
  /** Sends each body in turn to the question the agent asks, with the status each gets, and what the agent then received. */
  const exchange = async (method: string, params: unknown, bodies: unknown[]) => {
    await app.api('POST', `/api/agents/${agent.id}/messages`, { text: `ASK${JSON.stringify({ method, params })}ASK` });
    const found = await until(async () => {
      const reply = await lastReply();
      const prompt = reply?.parts.find((each) => each.type === 'prompt' && each.state === 'open') as PromptPart | undefined;
      return prompt ? { reply, prompt } : app.core.runs.isBusy(agent.id) || reply?.status === 'streaming' || !reply ? null : { reply, prompt: null };
    });
    const seen: { status: number; error?: string; state?: string }[] = [];
    for (const body of found.prompt ? bodies : []) {
      const response = await app.api('POST', `/api/messages/${found.reply.id}/prompts/${found.prompt!.id}`, body);
      const { error } = await response.json() as { error?: string };
      const state = ((await lastReply()).parts.find((each) => each.id === found.prompt!.id) as PromptPart | undefined)?.state;
      seen.push({ status: response.status, ...(error ? { error } : {}), state });
    }
    await until(async () => !app.core.runs.isBusy(agent.id) && (await lastReply()).status !== 'streaming');
    return { prompt: found.prompt, seen, got: JSON.parse((await lastReply()).text) };
  };
  const form = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({ mode: 'form', message: 'Fill this in', requestedSchema: { type: 'object', properties, required } });
  const refused = { status: 400, state: 'open' };
  const taken = { status: 200, state: 'answered' };

  test('Cursor: the option picked, exactly; words are refused, the question stays open, and an answer is never called skipped', async () => {
    const params = { title: 'Setup', questions: [{ id: 'fw', prompt: 'Framework?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue' }] }, { id: 'css', prompt: 'CSS?', options: [{ id: 't', label: 'Tailwind' }, { id: 'p', label: 'Plain' }], allowMultiple: true }] };
    const { prompt, seen, got } = await exchange('cursor/ask_question', params, [
      { answers: { fw: { options: ['vue'], text: 'version 3' }, css: { options: ['t'] } } },
      { answers: { fw: { options: [], text: 'Svelte' }, css: { options: ['t'] } } },
      { answers: { fw: { options: ['vue'] } } },
      { answers: { fw: { options: ['vue', 'react'] }, css: { options: ['t'] } } },
      { answers: { fw: { options: ['vue'] }, css: { options: ['t', 't'] } } },
      { answers: { fw: { options: ['nope'] }, css: { options: ['t'] } } },
      { answers: { fw: { options: ['vue'] }, css: { options: ['t', 'p'] } } },
    ]);
    expect(prompt!.questions.map((question) => [question.text, question.options.length])).toEqual([[false, 2], [false, 2]]);
    expect(seen).toMatchObject([
      { ...refused, error: '"Framework?" only takes one of the listed choices.' }, { ...refused, error: '"Framework?" only takes one of the listed choices.' },
      { ...refused, error: 'Answer "CSS?" first.' }, { ...refused, error: '"Framework?" takes one choice.' }, { ...refused, error: '"CSS?" has the same choice twice.' },
      { ...refused, error: 'Pick one of the listed choices.' }, taken,
    ]);
    expect(got).toEqual({ outcome: { outcome: 'answered', answers: [{ questionId: 'fw', selectedOptionIds: ['vue'] }, { questionId: 'css', selectedOptionIds: ['t', 'p'] }] } });

    const dismissed = await exchange('cursor/ask_question', params, [{ dismiss: true, answers: { fw: { options: ['vue'], text: 'DRAFT' } } }]);
    expect(dismissed.seen).toEqual([{ status: 200, state: 'dismissed' }]);
    expect(dismissed.got).toEqual({ outcome: { outcome: 'skipped', reason: 'The owner did not answer.' } });
    // Two questions or options of one id could not be told apart.
    for (const questions of [[params.questions[0], params.questions[0]], [{ ...params.questions[0], options: [{ id: 'a' }, { id: 'a' }] }]]) {
      expect((await exchange('cursor/ask_question', { questions }, [])).prompt).toBeNull();
    }
  });

  test('a fixed choice: only a value the form lists', async () => {
    const { prompt, seen, got } = await exchange('elicitation/create', form({ answer: { type: 'string', enum: ['red', 'blue'] } }), [
      { answers: { q1: { options: ['o2'], text: 'navy' } } }, { answers: { q1: { options: [], text: 'green' } } }, { answers: {} }, { answers: { q1: { options: ['o1', 'o2'] } } }, { answers: { q1: { options: ['o2'] } } },
    ]);
    expect(prompt!.questions).toEqual([{ id: 'q1', question: 'Fill this in', options: [{ id: 'o1', label: 'red' }, { id: 'o2', label: 'blue' }], text: false }]);
    expect(seen).toMatchObject([refused, refused, refused, refused, taken]);
    expect(got).toEqual({ action: 'accept', content: { answer: 'blue' } });
  });

  test('several fields: every value in the type the form declared, and an empty optional field left out', async () => {
    const fields = {
      sure: { type: 'boolean' }, size: { type: 'integer', enum: [1, 2] }, ratio: { type: 'number', minimum: 0, maximum: 1 }, count: { type: 'integer', minimum: 1, maximum: 5, title: 'How many' },
      colour: { type: 'string', oneOf: [{ const: 'r', title: 'Red' }, { const: 'b', title: 'Blue' }] },
      many: { type: 'array', items: { type: 'string', enum: ['a', 'b', 'c'] }, minItems: 1, maxItems: 2 }, why: { type: 'string', minLength: 3 }, note: { type: 'string' },
    };
    const good = { q1: { options: ['o2'] }, q2: { options: ['o2'] }, q3: { options: [], text: ' 0.50 ' }, q4: { options: [], text: '5' }, q5: { options: ['o2'] }, q6: { options: ['o1', 'o3'] }, q7: { options: [], text: 'because' } };
    const wrong = (extra: object) => ({ answers: { ...good, ...extra } });
    const typed = (text: string) => ({ options: [], text });
    const { prompt, seen, got } = await exchange('elicitation/create', form(fields, ['sure', 'size', 'ratio', 'count', 'colour', 'many', 'why']), [
      wrong({ q1: typed('yes') }), wrong({ q1: { options: ['o2'], text: 'mostly' } }), wrong({ q2: typed('2') }),
      ...['half', '', '1.5', '-0.1', 'NaN', 'Infinity', '1e999', '0x1', '1,5', '1 2'].map((text) => wrong({ q3: typed(text) })),
      ...['2.5', 'five', '0', '6', '9007199254740993'].map((text) => wrong({ q4: typed(text) })),
      wrong({ q6: { options: [] } }), wrong({ q6: { options: ['o1', 'o2', 'o3'] } }), wrong({ q7: typed('no') }), wrong({ q9: typed('lost') }),
      wrong({ q3: { options: ['o1'] } }), { answers: { ...good, q1: 'o1' } }, { answers: { ...good, q3: { options: [], text: 0.5 } } }, { answers: { ...good, q1: { options: 'o1' } } },
      { answers: good },
    ]);
    expect(prompt!.questions.map((question) => question.text)).toEqual([false, false, true, true, false, false, true, true]);
    for (const each of seen.slice(0, -1)) expect(each).toMatchObject(refused);
    expect(seen.at(-1)).toMatchObject(taken);
    expect(seen.find((each) => each.error?.includes('How many'))!.error).toBe('"How many" needs a whole number.');
    expect(got).toEqual({ action: 'accept', content: { sure: false, size: 2, ratio: 0.5, count: 5, colour: 'b', many: ['a', 'c'], why: 'because' } });
  });

  test('typed fields with a format or a pattern', async () => {
    const fields = { mail: { type: 'string', format: 'email' }, day: { type: 'string', format: 'date' }, code: { type: 'string', pattern: '^[A-Z]{3}$', maxLength: 3 } };
    const good = { q1: { options: [], text: 'me@example.com' }, q2: { options: [], text: '2026-12-31' }, q3: { options: [], text: 'ABC' } };
    const { seen, got } = await exchange('elicitation/create', form(fields), [
      { answers: { ...good, q1: { options: [], text: 'me' } } }, { answers: { ...good, q2: { options: [], text: '2026-02-30' } } }, { answers: { ...good, q3: { options: [], text: 'abc' } } }, { answers: good },
    ]);
    expect(seen).toMatchObject([refused, refused, refused, taken]);
    expect(got).toEqual({ action: 'accept', content: { mail: 'me@example.com', day: '2026-12-31', code: 'ABC' } });
  });

  test('dismissing a form declines it, with nothing typed or picked', async () => {
    const { seen, got } = await exchange('elicitation/create', form({ n: { type: 'integer' } }), [{ dismiss: true, answers: { q1: { options: [], text: '7' } } }]);
    expect(seen).toEqual([{ status: 200, state: 'dismissed' }]);
    expect(got).toEqual({ action: 'decline' });
  });

  test('a form whose answers Kansei could not check is declined, not guessed at; an optional field like that is left out', async () => {
    for (const bad of [{ type: 'object' }, { type: 'array', items: { type: 'string' } }, { type: 'string', enum: [] }, { type: 'integer', enum: ['a'] }, { type: 'number', multipleOf: 3 }, { type: 'string', pattern: '(a+)+$' }, { type: ['string', 'null'] }, { $ref: '#/x' }]) {
      const { prompt, got } = await exchange('elicitation/create', form({ x: bad }), []);
      expect([bad, prompt]).toEqual([bad, null]);
      expect(got).toEqual({ action: 'decline' });
      const rest = formRequest('A', 'M', { properties: { x: bad, y: { type: 'string' } }, required: ['y'] });
      expect(rest!.request.questions.map((question) => question.question)).toEqual(['y']);
    }
    expect(formRequest('A', 'M', { properties: { y: { type: 'string' } }, required: ['gone'] })).toBeNull();
  });

  test('a saved secret’s value, which reaches no one, does not end up as words in a number field', async () => {
    app.core.secrets.set('DOOR_CODE', '84512097', {});
    const { seen, got } = await exchange('elicitation/create', form({ n: { type: 'integer' } }), [{ answers: { q1: { options: [], text: '84512097' } } }, { answers: { q1: { options: [], text: '12' } } }]);
    expect(seen).toMatchObject([refused, taken]);
    expect(JSON.stringify(seen)).not.toContain('84512097');
    expect(got).toEqual({ action: 'accept', content: { n: 12 } });
  });

  test('refused answers and notes make the agent no extra message: one prompt and one answer for each question', async () => {
    const lines = (await Bun.file(log).text()).trim().split('\n').map((line) => JSON.parse(line) as { id?: number; method?: string });
    const prompts = lines.filter((line) => line.method === 'session/prompt').length;
    expect(prompts).toBe((await messages()).filter((message) => message.role === 'user').length);
    expect(lines.filter((line) => line.method === undefined)).toHaveLength(prompts);
  });
});

describe('a note next to a question that takes only a choice', () => {
  const runtime = (extra: Partial<PromptPart> = {}) => part({ id: 'rt', source: 'runtime', questions: [choice('fw', ['React', 'Vue'], { text: false })], ...extra });
  afterEach(() => { for (const key of Object.keys(notes.get())) notes.set(key, ''); });

  test('it has its own box, said not to be part of the answer, apart from the answer’s own box', () => {
    const html = card({ ...runtime(), questions: [choice('fw', ['React'], { text: false }), choice('why', [], { text: true })] });
    expect(html).toContain('Note for the chat. Not part of this answer, and not sent with it.');
    expect(html).toContain('aria-label="Note for the chat, not part of the answer: Q fw?"');
    expect(html).not.toContain('Your own words: Q fw?');
    expect(html).toContain('aria-label="Your answer: Q why?"');
    expect(html.match(/Put in message box</g)).toHaveLength(1);
    // An agent's own question has no need of one, and an approval, a secret and Kansei's own notice have none.
    for (const other of [part(), part({ kind: 'approval', source: 'runtime' }), part({ kind: 'secret', questions: [choice('v', [], { text: true, secret: true })] }), part({ id: 'held-1' })]) expect(card(other)).not.toContain('Note for the chat');
  });

  test('it is never in what the card sends, and does not stand for a choice', () => {
    notes.set('rt/fw', 'only version 3');
    expect(promptAnswers(runtime(), {}, {})).toBeNull();
    expect(promptAnswers(runtime(), { fw: ['o2'] }, {})).toEqual({ fw: { options: ['o2'] } });
    expect(card(runtime())).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  test('it goes only into an empty message box, as a draft', () => {
    const text = noteText(runtime().questions[0]!, ' only version 3 ');
    expect(text).toBe('About “Q fw?”: only version 3');
    expect(outbox.note(outbox.emptyBox, text)).toEqual({ ...outbox.emptyBox, draft: text });
    const quote = { id: 'm', role: 'agent' as const, fromAgentId: null, text: 'x', excerpt: false };
    for (const used of [{ draft: 'mine' }, { draft: ' ' }, { files: [1] }, { quote }]) expect(outbox.note({ ...outbox.emptyBox, ...used }, text)).toBeNull();
  });

  test('once the question is answered or has expired it stays to copy; on a dismissed card nothing is left to press', () => {
    notes.set('rt/fw', 'only version 3');
    for (const state of ['answered', 'expired'] as const) {
      const html = card(runtime({ state, answers: { fw: { options: ['o2'] } } }));
      expect(html).toContain('Not sent: your words about “Q fw?”');
      expect(html).toContain('>only version 3</textarea>');
      for (const name of ['Put in message box', 'Copy', 'Discard']) expect(html).toContain(`>${name}</button>`);
    }
    const html = card(runtime({ state: 'dismissed' }));
    expect(html).not.toContain('only version 3');
    expect(controls(html).length).toBeGreaterThan(4);
    for (const control of controls(html)) expect(control).toContain('disabled=""');
  });

  test('Kansei’s own notice keeps its one button: no words, which nobody would read', () => {
    const notice = part({ id: 'held-1', questions: [choice('decision', ['Continue'])] });
    const html = card(notice);
    expect(controls(html)).toHaveLength(2);
    expect(html).not.toContain('type="submit"');
    expect(answersProblem(notice, { decision: { options: [], text: 'no' } })).toBe('"Q decision?" only takes one of the listed choices.');
    expect(card({ ...notice, state: 'dismissed' })).toContain('class="part-prompt settled"');
  });
});
