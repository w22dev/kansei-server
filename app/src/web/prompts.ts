import { isHeldNotice, takesText, typedAnswer } from '../server/prompt-rules.ts';
import type { PromptAnswer, PromptPart, PromptQuestion } from './api.ts';

/** What is picked in an open prompt, by question id. */
export type Picked = Record<string, string[]>;

export const typedText = (texts: Record<string, string>, id: string) => texts[id]?.trim() ?? '';

/** Picks an option, or takes it back. Without `multiple`, picking one takes the other back. */
export function togglePick(picked: Picked, question: PromptQuestion, optionId: string): Picked {
  const now = picked[question.id] ?? [];
  const without = now.filter((id) => id !== optionId);
  const on = without.length < now.length;
  return { ...picked, [question.id]: on ? without : question.multiple ? [...now, optionId] : [optionId] };
}

/** The answers as they stand, or null while a question that must be answered is not. Picks keep the order they are listed in. */
export function promptAnswers(part: PromptPart, picked: Picked, texts: Record<string, string>): Record<string, PromptAnswer> | null {
  const answers: Record<string, PromptAnswer> = {};
  for (const question of part.questions) {
    const options = question.options.map((option) => option.id).filter((id) => picked[question.id]?.includes(id));
    const text = takesText(part, question) ? typedAnswer(question, texts[question.id]) : '';
    if (!options.length && !text.trim() && !question.optional) return null;
    if (!options.length && !text) continue;
    answers[question.id] = { options, ...(text ? { text } : {}) };
  }
  return answers;
}

/** A dismissed question keeps its card. Approvals, secrets and Kansei's own notice end as a line, as does one that asked only for secrets. */
export const showsDismissedCard = (part: PromptPart) =>
  part.state === 'dismissed' && part.kind === 'question' && !isHeldNotice(part) && part.questions.some((question) => !question.secret);

/** A note as it goes into the message box or onto the clipboard, saying which question it is about. */
export const noteText = (question: PromptQuestion, text: string) => `About “${question.question}”: ${text.trim()}`;

/**
 * Notes for the chat typed next to questions whose answers can only be a choice, by "part/question". Never part of an
 * answer and never sent from here. They are kept while Kansei is open, so a card that closes does not take one with it.
 */
class Notes {
  #notes: Readonly<Record<string, string>> = {};
  #listeners = new Set<() => void>();
  get = (): Readonly<Record<string, string>> => this.#notes;
  set = (key: string, text: string): void => {
    this.#notes = { ...this.#notes, [key]: text };
    if (!text) delete (this.#notes as Record<string, string>)[key];
    for (const listener of this.#listeners) listener();
  };
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
}
export const notes = new Notes();
export const noteKey = (part: Pick<PromptPart, 'id'>, question: Pick<PromptQuestion, 'id'>) => `${part.id}/${question.id}`;
