import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Reads the program out of an agent's command, which `/bin/sh -c` runs. Kansei never runs or expands anything to find
 * it: what only the shell can know (`$AGENT acp`) is reported as not known.
 */

export interface CommandLine {
  /** The program the first command starts, unquoted, or null when only the shell can tell. A leading `~/` is the home folder. */
  program: string | null;
  /** That program and its arguments, unquoted, up to the first one only the shell can tell. */
  words: string[];
  /** It sets PATH first, so a program is not looked for where Kansei would look. */
  setsPath: boolean;
}

/** Words of the shell itself. They are no program, and what follows them may be anything. */
const SHELL_WORDS = new Set([
  '!', '.', ':', '[[', 'builtin', 'case', 'cd', 'command', 'eval', 'exec', 'export', 'for', 'function', 'if', 'set', 'source', 'time', 'trap', 'umask', 'unset', 'until', 'while',
]);

/** Thrown by the scanners below when a quote or substitution does not end. */
class Unclosed extends Error {}

/** The index after the substitution that starts at `at` (a `$` or a backtick). */
function afterSubstitution(text: string, at: number): number {
  if (text[at] === '`') {
    for (let i = at + 1; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '`') return i + 1;
    }
    throw new Unclosed();
  }
  const open = text[at + 1];
  // $'…' has escapes of its own, so where it ends is left to the shell.
  if (open === "'") throw new Unclosed();
  // "$NAME": the name is read as ordinary text.
  if (open !== '(' && open !== '{') return at + 1;
  const close = open === '(' ? ')' : '}';
  let depth = 1;
  for (let i = at + 2; i < text.length;) {
    const char = text[i]!;
    if (char === '\\') i += 2;
    else if (char === "'") i = afterSingle(text, i);
    else if (char === '"') i = readDouble(text, i).end;
    else if (char === '`' || (char === '$' && /[({']/.test(text[i + 1] ?? ''))) i = afterSubstitution(text, i);
    else {
      if (char === open) depth++;
      else if (char === close && --depth === 0) return i + 1;
      i++;
    }
  }
  throw new Unclosed();
}

function afterSingle(text: string, at: number): number {
  const end = text.indexOf("'", at + 1);
  if (end < 0) throw new Unclosed();
  return end + 1;
}

function readDouble(text: string, at: number): { end: number; value: string; dynamic: boolean } {
  let value = '';
  let dynamic = false;
  for (let i = at + 1; i < text.length;) {
    const char = text[i]!;
    if (char === '"') return { end: i + 1, value, dynamic };
    if (char === '\\') {
      const next = text[i + 1] ?? '';
      if (next !== '\n') value += /[$`"\\]/.test(next) ? next : `\\${next}`;
      i += 2;
    } else if (char === '$' && text[i + 1] === "'") {
      // Inside double quotes $' is a plain $ and a plain quote.
      value += char;
      i++;
    } else if (char === '$' || char === '`') {
      dynamic = true;
      i = afterSubstitution(text, i);
    } else {
      value += char;
      i++;
    }
  }
  throw new Unclosed();
}

/** One word of a command, starting at `at`. `dynamic` when the shell still has to expand it. */
function readWord(text: string, at: number): { end: number; value: string; dynamic: boolean } {
  let value = '';
  let dynamic = false;
  let i = at;
  if (text[i] === '~') {
    if (text[i + 1] === '/') { value = join(process.env.HOME ?? homedir(), '/'); i += 2; }
    else dynamic = true;
  }
  while (i < text.length && !/[\s;|&<>()]/.test(text[i]!)) {
    const char = text[i]!;
    if (char === '\\') {
      if (text[i + 1] !== '\n') value += text[i + 1] ?? '\\';
      i += 2;
    } else if (char === "'") {
      const end = afterSingle(text, i);
      value += text.slice(i + 1, end - 1);
      i = end;
    } else if (char === '"') {
      const quoted = readDouble(text, i);
      value += quoted.value;
      dynamic ||= quoted.dynamic;
      i = quoted.end;
    } else if (char === '$' || char === '`') {
      dynamic = true;
      i = afterSubstitution(text, i);
    } else {
      if (/[*?[{]/.test(char)) dynamic = true;
      value += char;
      i++;
    }
  }
  return { end: i, value, dynamic };
}

export function parseCommand(command: string): CommandLine {
  const text = command.trim();
  const words: string[] = [];
  let setsPath = false;
  try {
    for (let i = 0; i < text.length;) {
      if (/[ \t]/.test(text[i]!)) { i++; continue; }
      if (text[i] === '\\' && text[i + 1] === '\n') { i += 2; continue; }
      // The end of the first command, or a comment.
      if (/[\s;|&<>()#]/.test(text[i]!)) break;
      const word = readWord(text, i);
      const assigned = words.length ? null : /^([A-Za-z_]\w*)\+?=/.exec(text.slice(i));
      i = word.end;
      if (assigned) { if (assigned[1] === 'PATH') setsPath = true; continue; }
      if (word.dynamic || (!words.length && (!word.value || SHELL_WORDS.has(word.value)))) break;
      words.push(word.value);
    }
  } catch (error) {
    if (!(error instanceof Unclosed)) throw error;
  }
  return { program: words[0] ?? null, words, setsPath };
}
