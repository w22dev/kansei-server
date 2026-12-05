import { existsSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import type { Bus } from './events.ts';
import type { Workspace } from './workspace.ts';

const ENTRIES = ['server.ts', 'server.js', 'server.mjs'];
const MAX_LOG_LINES = 300;

export type BackendState = 'none' | 'starting' | 'running' | 'down';
export interface BackendStatus { state: BackendState; entry: string | null }

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? resolvePort(address.port) : reject(new Error('no port'))));
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (open: boolean) => { socket.destroy(); done(open); };
    socket.setTimeout(400, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Runs the workspace's optional backend (`server.ts`) as a child process and proxies `/api/*` to it.
 * Bun's own watch mode restarts it when its source changes.
 */
export class Backend {
  readonly logs: string[] = [];
  #proc: ReturnType<typeof Bun.spawn> | null = null;
  #port = 0;
  #entry: string | null = null;
  #lastState: BackendState = 'none';
  /**
   * The most backend requests open at once. Bun's fetch allows 256 for the whole process (BUN_CONFIG_MAX_HTTP_REQUESTS)
   * and queues the rest without a time limit; the rest are left for Kansei's own fetches, such as agents' API calls.
   */
  maxConnections = 192;
  /**
   * How long a request waits for a free connection before it is answered 503: 5 s. The 503's `Retry-After: 2` only
   * suggests when to try again; it is not the wait.
   */
  maxWaitMs = 5000;
  #active = 0;
  #waiting: ((granted: boolean) => void)[] = [];
  #busyLoggedAt = 0;

  /** `secrets` gives the backend its environment variables and hides their values in its logs. */
  constructor(readonly workspace: Workspace, readonly bus: Bus, private readonly secrets?: { env(): Record<string, string>; redact(text: string): string }) {}

  entry(): string | null {
    return ENTRIES.find((name) => existsSync(join(this.workspace.root, name))) ?? null;
  }

  #log(line: string): void {
    this.logs.push(this.secrets ? this.secrets.redact(line) : line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
  }

  async #pipe(stream: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
    if (!stream) return;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) this.#log(line);
    }
    if (buffer.trim()) this.#log(buffer);
  }

  /** Starts, restarts or stops the backend so it matches the files in the workspace. */
  async sync(): Promise<void> {
    const entry = this.entry();
    if (entry && this.#proc && this.#entry === entry) { void this.#announce(); return; }
    this.stop();
    if (!entry) { void this.#announce(); return; }
    this.#entry = entry;
    this.#port = await freePort();
    this.#log(`[kansei] starting ${entry}`);
    const proc = Bun.spawn([process.execPath, '--watch', '--no-clear-screen', entry], {
      cwd: this.workspace.root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      // A small, explicit environment: the backend never inherits Kansei's own variables.
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', LANG: process.env.LANG ?? 'C.UTF-8',
        // The owner's saved secrets, such as API keys a widget needs. The page itself never sees them.
        ...this.secrets?.env(),
        PORT: String(this.#port), HOST: '127.0.0.1', KANSEI_DATA_DIR: join(this.workspace.root, 'data'),
        // Packed into the Mac app, Kansei is one program with Bun inside it. This makes that program run the backend
        // as Bun would, and not start a second Kansei.
        BUN_BE_BUN: '1',
      },
    });
    this.#proc = proc;
    void this.#pipe(proc.stdout as ReadableStream<Uint8Array>);
    void this.#pipe(proc.stderr as ReadableStream<Uint8Array>);
    void proc.exited.then((code) => {
      if (this.#proc !== proc) return;
      this.#proc = null;
      this.#log(`[kansei] backend exited with code ${code}`);
      void this.#announce();
    });
    void this.#announce(true);
  }

  async status(): Promise<BackendStatus> {
    const entry = this.entry();
    if (!entry) return { state: 'none', entry: null };
    if (!this.#proc) return { state: 'down', entry };
    return { state: (await portOpen(this.#port)) ? 'running' : 'starting', entry };
  }

  /** Tells the UI when the state changes. After a start, waits briefly for the port to open. */
  async #announce(waitForStart = false): Promise<void> {
    let status = await this.status();
    for (let attempt = 0; waitForStart && status.state === 'starting' && attempt < 20; attempt += 1) {
      await Bun.sleep(250);
      status = await this.status();
    }
    if (status.state === 'starting') status = { ...status, state: 'down' };
    if (status.state !== this.#lastState) {
      this.#lastState = status.state;
      this.bus.emit('backend.status', status);
    }
  }

  /** Requests to the backend under way: each holds one of Bun's fetch connections until its body ends. */
  get connections(): number { return this.#active; }

  /** Waits for a free connection, up to `maxWaitMs`. False when none came free or the client left first. */
  #acquire(signal: AbortSignal): Promise<boolean> {
    if (this.#active < this.maxConnections) { this.#active += 1; return Promise.resolve(true); }
    return new Promise((resolveSlot) => {
      const waiter = (granted: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', leave);
        const index = this.#waiting.indexOf(waiter);
        if (index !== -1) this.#waiting.splice(index, 1);
        resolveSlot(granted);
      };
      const leave = () => waiter(false);
      const timer = setTimeout(leave, this.maxWaitMs);
      signal.addEventListener('abort', leave, { once: true });
      this.#waiting.push(waiter);
    });
  }

  /** Hands a finished request's connection to the next one waiting, or frees it. */
  #release(): void {
    const next = this.#waiting.shift();
    if (next) next(true);
    else this.#active -= 1;
  }

  /**
   * Passes one `/api` request to the backend. The upstream request is tied to the client's: when the tab or frame
   * goes away, it is aborted and its connection freed, whether the response is a short reply or an endless event
   * stream. Bun's fetch has 256 connections for all of Kansei, and a request over that waits without end; so the
   * proxy uses at most `maxConnections` of them, and one that cannot get a connection within `maxWaitMs` (5 s) is answered 503.
   */
  async proxy(request: Request): Promise<Response> {
    const json = (status: number, error: string) => Response.json({ error, logs: this.logs.slice(-20) }, { status });
    if (!this.entry()) return json(404, 'This workspace has no backend. Add server.ts to create one.');
    if (!this.#proc) await this.sync();
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (!(await this.#acquire(request.signal))) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
      const now = Date.now();
      if (now - this.#busyLoggedAt > 5000) {
        this.#busyLoggedAt = now;
        const line = `[kansei] backend busy: all ${this.#active} of ${this.maxConnections} connections in use, ${this.#waiting.length} waiting; answered 503 to ${request.method} ${new URL(request.url).pathname}`;
        this.#log(line);
        console.warn(line);
      }
      return Response.json(
        { error: `The workspace backend has all ${this.maxConnections} of its connections in use. Try again shortly.`, logs: this.logs.slice(-20) },
        { status: 503, headers: { 'retry-after': '2' } },
      );
    }
    // Given a connection just as the client left: its abort has already fired, so nothing below would hear it.
    if (request.signal.aborted) { this.#release(); return new Response(null, { status: 499 }); }
    let released = false;
    const upstreamAbort = new AbortController();
    const finish = () => {
      if (released) return;
      released = true;
      request.signal.removeEventListener('abort', cancel);
      this.#release();
    };
    // The client left: stop the backend request, which closes its connection.
    const cancel = () => { upstreamAbort.abort(); finish(); };
    request.signal.addEventListener('abort', cancel, { once: true });

    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete('host');
    let upstream: Response;
    try {
      upstream = await fetch(`http://127.0.0.1:${this.#port}${url.pathname}${url.search}`, {
        method: request.method, headers, redirect: 'manual', signal: upstreamAbort.signal,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      });
    } catch {
      finish();
      if (request.signal.aborted) return new Response(null, { status: 499 });
      return json(502, 'The workspace backend is not responding. Check its logs.');
    }
    const responseHeaders = new Headers(upstream.headers);
    // fetch already decoded the body, so these no longer describe it.
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
    const source = upstream.body;
    if (!source || request.signal.aborted) {
      if (source) cancel();
      else finish();
      return new Response(null, { status: upstream.status, headers: responseHeaders });
    }
    // The connection is freed when the body ends, fails, or the client stops reading it.
    const reader = source.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { finish(); controller.close(); } else controller.enqueue(value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      cancel() { cancel(); void reader.cancel().catch(() => {}); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: upstream.status, headers: responseHeaders });
  }

  /** Starts the backend again, so it picks up changed secrets. */
  async restart(): Promise<void> {
    if (!this.#proc) return;
    this.stop();
    await this.sync();
  }

  stop(): void {
    const proc = this.#proc;
    this.#proc = null;
    this.#entry = null;
    if (proc) { try { proc.kill(); } catch { /* already gone */ } }
  }
}
