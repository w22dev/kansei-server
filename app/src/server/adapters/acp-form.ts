import { isCheckedFormat, valueProblem } from '../prompt-rules.ts';
import type { PromptRequest } from '../runs.ts';
import type { AnswerRule, PromptOption, PromptQuestion } from '../types.ts';

/** An ACP form (`elicitation/create`) as questions in the chat, each taking only answers the form declared. */

type Json = Record<string, unknown>;
/** A field as the form declares it, unchecked. */
export type FieldSchema = Json;
interface Field { key: string; type: string; values: Map<string, unknown> }
export interface Form { request: PromptRequest; keys: Map<string, Field> }

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Words of JSON Schema that say something about a value without limiting it. */
const REMARKS = ['title', 'description', 'default', 'examples', 'deprecated', 'writeOnly', '$comment', '_meta'];
const CHOICES = ['enum', 'enumNames', 'oneOf', 'anyOf'];
/**
 * All the words Kansei understands, by the type of field. A field with any other word is not asked for: Kansei would
 * not know whether an answer is one the field takes.
 */
const WORDS: Record<string, string[]> = {
  string: [...CHOICES, 'minLength', 'maxLength', 'pattern', 'format'],
  number: [...CHOICES, 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  integer: [...CHOICES, 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  boolean: [],
  array: ['items', 'minItems', 'maxItems', 'uniqueItems'],
};
/** The last three are about fields that are not listed, which Kansei never sends, or that nothing refers to. */
const FORM_WORDS = ['type', 'properties', 'required', '$schema', '$id', 'additionalProperties', 'unevaluatedProperties', '$defs', 'definitions'];
const knows = (schema: Json, words: string[]) => Object.keys(schema).every((word) => words.includes(word) || REMARKS.includes(word) || word.startsWith('x-'));

/** Thrown for a field Kansei cannot ask for so that every answer is one the field takes. */
class Unsupported extends Error {}
/** A limit as the schema gives it: absent, or a number of the right kind. Anything else is a limit Kansei cannot keep. */
function limit(schema: Json, word: string, kind: 'count' | 'number'): number | undefined {
  const value = schema[word];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || (kind === 'count' && !(Number.isSafeInteger(value) && value >= 0))) throw new Unsupported();
  return value;
}
/** Only the limits that are there. No value meets a lower one above the upper one. */
function limits(type: AnswerRule['type'], rest: Omit<AnswerRule, 'type'>): AnswerRule {
  if ((rest.min ?? -Infinity) > (rest.max ?? Infinity)) throw new Unsupported();
  return { type, ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) };
}

/** A pattern Kansei can check. Not one with a repeated group or a back-reference, which some texts make take forever. */
function safePattern(pattern: string): boolean {
  if (pattern.length > 200 || /\)[*+{?]|\\[1-9k]/.test(pattern)) return false;
  try { new RegExp(pattern, 'u'); return true; } catch { return false; }
}

type Scalar = 'string' | 'number' | 'integer';
/** The limits on one value. */
function ruleOf(schema: Json, type: Scalar): AnswerRule {
  if (type !== 'string') {
    return limits(type, { min: limit(schema, 'minimum', 'number'), max: limit(schema, 'maximum', 'number'), above: limit(schema, 'exclusiveMinimum', 'number'), below: limit(schema, 'exclusiveMaximum', 'number') });
  }
  const { pattern, format } = schema;
  if (pattern !== undefined && (typeof pattern !== 'string' || !safePattern(pattern))) throw new Unsupported();
  // A password is only drawn differently.
  if (format !== undefined && format !== 'password' && (typeof format !== 'string' || !isCheckedFormat(format))) throw new Unsupported();
  return limits('string', { min: limit(schema, 'minLength', 'count'), max: limit(schema, 'maxLength', 'count'), pattern, format: format === 'password' ? undefined : format as string | undefined });
}

interface Choice { id: string; value: unknown; label: string }
/** The listed values that also keep every other limit of the field, or null when the schema lists none. */
function choicesOf(schema: Json, type: Scalar, rule: AnswerRule): Choice[] | null {
  const [word, ...more] = (['enum', 'oneOf', 'anyOf'] as const).filter((each) => each in schema);
  if (!word) return null;
  const list = schema[word];
  if (more.length || !Array.isArray(list)) throw new Unsupported();
  let entries: { value: unknown; name?: string }[];
  if (word === 'enum') {
    const names = Array.isArray(schema.enumNames) && schema.enumNames.length === list.length ? schema.enumNames : [];
    entries = list.map((value, index) => ({ value, name: str(names[index]) }));
  } else {
    if (!list.every((entry) => isObject(entry) && 'const' in entry && knows(entry, ['const', 'type']) && (entry.type ?? type) === type)) throw new Unsupported();
    entries = (list as Json[]).map((entry) => ({ value: entry.const, name: str(entry.title) }));
  }
  // The same value twice matches none of `oneOf`. A number the agent wrote that cannot be kept exactly could not be sent back.
  if (new Set(entries.map((entry) => entry.value)).size !== entries.length) throw new Unsupported();
  if (entries.some(({ value }) => typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))))) throw new Unsupported();
  const choices = entries.flatMap(({ value, name }, index) => {
    if (typeof value !== (type === 'string' ? 'string' : 'number') || valueProblem(value as string | number, rule)) return [];
    return [{ id: `o${index + 1}`, value, label: name ?? (String(value).trim() ? String(value) : JSON.stringify(value)) }];
  });
  if (!choices.length) throw new Unsupported();
  // Names that are alike would not say which value is picked.
  return new Set(choices.map(({ label }) => label)).size === choices.length ? choices : choices.map((choice) => ({ ...choice, label: JSON.stringify(choice.value) }));
}

interface Asked { type: string; choices: Choice[]; multiple?: boolean; rule?: AnswerRule; hint?: string }
const typeOf = (schema: Json): string => {
  const { type = 'string' } = schema;
  if (typeof type !== 'string' || !Object.hasOwn(WORDS, type) || !knows(schema, ['type', ...WORDS[type]!])) throw new Unsupported();
  return type;
};
function askFor(schema: Json): Asked {
  const type = typeOf(schema);
  if (type === 'boolean') return { type, choices: [{ id: 'o1', value: true, label: 'Yes' }, { id: 'o2', value: false, label: 'No' }] };
  if (type === 'array') {
    const items = schema.items;
    if (!isObject(items) || !['boolean', 'undefined'].includes(typeof schema.uniqueItems)) throw new Unsupported();
    const each = typeOf(items);
    if (each === 'boolean' || each === 'array') throw new Unsupported();
    const choices = choicesOf(items, each as Scalar, ruleOf(items, each as Scalar));
    const rule = limits('choices', { min: limit(schema, 'minItems', 'count'), max: limit(schema, 'maxItems', 'count') });
    // Each choice can be picked once, and none picked is no answer.
    if (!choices || rule.max === 0 || (rule.min ?? 0) > choices.length) throw new Unsupported();
    return { type, choices, multiple: true, rule };
  }
  const rule = ruleOf(schema, type as Scalar);
  const choices = choicesOf(schema, type as Scalar, rule);
  if (choices) return { type, choices };
  if (type === 'string') {
    if (rule.max === 0) throw new Unsupported(); // only empty text, which is no answer
    return { type, choices: [], rule };
  }
  return { type, choices: [], rule, hint: type === 'integer' ? 'A whole number' : 'A number' };
}
/** How a field is asked for, or null when Kansei cannot ask for it so that every answer is one the field takes. */
function ask(schema: Json): Asked | null {
  try { return askFor(schema); } catch (error) { if (error instanceof Unsupported) return null; throw error; }
}

/**
 * The form as questions in the chat. A field with choices takes only those; a typed field says what it takes
 * (`rule`). An optional field Kansei cannot ask for is left out, which the form allows. Null when that leaves nothing
 * to ask, or when the form needs something Kansei cannot give.
 */
export function formRequest(agentName: string, message: string, schema: Json | { properties?: unknown; required?: unknown }): Form | null {
  const { type = 'object', properties, required = [] } = schema as Json;
  if (type !== 'object' || !isObject(properties) || !Array.isArray(required) || !knows(schema as Json, FORM_WORDS)) return null;
  if (required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key))) return null;
  const fields = Object.entries(properties).map(([key, field]) => ({ key, field: isObject(field) ? field : {}, asked: isObject(field) && key !== '__proto__' ? ask(field) : null }));
  if (fields.some(({ key, asked }) => !asked && required.includes(key))) return null;
  const shown = fields.filter((entry) => entry.asked);
  if (!shown.length) return null;

  const keys = new Map<string, Field>();
  const questions = shown.map(({ key, field, asked }, index): PromptQuestion => {
    const id = `q${index + 1}`;
    const values = new Map<string, unknown>();
    const options = asked!.choices.map(({ id: optionId, value, label }): PromptOption => {
      values.set(optionId, value);
      return { id: optionId, label };
    });
    keys.set(id, { key, type: asked!.type, values });
    const title = str(field.title);
    const description = str(field.description);
    // A password or key the agent asks for: masked, and never kept in the chat. Only the agent receives it.
    const secret = !options.length && (field.format === 'password' || field.writeOnly === true || /pass(word|phrase)?|secret|token|api.?key|pin\b/i.test(`${key} ${title ?? ''}`));
    const label = shown.length === 1 && fields.length === 1 ? message : title ?? description ?? key;
    const placeholder = description && description !== label ? description : asked!.hint;
    return {
      id, question: label, options,
      ...(asked!.multiple ? { multiple: true } : {}),
      text: !options.length,
      ...(asked!.rule ? { rule: asked!.rule } : {}),
      ...(secret ? { secret: true } : {}),
      ...(placeholder ? { placeholder: clip(placeholder, 120) } : {}),
      ...(!required.includes(key) ? { optional: true } : {}),
    };
  });
  return { request: { kind: 'question', source: 'runtime', title: fields.length === 1 ? message : `${agentName}: ${message}`, questions }, keys };
}
