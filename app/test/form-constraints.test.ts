import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formRequest } from '../src/server/adapters/acp-form.ts';
import { answersProblem, exactNumber, numberFrom } from '../src/server/prompt-rules.ts';
import type { Message, PromptAnswer, PromptPart, PublicAgent } from '../src/server/types.ts';
import { promptAnswers } from '../src/web/prompts.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/**
 * An ACP form's answer marked Answered keeps every limit the form declared, and is on the wire what the owner entered.
 * The agent is synthetic (fixtures/form-acp.ts): the form goes to Kansei as JSON text and the answer is read back from
 * the line Kansei wrote, digits and all. What is right is decided by `allowed` below, which shares no code with Kansei.
 */

// ---- A reference model of the limits, on JSON text. Numbers are exact fractions: no floating point anywhere.

class Num { constructor(readonly source: string) {} }
/** JSON with its numbers as they are written. */
const parse = (text: string): any => JSON.parse(text, ((_key: string, value: unknown, context: { source: string }) => (typeof value === 'number' ? new Num(context.source) : value)) as (key: string, value: unknown) => unknown);
/** A written decimal as numerator over 10^places. */
function decimal(text: string): [bigint, bigint] | null {
  const found = /^([+-])?(\d*)\.?(\d*)(?:[eE]([+-]?\d+))?$/.exec(text.trim());
  if (!found || (!found[2] && !found[3])) return null;
  const power = Number(found[4] ?? 0) - found[3]!.length;
  if (Math.abs(power) > 5000) return null;
  const top = BigInt(`${found[2]}${found[3]}`) * (found[1] === '-' ? -1n : 1n);
  return power >= 0 ? [top * 10n ** BigInt(power), 1n] : [top, 10n ** BigInt(-power)];
}
const compare = (a: string, b: string): number => {
  const [x, y] = [decimal(a)!, decimal(b)!];
  const gap = x[0] * y[1] - y[0] * x[1];
  return gap < 0n ? -1 : gap > 0n ? 1 : 0;
};
const same = (a: any, b: any): boolean => (a instanceof Num && b instanceof Num ? compare(a.source, b.source) === 0
  : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((each, index) => same(each, b[index])) : a === b);

const days = (year: number, month: number) => [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
const day = (text: string) => { const found = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text); return Boolean(found) && Number(found![3]) >= 1 && Number(found![3]) <= days(Number(found![1]), Number(found![2])); };

/** Whether a value meets every word of a schema. Throws at a word it does not know, so a test cannot pass by overlooking one. */
function allowed(schema: Record<string, any>, value: any): boolean {
  return Object.entries(schema).every(([word, want]) => {
    const text = typeof value === 'string' ? value : null;
    const number = value instanceof Num ? value.source : null;
    switch (word) {
      case 'title': case 'description': case 'enumNames': return true;
      case 'type': {
        if (want === 'integer') { const [top, bottom] = number === null ? [1n, 2n] : decimal(number)!; return top % bottom === 0n; }
        return want === 'number' ? number !== null : want === 'array' ? Array.isArray(value) : typeof value === want;
      }
      case 'enum': return want.some((each: any) => same(each, value));
      case 'oneOf': return want.filter((each: any) => allowed(each, value)).length === 1;
      case 'anyOf': return want.some((each: any) => allowed(each, value));
      case 'const': return same(want, value);
      case 'minimum': return number === null || compare(number, want.source) >= 0;
      case 'maximum': return number === null || compare(number, want.source) <= 0;
      case 'exclusiveMinimum': return number === null || compare(number, want.source) > 0;
      case 'exclusiveMaximum': return number === null || compare(number, want.source) < 0;
      case 'minLength': return text === null || [...text].length >= Number(want.source);
      case 'maxLength': return text === null || [...text].length <= Number(want.source);
      case 'pattern': return text === null || new RegExp(want, 'u').test(text);
      case 'format': return text === null || (want === 'date' ? day(text) : (() => { throw new Error(`No reference for the format ${want}`); })());
      case 'minItems': return !Array.isArray(value) || value.length >= Number(want.source);
      case 'maxItems': return !Array.isArray(value) || value.length <= Number(want.source);
      case 'uniqueItems': return !want || !Array.isArray(value) || value.every((each, index) => value.findIndex((other) => same(each, other)) === index);
      case 'items': return !Array.isArray(value) || value.every((each) => allowed(want, each));
      default: throw new Error(`The reference model does not know ${word}.`);
    }
  });
}

// ---- A Kansei with the synthetic agent.

let app: TestApp;
let agent: PublicAgent;
const dir = mkdtempSync(join(tmpdir(), 'kansei-constraints-'));
const log = join(dir, 'log.jsonl');
beforeAll(async () => {
  app = await createTestApp();
  agent = ((await (await app.api('POST', '/api/agents', { name: 'Former', kind: 'acp', config: { command: `FORM_ACP_LOG=${log} bun ${join(import.meta.dir, 'fixtures', 'form-acp.ts')}` } })).json()) as { agent: PublicAgent }).agent;
});
afterAll(() => { app.close(); rmSync(dir, { recursive: true, force: true }); });

const replies = async () => ((await (await app.api('GET', `/api/agents/${agent.id}/messages`)).json()) as { messages: Message[] }).messages.filter((message) => message.role === 'agent');
interface Opened { messageId: string; prompt: PromptPart | null }
/** Has the agent ask with this schema, given as JSON text, naming its session or (as many agents do) none. No prompt when Kansei declined it. */
async function open(requestedSchema: string, named = false): Promise<Opened> {
  // A chat shows its newest messages, so the reply is the one that is new, not the one at some place.
  const before = (await replies()).at(-1)?.id;
  const raw = `{${named ? '"sessionId":"s1",' : ''}"mode":"form","message":"Fill this in","requestedSchema":${requestedSchema}}`;
  await app.api('POST', `/api/agents/${agent.id}/messages`, { text: `ASK${JSON.stringify({ method: 'elicitation/create', raw })}ASK` });
  return until(async () => {
    const newest = (await replies()).at(-1);
    const reply = newest?.id === before ? undefined : newest;
    const prompt = reply?.parts.find((part): part is PromptPart & { at: number } => part.type === 'prompt' && part.state === 'open');
    return prompt ? { messageId: reply!.id, prompt } : reply && reply.status !== 'streaming' && !app.core.runs.isBusy(agent.id) ? { messageId: reply.id, prompt: null } : null;
  });
}
const post = (opened: Opened, body: unknown) => app.api('POST', `/api/messages/${opened.messageId}/prompts/${opened.prompt!.id}`, body);
const stateOf = async (opened: Opened) => ((await replies()).find((reply) => reply.id === opened.messageId)!.parts.find((part) => part.id === opened.prompt!.id) as PromptPart).state;
/** What the agent was sent back, from the very line: numbers keep their digits. */
async function received(): Promise<any> {
  await until(() => !app.core.runs.isBusy(agent.id));
  return parse((await Bun.file(log).text()).trim().split('\n').filter((line) => !('method' in JSON.parse(line))).at(-1)!).result;
}
const field = (schema: string, required = true) => `{"type":"object","properties":{"x":${schema}}${required ? ',"required":["x"]' : ''}}`;
const typed = (text: string): PromptAnswer => ({ options: [], text });
const questionNotices = () => app.events.filter((event) => event.type === 'notify' && (event.data as { kind: string }).kind === 'question').length;
const upserts = () => app.events.filter((event) => event.type === 'agent.upsert').length;

/** Every one of `bad` is refused with nothing changed or told; then `good` is taken. What the agent got, as JSON text: the same whether or not the form names its session. */
async function answer(schema: string, bad: PromptAnswer[], good: PromptAnswer | null) {
  const plain = await answerOnce(schema, bad, good, false);
  expect(await answerOnce(schema, bad, good, true)).toEqual(plain);
  return plain;
}
async function answerOnce(schema: string, bad: PromptAnswer[], good: PromptAnswer | null, named: boolean) {
  const opened = await open(field(schema), named);
  expect([schema, opened.prompt === null]).toEqual([schema, false]);
  const question = opened.prompt!.questions[0]!;
  const told = [questionNotices(), upserts()];
  for (const each of bad) {
    const response = await post(opened, { answers: { q1: each } });
    expect([schema, each, response.status, await stateOf(opened)]).toEqual([schema, each, 400, 'open']);
    expect(app.core.runs.isAsking(agent.id)).toBe(true);
  }
  expect([questionNotices(), upserts()]).toEqual(told);
  const response = await post(opened, good ? { answers: { q1: good } } : { dismiss: true });
  expect([schema, good, response.status]).toEqual([schema, good, 200]);
  return { question, got: await received() };
}

describe('the wire holds what was entered', () => {
  // What is typed; what reaches the agent, or null when it is refused.
  const numbers: [type: 'integer' | 'number', text: string, sent: string | null][] = [
    ['integer', '3', '3'], ['integer', ' 3 ', '3'], ['integer', '+3', '3'], ['integer', '003', '3'], ['integer', '3.0', '3'], ['integer', '3.000000000000000000000', '3'],
    ['integer', '0.3e1', '3'], ['integer', '30e-1', '3'], ['integer', '3E0', '3'], ['integer', '-0', '0'], ['integer', '1e3', '1000'],
    ['integer', '9007199254740991', '9007199254740991'], ['integer', '-9007199254740991', '-9007199254740991'],
    ['integer', '1.0000000000000001', null], ['integer', '0.99999999999999999', null], ['integer', '2.5', null], ['integer', '9007199254740992', null], ['integer', '9007199254740993', null],
    ['integer', '9007199254740990.9', null], ['integer', '1e-400', null], ['integer', '1e400', null], ['integer', '٣', null], ['integer', '0x3', null], ['integer', '3n', null], ['integer', '1_0', null], ['integer', '3.', null], ['integer', 'three', null],
    ['number', '0.1', '0.1'], ['number', '.5', '0.5'], ['number', '0.50', '0.5'], ['number', '1e-7', '1e-7'], ['number', '0.0000001', '1e-7'], ['number', '12.5e1', '125'], ['number', '1e21', '1e+21'], ['number', '9007199254740992', '9007199254740992'], ['number', '-0.0', '0'],
    ['number', '1.0000000000000001', null], ['number', '0.1000000000000000055511151231257827', null], ['number', '9007199254740993', null], ['number', '1e-400', null], ['number', '1e309', null], ['number', 'Infinity', null], ['number', 'NaN', null], ['number', '1,5', null], ['number', '1e', null],
  ];
  for (const type of ['integer', 'number'] as const) {
    test(`${type}: exact spellings are sent as that number, and one that would change is refused`, async () => {
      const rows = numbers.filter((row) => row[0] === type);
      const bad = rows.filter((row) => row[2] === null).map((row) => typed(row[1]));
      for (const [, text, sent] of rows) {
        if (sent === null) continue;
        const { got } = await answer(`{"type":"${type}"}`, bad.splice(0), typed(text));
        expect([text, got.content.x.source]).toEqual([text, sent]);
        expect(compare(got.content.x.source, text)).toBe(0);
      }
    });
  }

  test('a refusal says why, and never the text', async () => {
    const opened = await open(field('{"type":"integer"}'));
    const why = async (text: string) => ((await (await post(opened, { answers: { q1: typed(text) } })).json()) as { error: string }).error;
    expect(await why('1.0000000000000001')).toBe('"Fill this in" needs a whole number with fewer digits: this one cannot be sent exactly.');
    expect(await why('2.5')).toBe('"Fill this in" needs a whole number.');
    expect(await why('two')).toBe('"Fill this in" needs a whole number.');
    await post(opened, { dismiss: true });
    expect(await received()).toEqual({ action: 'decline' });
  });

  test('text is sent as typed, spaces and all; only spaces, or spaces a format does not take, are refused', async () => {
    for (const text of [' a ', 'line\r\nline\n', '\tx', 'é', 'é', '👩‍👩‍👧', '\ud800', '"\\', '0.50', 'true', 'null', '__proto__']) {
      const { got } = await answer('{"type":"string"}', [typed('   '), typed('')], typed(text));
      expect(got).toEqual({ action: 'accept', content: { x: text } });
    }
    await answer('{"type":"string","format":"email"}', [typed('me@example.com ')], typed('me@example.com'));
    await answer('{"type":"string","maxLength":3}', [typed('abc '), typed('abcd')], typed('👩👩👩'));
    const { got } = await answer('{"type":"string","format":"password"}', [], typed(' s3cret '));
    expect(got.content.x).toBe(' s3cret ');
    // A field that may be left empty: only spaces are not silently dropped.
    const opened = await open('{"type":"object","properties":{"x":{"type":"string"},"y":{"type":"integer"}},"required":["y"]}');
    expect((await post(opened, { answers: { q1: typed('  '), q2: typed('1') } })).status).toBe(400);
    expect((await post(opened, { answers: { q2: typed('1') } })).status).toBe(200);
    expect(Object.keys((await received()).content)).toEqual(['y']);
  });

  test('the web card gives a text field what was typed, and trims anything else', () => {
    const part = (rule: PromptPart['questions'][0]['rule']): PromptPart => ({ type: 'prompt', id: 'p', kind: 'question', source: 'runtime', title: 'T', state: 'open', questions: [{ id: 'q1', question: 'Q', options: [], text: true, ...(rule ? { rule } : {}) }] });
    expect(promptAnswers(part({ type: 'string' }), {}, { q1: ' a ' })).toEqual({ q1: { options: [], text: ' a ' } });
    expect(promptAnswers(part({ type: 'integer' }), {}, { q1: ' 3 ' })).toEqual({ q1: { options: [], text: '3' } });
    expect(promptAnswers(part(undefined), {}, { q1: ' a ' })).toEqual({ q1: { options: [], text: 'a' } });
    expect(promptAnswers(part({ type: 'string' }), {}, { q1: '  ' })).toBeNull();
  });

  test('a saved secret’s value is not swapped for its name and called Answered', async () => {
    app.core.secrets.set('GATE_CODE', 'gate-84512097', {});
    const { got } = await answer('{"type":"string"}', [typed('it is gate-84512097')], typed('it is secret'));
    expect(got.content.x).toBe('it is secret');
    // A pattern with one in it could not be checked against what the chat keeps. (Escaped here, as Kansei hides a saved
    // secret in the message that tells the agent what to ask, too.)
    expect((await open(field(String.raw`{"type":"string","pattern":"^gate\u002d84512097$"}`))).prompt).toBeNull();
  });
});

describe('a choice keeps every limit of its field', () => {
  // The field; the labels offered, or null when the field cannot be asked for.
  const table: [schema: string, offered: string[] | null][] = [
    ['{"type":"integer","enum":[1,3],"minimum":3}', ['3']],
    ['{"type":"integer","enum":[1,3],"maximum":1}', ['1']],
    ['{"type":"integer","enum":[1,2,3],"exclusiveMinimum":1,"exclusiveMaximum":3}', ['2']],
    ['{"type":"integer","enum":[1,3],"minimum":4}', null],
    ['{"type":"integer","enum":[1,2.5,"3",null,true,4.0]}', ['1', '4']],
    ['{"type":"number","enum":[1,2.5,"3"],"minimum":2}', ['2.5']],
    ['{"type":"integer","oneOf":[{"const":1,"title":"One"},{"const":3,"title":"Three"}],"minimum":3}', ['Three']],
    ['{"type":"integer","anyOf":[{"const":1,"title":"One"},{"const":3,"title":"Three"}],"maximum":2}', ['One']],
    ['{"type":"string","enum":["a","abc","abcdef"],"minLength":2,"maxLength":4}', ['abc']],
    ['{"type":"string","enum":["A1","b2"],"pattern":"^[A-Z]"}', ['A1']],
    ['{"type":"string","enum":["2026-02-28","2026-02-30"],"format":"date"}', ['2026-02-28']],
    ['{"type":"string","enum":["a","b","c"],"enumNames":["A","B","C"],"pattern":"[bc]"}', ['B', 'C']],
    ['{"type":"array","items":{"type":"integer","enum":[1,3,5],"minimum":3}}', ['3', '5']],
    ['{"type":"array","items":{"type":"string","oneOf":[{"const":"a"},{"const":"bb"}],"minLength":2}}', ['bb']],
    ['{"type":"array","items":{"type":"integer","enum":[1,3],"minimum":3},"minItems":2}', null],
    ['{"type":"array","items":{"type":"integer","enum":[1,3],"minimum":4}}', null],
    ['{"type":"array","items":{"type":"string","enum":["a"]},"maxItems":0}', null],
    ['{"type":"array","items":{"type":"string","enum":["a","b"]},"uniqueItems":true}', ['a', 'b']],
    // Names that do not say which value they stand for are not shown.
    ['{"type":"string","enum":["a","b"],"enumNames":["Same","Same"]}', ['"a"', '"b"']],
    ['{"type":"string","enum":["a","b"],"enumNames":["Only one"]}', ['a', 'b']],
    ['{"type":"string","enum":["","b"]}', ['""', 'b']],
    // Not understood, or not possible: never guessed at.
    ['{"type":"string","enum":["a","b"],"oneOf":[{"const":"a"}]}', null],
    ['{"type":"string","oneOf":[{"const":"a"}],"anyOf":[{"const":"b"}]}', null],
    ['{"type":"integer","oneOf":[{"const":1,"minimum":3},{"const":3}]}', null],
    ['{"type":"integer","oneOf":[{"const":1,"type":"string"},{"const":3}]}', null],
    ['{"type":"string","oneOf":[{"const":"a"},{"const":"a"}]}', null],
    ['{"type":"integer","enum":[1,1.0000000000000001]}', null],
    ['{"type":"number","enum":[1.0000000000000001,2]}', null],
    ['{"type":"integer","enum":[9007199254740993,2]}', null],
    ['{"type":"integer","enum":[1,3],"minimum":1.0000000000000001}', null],
    ['{"type":"integer","enum":[1,3],"minimum":"3"}', null],
    ['{"type":"integer","enum":[2,3],"multipleOf":3}', null],
    ['{"type":"integer","enum":[2,3],"not":{"const":2}}', null],
    ['{"type":"string","enum":["a","b"],"const":"b"}', null],
    ['{"type":"boolean","enum":[true]}', null],
    ['{"type":"boolean","const":true}', null],
    ['{"type":"array","items":{"type":"string","enum":["a","b"]},"contains":{"const":"b"}}', null],
    ['{"type":"array","items":{"type":"string","enum":["a","b"],"not":{"const":"b"}}}', null],
    ['{"type":"array","items":{"type":"string","enum":["a","b"]},"minItems":"1"}', null],
    ['{"type":"array","items":{"type":"string","enum":["a","b"]},"minItems":2,"maxItems":1}', null],
    ['{"type":"array","items":{"enum":["a","b"],"type":["string","null"]}}', null],
  ];
  for (const [schema, offered] of table) {
    test(`${schema}: ${offered ? offered.join(', ') : 'not asked for'}`, async () => {
      if (!offered) {
        for (const named of [false, true]) {
          // A form that needs the field is declined; one that does not is asked without it.
          expect((await open(field(schema), named)).prompt).toBeNull();
          expect(await received()).toEqual({ action: 'decline' });
          const rest = await open(`{"type":"object","properties":{"x":${schema},"y":{"type":"string"}},"required":["y"]}`, named);
          expect(rest.prompt!.questions.map((question) => question.question)).toEqual(['y']);
          await post(rest, { dismiss: true });
        }
        return;
      }
      const declared = parse(schema);
      const array = declared.type === 'array';
      const all = array ? declared.items : declared;
      const listed: any[] = all.enum ?? (all.oneOf ?? all.anyOf).map((each: any) => each.const);
      const opened = await open(field(schema));
      const { options } = opened.prompt!.questions[0]!;
      expect(options.map((option) => option.label)).toEqual(offered);
      // A choice's id says its place in the list, so the ids of those left out are known: none can be sent.
      const left = listed.map((_, index) => `o${index + 1}`).filter((id) => !options.some((option) => option.id === id));
      for (const id of left) expect([id, (await post(opened, { answers: { q1: { options: [id] } } })).status, await stateOf(opened)]).toEqual([id, 400, 'open']);
      await post(opened, { dismiss: true });
      // Exactly the listed values that the reference model allows are offered, and each is sent as it was listed.
      expect(options.map((option) => Number(option.id.slice(1)) - 1)).toEqual(listed.flatMap((value, index) => (allowed(all, value) ? [index] : [])));
      for (const option of options) {
        const { got } = await answer(schema, [], { options: [option.id] });
        const value = array ? got.content.x[0] : got.content.x;
        expect(same(value, listed[Number(option.id.slice(1)) - 1])).toBe(true);
        expect(allowed(declared, got.content.x)).toBe(true);
      }
    });
  }
});

describe('a limit Kansei does not understand', () => {
  const bad = [
    '{"type":"string","minLength":"3"}', '{"type":"string","minLength":-1}', '{"type":"string","minLength":1.5}', '{"type":"string","maxLength":0}', '{"type":"string","minLength":5,"maxLength":3}', '{"type":"string","maxLength":null}',
    '{"type":"string","pattern":5}', '{"type":"string","pattern":"("}', '{"type":"string","pattern":"(a+)+$"}', '{"type":"string","format":"uuid"}', '{"type":"string","format":7}', '{"type":"string","format":"toString"}', '{"type":"string","minimum":3}', '{"type":"string","contentEncoding":"base64"}', '{"type":"string","readOnly":true}',
    '{"type":"integer","minimum":"3"}', '{"type":"integer","minimum":1e999}', '{"type":"integer","minimum":9007199254740993}', '{"type":"integer","exclusiveMinimum":true,"minimum":3}', '{"type":"integer","minimum":5,"maximum":3}', '{"type":"integer","format":"int32"}', '{"type":"number","multipleOf":0.1}', '{"type":"number","maximum":0.1000000000000000055511151231257827}',
    '{"type":"constructor"}', '{"type":["string","null"]}', '{"type":"null"}', '{"type":"object"}', '{"type":"array","items":{"type":"string"}}', '{"type":"array"}', '{"type":"string","dependencies":{}}', '{"type":"string","if":{}}', '{"$ref":"#/x"}', 'true', 'null',
  ];
  for (const schema of bad) {
    test(`${schema} is not asked for`, async () => {
      for (const named of [false, true]) {
        expect((await open(field(schema), named)).prompt).toBeNull();
        expect(await received()).toEqual({ action: 'decline' });
      }
      expect(formRequest('A', 'M', { properties: { x: JSON.parse(schema), y: { type: 'string' } } })?.request.questions.map(({ question }) => question)).toEqual(schema.includes('1e999') || !/9007199254740993|0\.10{5}/.test(schema) ? ['y'] : ['x', 'y']);
    });
  }
  test('the form itself: a word about which fields go together, or a wrong list of needed ones', () => {
    const properties = { x: { type: 'string' }, y: { type: 'string' } };
    expect(formRequest('A', 'M', { type: 'object', properties, required: ['x'], additionalProperties: false, $schema: 's', title: 'T', 'x-order': [] })).not.toBeNull();
    for (const extra of [{ dependentRequired: { x: ['y'] } }, { dependencies: { x: ['y'] } }, { minProperties: 1 }, { maxProperties: 1 }, { propertyNames: {} }, { patternProperties: {} }, { oneOf: [] }, { anyOf: [] }, { allOf: [] }, { not: {} }, { if: {} }, { $ref: '#' }, { type: 'array' }, { required: ['gone'] }, { required: [1] }, { required: 'x' }, { enum: [{}] }]) {
      expect([extra, formRequest('A', 'M', { type: 'object', properties, ...extra })]).toEqual([extra, null]);
    }
  });
  test('what only describes a field is fine', async () => {
    const { got } = await answer('{"type":"integer","title":"T","description":"D","default":1.0000000000000001,"examples":[2],"$comment":"c","deprecated":false,"x-order":1,"_meta":{}}', [], typed('2'));
    expect(got.content.x.source).toBe('2');
  });
});

describe('the formats', () => {
  const table: [format: string, good: string[], bad: string[]][] = [
    ['email', ['me@example.com', 'a.b+c@x-y.co.uk'], ['me', 'me@x', 'a..b@x.com', '.a@x.com', 'a.@x.com', 'a@-x.com', 'a@x-.com', 'a@x..com', 'a b@x.com', 'a@b@x.com', `${'a'.repeat(65)}@x.com`, 'é@x.com']],
    ['uri', ['https://example.com', 'mailto:me@example.com', 'https://x.com/a%20b?c=d#e', 'urn:isbn:1'], ['example.com', '/a', 'https://x.com/a b', 'https://x.com/%zz', 'https://x.com/é', 'https://x.com/#a#b', 'https://x.com:port/', 'https://', 'https://x.com/<a>']],
    ['date', ['2026-12-31', '2028-02-29', '2000-02-29'], ['2026-02-29', '1900-02-29', '2026-13-01', '2026-00-10', '2026-01-00', '26-01-01', '2026-1-1', '2026-12-31T00:00:00Z']],
    ['date-time', ['2026-12-31T18:00:00Z', '2026-12-31t18:00:00.25z', '2026-12-31T18:00:00+09:30'], ['2026-12-31', '2026-12-31T24:00:00Z', '2026-12-31T18:60:00Z', '2026-12-31T18:00:60Z', '2026-12-31T18:00:00', '2026-12-31T18:00:00+24:00', '2026-12-31T18:00:00+09:60', '2026-02-30T18:00:00Z', '2026-12-31 18:00:00Z']],
  ];
  for (const [format, good, bad] of table) {
    test(format, async () => {
      const wrong = bad.map(typed);
      for (const text of good) expect((await answer(`{"type":"string","format":"${format}"}`, wrong.splice(0), typed(text))).got.content.x).toBe(text);
    });
  }
});

describe('random forms against the reference model', () => {
  /** A seeded generator (mulberry32), so a failure can be repeated. */
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tools = (seed: number) => {
    const next = seeded(seed);
    const below = (n: number) => Math.floor(next() * n);
    const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
    const maybe = (chance: number) => next() < chance;
    return { below, pick, maybe };
  };
  const NUMBERS = ['0', '1', '2', '3', '4', '5', '-1', '-2', '1.5', '2.5', '0.1', '2.0', '30e-1', '1e0', '-0', '1.0000000000000001', '2.9999999999999999', '3.0000000000000001', '9007199254740991', '9007199254740993', '1e21', '1e-400'];
  const LIMITS = ['0', '1', '2', '3', '1.5', '-1', '2.0', '30e-1', '3.0000000000000001'];
  const TEXTS = ['a', 'ab', 'abc', 'b1', 'B2', 'ABC', ' a', 'a ', 'é', '👩', '👩a', '2026-02-28', '2026-02-30', 'x'.repeat(9), '1'];
  type Tools = ReturnType<typeof tools>;
  const scalar = ({ below, pick, maybe }: Tools, type: string): string[] => {
    const words = [`"type":"${type}"`];
    if (type === 'string') {
      if (maybe(0.3)) words.push(`"minLength":${below(4)}`);
      if (maybe(0.3)) words.push(`"maxLength":${1 + below(5)}`);
      if (maybe(0.25)) words.push(`"pattern":${JSON.stringify(pick(['^[a-z]', '[0-9]$', '^.{2,3}$', 'b|B', '^\\S+$']))}`);
      if (maybe(0.15)) words.push('"format":"date"');
    } else {
      for (const word of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) if (maybe(0.25)) words.push(`"${word}":${pick(LIMITS)}`);
    }
    return words;
  };
  const listed = ({ below, pick, maybe }: Tools, type: string): { word: string; values: string[] } => {
    const values = Array.from({ length: 1 + below(5) }, () => (type === 'string' && !maybe(0.1) ? JSON.stringify(pick(TEXTS)) : maybe(0.1) ? pick(['"s"', 'true', 'null']) : pick(NUMBERS)));
    const word = pick(['enum', 'enum', 'oneOf', 'anyOf']);
    return { values, word: word === 'enum' ? `"enum":[${values}]` : `"${word}":[${values.map((value) => `{"const":${value}}`)}]` };
  };
  const exactly = (value: any) => !(value instanceof Num) || (exactNumber(value.source) !== null && compare(String(Number(value.source)), value.source) === 0);

  test('250 fields: whatever is Answered meets every limit and is what was entered; whatever is refused would not', async () => {
    const seen = { asked: 0, declined: 0, taken: 0, refused: 0, dismissed: 0 };
    for (let seed = 1; seed <= 250; seed += 1) {
      const t = tools(seed);
      const kind = t.pick(['string', 'integer', 'number', 'string-list', 'integer-list', 'number-list', 'array', 'array']);
      const type = kind === 'array' ? t.pick(['string', 'integer', 'number']) : kind.replace('-list', '');
      const list = kind.includes('list') || kind === 'array' ? listed(t, type) : null;
      const inner = `{${[...scalar(t, type), ...(list ? [list.word] : [])].join(',')}}`;
      const schema = kind === 'array' ? `{"type":"array","items":${inner}${t.maybe(0.3) ? `,"minItems":${t.below(4)}` : ''}${t.maybe(0.3) ? `,"maxItems":${t.below(4)}` : ''}${t.maybe(0.3) ? ',"uniqueItems":true' : ''}}` : inner;
      const declared = parse(schema);
      const opened = await open(field(schema), seed % 2 === 0);
      const at = `seed ${seed}: ${schema}`;
      const values = list?.values.map((value) => parse(value)) ?? [];
      if (!opened.prompt) {
        seen.declined += 1;
        expect([at, await received()]).toEqual([at, { action: 'decline' }]);
        // Declined only for a reason: a number that cannot be kept, the same value twice, or limits nothing meets.
        const each = kind === 'array' ? declared.items : declared;
        const lost = [...Object.values(each), ...values].some((value) => !exactly(value));
        const twice = values.some((value, index) => values.findIndex((other) => same(value, other)) !== index);
        const big = values.some((value) => value instanceof Num && decimal(value.source)![0] % decimal(value.source)![1] === 0n && compare(value.source, '9007199254740991') > 0);
        const fit = values.filter((value) => allowed(each, value)).length;
        const [least, most] = [Number(declared.minItems?.source ?? 0), Number(declared.maxItems?.source ?? 99)];
        const crossed = (low: any, high: any) => low && high && compare(low.source, high.source) > 0;
        const none = (list && !fit) || (kind === 'array' && (least > most || most === 0 || least > fit)) || crossed(each.minimum, each.maximum) || crossed(each.minLength, each.maxLength);
        expect([at, Boolean(lost || twice || big || none)]).toEqual([at, true]);
        continue;
      }
      seen.asked += 1;
      const question = opened.prompt.questions[0]!;
      // What is tried, and the value it stands for (null: no value at all).
      const tries: { answer: PromptAnswer; value: any }[] = list
        ? Array.from({ length: 8 }, () => {
            const options = kind === 'array' ? Array.from({ length: t.below(4) }, () => `o${1 + t.below(values.length + 1)}`) : [`o${1 + t.below(values.length + 1)}`];
            const chosen = options.map((id) => values[Number(id.slice(1)) - 1]);
            return { answer: { options }, value: !options.length || chosen.includes(undefined) || new Set(options).size !== options.length ? null : kind === 'array' ? chosen : chosen[0] };
          })
        : Array.from({ length: 8 }, () => { const text = t.pick(type === 'string' ? TEXTS : t.maybe(0.8) ? NUMBERS : TEXTS); return { answer: typed(text), value: type === 'string' ? text : decimal(text) ? new Num(text) : null }; });
      let done = false;
      for (const { answer: given, value } of tries) {
        const whole = type !== 'integer' || list !== null || value === null || (compare(value.source, '9007199254740991') <= 0);
        const expected = value !== null && allowed(declared, value) && exactly(value) && whole;
        const response = await post(opened, { answers: { q1: given } });
        expect([at, given, response.status]).toEqual([at, given, expected ? 200 : 400]);
        if (!expected) { seen.refused += 1; expect([at, await stateOf(opened)]).toEqual([at, 'open']); continue; }
        seen.taken += 1;
        const got = await received();
        expect([at, got.action, same(got.content.x, value), allowed(declared, got.content.x)]).toEqual([at, 'accept', true, true]);
        done = true;
        break;
      }
      // Each choice on offer is one the reference model allows.
      for (const option of question.options) expect([at, allowed(kind === 'array' ? declared.items : declared, values[Number(option.id.slice(1)) - 1])]).toEqual([at, true]);
      if (!done) { seen.dismissed += 1; await post(opened, { dismiss: true }); expect(await received()).toEqual({ action: 'decline' }); }
    }
    // The run means something only if every outcome came up often.
    expect(Math.min(seen.asked, seen.declined, seen.taken)).toBeGreaterThan(40);
    expect(seen.refused).toBeGreaterThan(100);
  }, 120_000);

  test('20,000 written numbers: taken only when the number sent is the very number written', () => {
    const t = tools(7);
    const digits = (n: number) => Array.from({ length: n }, () => t.below(10)).join('');
    let taken = 0;
    for (let count = 0; count < 20_000; count += 1) {
      const text = `${t.pick(['', '-', '+'])}${digits(t.below(20))}${t.maybe(0.6) ? `.${digits(1 + t.below(20))}` : ''}${t.maybe(0.3) ? `e${t.pick(['', '-', '+'])}${t.below(30)}` : ''}`;
      for (const type of ['number', 'integer'] as const) {
        const value = numberFrom(text, type);
        if (value !== null) taken += 1;
        // Independent: the double nearest to the text, written back, is the same fraction or it is not.
        const written = decimal(text) && /\d/.test(text.split('e')[0]!) && !/\.(e|$)/.test(text) ? text : null;
        const exact = written !== null && compare(JSON.stringify(Number(written)), written) === 0;
        const whole = exact && decimal(written!)![0] % decimal(written!)![1] === 0n && Math.abs(Number(written)) <= 9007199254740991;
        expect([text, type, value !== null]).toEqual([text, type, type === 'number' ? exact : whole]);
        if (value !== null) expect(compare(JSON.stringify(value), text)).toBe(0);
      }
    }
    expect(taken).toBeGreaterThan(2000);
  });
});

test('the check itself: a wrong answer put past the card is found by the server', () => {
  const asked = formRequest('A', 'M', { properties: { x: { type: 'integer', enum: [1, 3], minimum: 3 }, y: { type: 'integer' } }, required: ['x', 'y'] })!;
  const part: PromptPart = { ...asked.request, type: 'prompt', id: 'p', state: 'open' };
  expect(part.questions[0]!.options).toEqual([{ id: 'o2', label: '3' }]);
  expect(answersProblem(part, { q1: { options: ['o2'] }, q2: typed('1.0000000000000001') })).toContain('cannot be sent exactly');
  expect(answersProblem(part, { q1: { options: ['o2'] }, q2: typed('1.0') })).toBeNull();
});
