import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './db.ts';
import type { Message, SecretInfo } from './types.ts';

/** Names a secret can have: an environment variable name, so the Workspace backend can read it as one. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/**
 * Names the backend's own environment needs, or that would change how a program runs or which account it uses.
 * A secret with one of these names would replace them.
 */
const RESERVED = /^(PATH|HOME|TMPDIR|LANG|PORT|HOST|SHELL|USER|PWD|NODE_OPTIONS|NODE_PATH|BUN_.*|KANSEI_.*|LD_.*|DYLD_.*)$/;
/** Shorter values are not hidden in text: they would match ordinary words. */
const MIN_HIDDEN = 6;
/** The longest value a secret can hold. Every secret is also an environment variable of the Workspace backend. */
export const MAX_SECRET_LENGTH = 32_000;

export class SecretError extends Error {}

/** `value` with `change` applied to every string in it, however deep. */
export function mapStrings<T>(value: T, change: (text: string) => string): T {
  if (typeof value === 'string') return change(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)])) as T;
  return value;
}

/**
 * Secrets the owner typed into a prompt (API keys, passwords, tokens), and sensitive values one agent saved to hand
 * to another (share_secret). Each value is a file of its own under `<home>/secrets/`, readable only by the owner,
 * outside the Workspace so it is never versioned or served.
 * The Workspace backend gets every secret as an environment variable; agents on this machine read the file.
 */
export class Secrets {
  readonly folder: string;
  /** Values by name, read once; cleared whenever a secret changes. */
  #values: Map<string, string> | null = null;
  /** Called with the saved messages a new secret's value was removed from, so open chats can show the change. */
  onScrubbed: ((messages: Message[]) => void) | null = null;

  constructor(home: string, private readonly store: Store) {
    this.folder = join(home, 'secrets');
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    try { chmodSync(this.folder, 0o700); } catch { /* best effort */ }
  }

  /** Throws unless `name` can be a secret's name. */
  static check(name: string): void {
    if (!SECRET_NAME.test(name)) throw new SecretError('A secret\'s name is in capitals, digits and underscores, like OPENAI_API_KEY.');
    if (RESERVED.test(name)) throw new SecretError(`${name} is reserved. Choose another name.`);
  }

  path(name: string): string {
    Secrets.check(name);
    return join(this.folder, name);
  }

  list(): SecretInfo[] {
    return this.store.secrets().filter((secret) => existsSync(join(this.folder, secret.name)));
  }

  /** A saved secret's name and notes, without its value. */
  info(name: string): SecretInfo | null {
    return this.list().find((secret) => secret.name === name) ?? null;
  }

  has(name: string): boolean {
    return SECRET_NAME.test(name) && existsSync(join(this.folder, name));
  }

  get(name: string): string | null {
    if (!this.has(name)) return null;
    return readFileSync(join(this.folder, name), 'utf8');
  }

  /** `shared` marks a value an agent saved itself, rather than one the owner typed. */
  set(name: string, value: string, info: { description?: string; savedBy?: string; shared?: boolean } = {}): SecretInfo {
    Secrets.check(name);
    if (!value) throw new SecretError('The secret is empty.');
    if (value.length > MAX_SECRET_LENGTH) throw new SecretError(`That is too long for a secret. The limit is ${MAX_SECRET_LENGTH.toLocaleString('en-US')} characters.`);
    const file = join(this.folder, name);
    writeFileSync(file, value, { mode: 0o600 });
    chmodSync(file, 0o600);
    this.#values = null;
    // The value may already be in a chat from before it was a secret. Take it out of what is saved.
    const hidden = value.trim();
    if (hidden.length >= MIN_HIDDEN) {
      const changed = this.store.scrubMessages(hidden, `[secret ${name}]`);
      if (changed.length) this.onScrubbed?.(changed);
    }
    return this.store.saveSecret({ name, description: info.description?.slice(0, 500) ?? null, savedBy: info.savedBy ?? null, shared: info.shared === true });
  }

  remove(name: string): boolean {
    if (!this.has(name)) return false;
    rmSync(join(this.folder, name), { force: true });
    this.store.deleteSecret(name);
    this.#values = null;
    return true;
  }

  #all(): Map<string, string> {
    this.#values ??= new Map(this.list().flatMap((secret) => {
      const value = this.get(secret.name);
      return value === null ? [] : [[secret.name, value] as const];
    }));
    return this.#values;
  }

  /** Every secret as environment variables, for the Workspace backend. */
  env(): Record<string, string> {
    return Object.fromEntries(this.#all());
  }

  /** Text with any saved secret's value replaced by its name, so it never shows in a reply or a log by accident. */
  redact(text: string): string {
    if (!text) return text;
    let result = text;
    for (const [name, raw] of this.#all()) {
      const value = raw.trim();
      if (value.length >= MIN_HIDDEN && result.includes(value)) result = result.split(value).join(`[secret ${name}]`);
    }
    return result;
  }

  /** `value` with every string in it redacted: a card, a question or any other part of a reply. */
  redactDeep<T>(value: T): T {
    return mapStrings(value, (text) => this.redact(text));
  }
}
