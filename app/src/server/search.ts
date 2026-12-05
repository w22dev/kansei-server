import type { SearchRow } from './db.ts';

/** The most matches one search returns: the newest ones. */
const MAX_MATCHES = 500;

/** Text as the search compares it: capitals, accents and full-width forms do not matter. */
export const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Markdown as it reads once drawn, so words on both sides of a **bold** mark or a link are still found together.
 * Underscores stay: names such as `user_id` are searched for more often than `_italics_` are written.
 */
export const readable = (text: string) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]|~~/g, '');

/** Everything in a message that the chat draws as words: its text, its files' names, and what the agent showed. */
function wordsOf(row: SearchRow): string[] {
  const words: (string | undefined)[] = [row.text, readable(row.text), ...row.files];
  for (const part of row.parts) {
    if (part.type === 'prompt') words.push(part.title, part.detail, part.code, ...part.questions.map((question) => question.question));
    else if (part.type === 'card') words.push(part.title, part.body, part.body && readable(part.body), ...(part.fields ?? []).flatMap((field) => [field.label, field.value]));
    else if (part.type === 'code') words.push(part.code, part.title);
    else words.push(part.caption, part.file.name);
  }
  return words.filter((text): text is string => Boolean(text));
}

/**
 * The messages of a chat that contain `query` as typed (one phrase, not separate words), oldest first.
 * `rows` are the chat's messages newest first; when there are very many matches the newest are kept.
 * The native app's own search (`ChatSearch.found`) finds the same messages among the ones it has loaded.
 */
export function searchChat(rows: SearchRow[], query: string): { id: string; seq: number }[] {
  const needle = fold(query.trim());
  if (!needle) return [];
  const matches: { id: string; seq: number }[] = [];
  for (const row of rows) {
    if (!wordsOf(row).some((text) => fold(text).includes(needle))) continue;
    matches.push({ id: row.id, seq: row.seq });
    if (matches.length === MAX_MATCHES) break;
  }
  return matches.reverse();
}
