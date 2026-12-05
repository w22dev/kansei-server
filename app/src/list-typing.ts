/**
 * Bullet lists in the message box, as in T3 Code's composer. Mirrored by `ListTyping` in the native app
 * (`apple/Kansei/Model/ListTyping.swift`); change them together.
 *
 * The box stays plain text, so a bullet is the character "• ". Each rule looks at one keystroke, as the
 * difference between the text before it and after it:
 * - "- " or "* " typed at the start of a line becomes "• ".
 * - A new line after a bullet starts with its own bullet. A new line on an empty bullet ends the list instead.
 * - Backspace right after a bullet takes the whole bullet away.
 * Pasted text is left alone. On send, `listMarkdown` turns "• " back into "- ", so agents get plain Markdown.
 */

const BULLET = '• ';
const isIndent = (char: string | undefined) => char === ' ' || char === '\t';

/**
 * The text after one keystroke with the list rules applied, and where the caret goes; null when no rule applies.
 * `caret` is where the caret is after the keystroke, when known: it tells which of two equal characters was typed.
 */
export function listEdit(before: string, after: string, caret?: number): { text: string; caret: number } | null {
  if (after.length === before.length + 1) {
    let at = 0;
    if (caret !== undefined && caret > 0 && after.slice(0, caret - 1) + after.slice(caret) === before) {
      at = caret - 1;
    } else {
      while (at < before.length && before[at] === after[at]) at++;
      if (after.slice(at + 1) !== before.slice(at)) return null;
      // A new line typed before another could be either; take the first, at the end of the line above.
      while (after[at] === '\n' && after[at - 1] === '\n') at--;
    }
    const typed = after[at];
    const lineStart = after.lastIndexOf('\n', at - 1) + 1;
    const head = after.slice(lineStart, at);
    let indent = 0;
    while (isIndent(head[indent])) indent++;

    if (typed === ' ' && indent === head.length - 1 && (head.endsWith('-') || head.endsWith('*'))) {
      return { text: after.slice(0, at - 1) + BULLET + after.slice(at + 1), caret: at + 1 };
    }
    if (typed === '\n' && head.startsWith(BULLET, indent)) {
      const lineEnd = after.indexOf('\n', at + 1);
      const rest = after.slice(at + 1, lineEnd === -1 ? undefined : lineEnd);
      // An empty bullet: the list ends and the line is left empty.
      if (head.length === indent + BULLET.length && !rest.trim()) {
        return { text: after.slice(0, lineStart) + after.slice(at + 1), caret: lineStart };
      }
      const next = head.slice(0, indent) + BULLET;
      return { text: after.slice(0, at + 1) + next + after.slice(at + 1), caret: at + 1 + next.length };
    }
    return null;
  }

  if (after.length === before.length - 1) {
    let at = 0;
    if (caret !== undefined && before.slice(0, caret) + before.slice(caret + 1) === after) {
      at = caret;
    } else {
      while (at < after.length && before[at] === after[at]) at++;
      if (before.slice(at + 1) !== after.slice(at)) return null;
    }
    // The space of a bullet was deleted: take the "•" with it.
    const lineStart = before.lastIndexOf('\n', at - 1) + 1;
    const head = before.slice(lineStart, at + 1);
    let indent = 0;
    while (isIndent(head[indent])) indent++;
    if (head.length === indent + BULLET.length && head.endsWith(BULLET)) {
      return { text: after.slice(0, at - 1) + after.slice(at), caret: at - 1 };
    }
  }
  return null;
}

/** The message as sent: each bullet written back as a Markdown list item. */
export const listMarkdown = (text: string) => text.replace(/^([ \t]*)• /gm, '$1- ');
