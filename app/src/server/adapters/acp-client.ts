import { exactNumber } from '../prompt-rules.ts';
import { killTree } from './util.ts';

/** A JSON-RPC error from the agent, or a request it could not answer. */
export class AcpError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

type Json = Record<string, unknown>;

/** A form's numbers are limits and choices: one that cannot be kept as it was written is read as NaN, which no form takes. */
const exactly = (_key: string, value: unknown, context?: { source?: string }): unknown =>
  typeof value === 'number' && context?.source !== undefined && exactNumber(context.source) === null ? NaN : value;

/**
 * A connection to an agent that speaks the Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC 2.0,
 * one message per line on the agent's stdin and stdout. Kansei is the client: it starts the agent, sends prompts,
 * reads its updates, and answers the agent's own requests (permission, questions).
 */
export class AcpConnection {
  #proc: ReturnType<typeof Bun.spawn>;
  #stdin: import('bun').FileSink;
  #nextId = 1;
  #pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void; answered?(ok: boolean, result: Json): void }>();
  #closed = false;
  #closing = false;
  #stderr = '';
  /** Settles when the agent's output ends, which is when the process has gone. */
  readonly exited: Promise<void>;
  onNotification: (method: string, params: Json) => void = () => {};
  /** Answers a request from the agent. Throw an AcpError with code -32601 for a method the client does not offer. */
  onRequest: (method: string, params: Json) => Promise<unknown> = async (method) => { throw new AcpError(`Method not found: ${method}`, -32601); };

  constructor(command: string | string[], cwd: string, env: Record<string, string>) {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const argv = typeof command === 'string' ? ['/bin/sh', '-c', command] : command;
      proc = Bun.spawn(argv, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    } catch {
      throw new AcpError(`Could not start "${command}".`);
    }
    this.#proc = proc;
    this.#stdin = proc.stdin as import('bun').FileSink;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) this.#stderr = (this.#stderr + decoder.decode(chunk, { stream: true })).slice(-4000);
    })().catch(() => {});
    this.exited = this.#read().catch(() => {}).finally(() => {
      this.#closed = true;
      const detail = this.stderrTail() || 'The agent stopped.';
      for (const pending of this.#pending.values()) pending.reject(new AcpError(detail));
      this.#pending.clear();
    });
  }

  /** The last lines the agent wrote to stderr, for error messages. */
  stderrTail(lines = 4): string {
    return this.#stderr.trim().split('\n').slice(-lines).join('\n').slice(-1000);
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of this.#proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) this.#handle(line);
    }
    if (buffer.trim()) this.#handle(buffer);
  }

  #handle(line: string): void {
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { return; } // not protocol output
    const id = message.id as number | string | undefined;
    const method = typeof message.method === 'string' ? message.method : null;
    if (method && id !== undefined && id !== null) {
      // A request from the agent: answer it, even when the handler fails, so the agent never waits forever.
      const { params } = method === 'elicitation/create' ? JSON.parse(line, exactly) as Json : message;
      void this.onRequest(method, (params ?? {}) as Json).then(
        (result) => this.#write({ jsonrpc: '2.0', id, result: result ?? null }),
        (error: unknown) => this.#write({
          jsonrpc: '2.0', id,
          error: { code: error instanceof AcpError && error.code ? error.code : -32603, message: error instanceof Error ? error.message : 'Failed.' },
        }),
      );
      return;
    }
    if (method) { try { this.onNotification(method, (message.params ?? {}) as Json); } catch { /* a broken handler must not stop the stream */ } return; }
    const pending = typeof id === 'number' ? this.#pending.get(id) : undefined;
    if (!pending) return;
    this.#pending.delete(id as number);
    // What goes wrong in it is that request's error, and no reason to stop reading the agent.
    let failed: Error | null = null;
    try { pending.answered?.(!message.error, (message.result ?? {}) as Json); } catch (cause) { failed = cause instanceof Error ? cause : new AcpError(String(cause)); }
    const error = message.error as { message?: string; code?: number; data?: unknown } | undefined;
    if (error) {
      const data = typeof error.data === 'string' ? error.data : error.data && typeof error.data === 'object' ? (error.data as { message?: string; details?: string }).message ?? (error.data as { details?: string }).details : undefined;
      pending.reject(new AcpError([error.message, data].filter(Boolean).join(': ') || 'The agent reported an error.', error.code));
    } else if (failed) {
      pending.reject(failed);
    } else {
      pending.resolve((message.result ?? {}) as Json);
    }
  }

  #write(message: Json): void {
    if (this.#closed) return;
    try { this.#stdin.write(`${JSON.stringify(message)}\n`); void this.#stdin.flush(); } catch { /* the agent has gone */ }
  }

  /**
   * Sends a request. `answered` runs as its answer is read (`ok` unless that is an error), before the agent's next
   * message is: the promise settles only after everything that came in the same read. If it throws, the request fails.
   */
  request<T = Json>(method: string, params: Json, answered?: (ok: boolean, result: Json) => void): Promise<T> {
    if (this.#closed) return Promise.reject(new AcpError(this.stderrTail() || 'The agent stopped.'));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: Json) => void, reject, answered });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  /** Stops the agent and everything it started. */
  close(): void {
    if (this.#closing || this.#proc.exitCode !== null) return;
    this.#closing = true;
    try { this.#stdin.end(); } catch { /* already closed */ }
    void killTree(this.#proc.pid, 'TERM');
    const timer = setTimeout(() => { void killTree(this.#proc.pid, 'KILL'); }, 2000).unref();
    void this.#proc.exited.then(() => clearTimeout(timer));
  }
}

export const ACP_CLIENT_INFO = { name: 'kansei', title: 'Kansei', version: '0.1.0' };

export interface AcpSelectOption { value: string; name: string; description?: string }
/** A setting the agent offers for a session, such as its model or reasoning effort. */
export interface AcpConfigOption { id: string; name?: string; category?: string; type?: string; currentValue?: string; options?: (AcpSelectOption | { group?: string; options?: AcpSelectOption[] })[] }
export interface AcpSession {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: { currentModelId?: string; availableModels?: { modelId: string; name?: string; description?: string }[] };
  modes?: { currentModeId?: string; availableModes?: { id: string; name?: string; description?: string }[] };
}

/** A select option's choices, flattening groups. */
export const choicesOf = (option: AcpConfigOption | undefined): AcpSelectOption[] =>
  (option?.options ?? []).flatMap((entry) => ('value' in entry ? [entry] : (entry.options ?? [])));

/** The session's model setting, and its reasoning-effort setting, by category or by name. */
export function modelOption(session: AcpSession): AcpConfigOption | undefined {
  return session.configOptions?.find((option) => option.category === 'model') ?? session.configOptions?.find((option) => option.id === 'model');
}
export function effortOption(session: AcpSession): AcpConfigOption | undefined {
  return session.configOptions?.find((option) => option.category === 'thought_level')
    ?? session.configOptions?.find((option) => /reason|effort|thought|thinking/i.test(option.id));
}
