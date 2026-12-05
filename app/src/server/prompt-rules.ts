import type { AnswerRule, PromptAnswer, PromptPart, PromptQuestion } from './types.ts';

/**
 * What an answer to a question may hold. The web UI uses it to draw a card, the server to check an answer before the
 * card says Answered. `takesText`, `takesNote` and `isHeldNotice` are mirrored in apple/Kansei/Model/Models.swift.
 */

/** The id of the notice that says agent messages are held starts with this. */
export const HELD_NOTICE = 'held-';

/** Kansei's own notice with its Continue button. Nobody reads an answer to it, so it has only the button. */
export const isHeldNotice = (part: Pick<PromptPart, 'id'>) => part.id.startsWith(HELD_NOTICE);

type Asked = Pick<PromptPart, 'id' | 'kind' | 'source'>;

/**
 * Whether a question's answer may hold the owner's own words. An agent's own question always takes them, next to a
 * choice or instead of one. A question from a runtime (Cursor, an ACP form) takes them only where its answer has a place for words.
 */
export const takesText = (part: Asked, question: PromptQuestion): boolean =>
  question.secret === true || question.text === true || (part.kind === 'question' && part.source === 'agent' && question.text !== false && !isHeldNotice(part));

/** Whether a question has a separate box for a note for the chat: one whose own answer can only be a choice. */
export const takesNote = (part: Asked, question: PromptQuestion): boolean =>
  part.kind === 'question' && !question.secret && !takesText(part, question) && !isHeldNotice(part);

/** A question's answer in words, for an agent: what was picked, and what the owner typed, told apart. */
export function answerWords(question: PromptQuestion, given: PromptAnswer | undefined): string {
  const picked = (given?.options ?? []).map((id) => question.options.find((option) => option.id === id)?.label ?? id).join(', ');
  const text = given?.text?.trim() ?? '';
  return picked && text ? `${picked} (added: ${text})` : picked || text;
}

/** The formats Kansei checks. Each takes a part of what the standard allows, and nothing it does not. */
const FORMATS: Record<string, [(text: string) => boolean, string]> = {
  email: [(text) => text.length <= 254 && /^(?=.{1,64}@)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(text), 'an email address'],
  uri: [(text) => /^[A-Za-z][A-Za-z0-9+.-]*:([\w.~:/?@!$&'()*+,;=-]|%[0-9A-Fa-f]{2})+(#([\w.~:/?@!$&'()*+,;=-]|%[0-9A-Fa-f]{2})*)?$/.test(text) && URL.canParse(text), 'a full address, such as https://example.com'],
  date: [(text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && realDay(text), 'a date such as 2026-12-31'],
  'date-time': [(text) => /^\d{4}-\d{2}-\d{2}[Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/.test(text) && realDay(text), 'a date and time such as 2026-12-31T18:00:00Z'],
};
export const isCheckedFormat = (format: string) => Object.hasOwn(FORMATS, format);

/** Whether a day exists: 2026-02-30 does not. */
function realDay(text: string): boolean {
  const day = new Date(`${text.slice(0, 10)}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text.slice(0, 10));
}

const NUMBER = /^([+-]?)(?:(\d+)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
/** A written number with one spelling for each value ("1.50", "15e-1" and "1.5" are one), or null for other text. */
function spelling(text: string): string | null {
  const found = NUMBER.exec(text);
  if (!found) return null;
  const [, sign, whole = '', part = found[4] ?? '', , power = '0'] = found;
  const digits = (whole + part).replace(/^0+/, '');
  const short = digits.replace(/0+$/, '');
  return short ? `${sign === '-' ? '-' : ''}${short}e${BigInt(power) - BigInt(part.length) + BigInt(digits.length - short.length)}` : '0';
}
/** A written number as a number, or null when that would change its value (1.0000000000000001 would become 1). */
export function exactNumber(text: string): number | null {
  const written = spelling(text);
  const value = Number(text);
  return written !== null && Number.isFinite(value) && spelling(String(value)) === written ? value : null;
}
/** Whether a number is one a whole-number field takes. One too large to count up to could be another one by the time it arrives. */
export const isWhole = (value: number) => Number.isSafeInteger(value);

/** A typed number as it will be sent, or null when the text is not one, or when sending it would change it. */
export function numberFrom(text: string, kind: 'number' | 'integer'): number | null {
  const value = exactNumber(text.trim());
  return value === null || (kind === 'integer' && !isWhole(value)) ? null : value;
}

/** What is wrong with a value, typed or listed, as the end of a sentence, or null. Never repeats it: it can be a password. */
export function valueProblem(value: string | number, rule: AnswerRule): string | null {
  if (typeof value === 'number') {
    if (rule.type === 'integer' && !isWhole(value)) return 'needs a whole number';
    if (rule.min !== undefined && value < rule.min) return `needs a number of at least ${rule.min}`;
    if (rule.max !== undefined && value > rule.max) return `needs a number of at most ${rule.max}`;
    if (rule.above !== undefined && value <= rule.above) return `needs a number above ${rule.above}`;
    if (rule.below !== undefined && value >= rule.below) return `needs a number below ${rule.below}`;
    return null;
  }
  const length = [...value].length;
  if (rule.min !== undefined && length < rule.min) return `needs at least ${rule.min} characters`;
  if (rule.max !== undefined && length > rule.max) return `takes at most ${rule.max} characters`;
  const format = rule.format === undefined ? undefined : FORMATS[rule.format];
  if (format && !format[0](value)) return `needs ${format[1]}`;
  if (rule.pattern !== undefined && (length > 1000 || !new RegExp(rule.pattern, 'u').test(value))) return 'is not in the form it asks for';
  return null;
}

/** The same for what the owner typed. Words are kept as they were typed, spaces and all. */
function textProblem(text: string, rule: AnswerRule): string | null {
  if (rule.type === 'string') {
    if (!text.trim()) return 'has only spaces';
    const problem = valueProblem(text, rule);
    return problem && text !== text.trim() && !valueProblem(text.trim(), rule) ? 'must not start or end with a space' : problem;
  }
  if (rule.type === 'choices') return null;
  const value = numberFrom(text, rule.type);
  if (value !== null) return valueProblem(value, rule);
  const whole = rule.type === 'integer' ? 'needs a whole number' : 'needs a number';
  return spelling(text.trim()) === null || (rule.type === 'integer' && exactNumber(text.trim()) !== null && !Number.isInteger(Number(text))) ? whole : `${whole} with fewer digits: this one cannot be sent exactly`;
}

/** What the owner typed, as it counts: a runtime's text field gets it exactly, anything else without the spaces around it. */
export const typedAnswer = (question: Pick<PromptQuestion, 'rule'>, text: string | undefined): string =>
  question.rule?.type === 'string' ? text ?? '' : text?.trim() ?? '';

/**
 * Why these answers to a question cannot be sent, or null when they can. Checked before the card says Answered, so
 * whoever asked gets exactly what was answered: nothing is dropped, cut or turned into another kind of value.
 */
export function answersProblem(part: PromptPart, answers: Record<string, PromptAnswer>): string | null {
  const known = new Set(part.questions.map((question) => question.id));
  if (Object.keys(answers).some((id) => !known.has(id))) return 'That answer is for a question that is not here.';
  for (const question of part.questions) {
    const given = answers[question.id];
    const picked = given?.options ?? [];
    const text = typedAnswer(question, given?.text);
    const name = `"${question.question}"`;
    if (new Set(picked).size !== picked.length) return `${name} has the same choice twice.`;
    if (!question.multiple && picked.length > 1) return `${name} takes one choice.`;
    if (text && !takesText(part, question)) return `${name} only takes one of the listed choices.`;
    if (!picked.length && !text) {
      if (question.optional) continue;
      return `Answer ${name} first.`;
    }
    const { rule } = question;
    if (!rule) continue;
    if (rule.type === 'choices') {
      if (rule.min !== undefined && picked.length < rule.min) return `${name} needs at least ${rule.min} choices.`;
      if (rule.max !== undefined && picked.length > rule.max) return `${name} takes at most ${rule.max} choices.`;
    } else {
      const problem = textProblem(text, rule);
      if (problem) return `${name} ${problem}.`;
    }
  }
  return null;
}
