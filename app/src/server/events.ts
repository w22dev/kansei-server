/** `id` numbers every event in the order it was sent, from 1 when the server starts. */
export interface BusEvent { type: string; data: unknown; id: number }
type Listener = (event: BusEvent) => void;

/** In-process pub/sub. The browser subscribes to it over server-sent events. */
export class Bus {
  #listeners = new Set<Listener>();
  #last = 0;

  /**
   * The number of the newest event sent. Anything read from the server's state now already shows every event up to
   * it, so a client holding events that came while it waited for such a read keeps only the ones numbered after it.
   */
  get last(): number { return this.#last; }

  emit(type: string, data: unknown): void {
    const event = { type, data, id: ++this.#last };
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* a broken subscriber must not stop the others */ }
    }
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /**
   * A server-sent-events response that forwards every event, optionally filtered. `numbered` sends each event's
   * number as its `id:`, for Kansei's own clients (see `last`); the Workspace page's stream has no use for it.
   * `ended` is called once, when the stream closes. `told` is what this stream is told of an event.
   */
  sse(signal: AbortSignal, filter: (event: BusEvent) => boolean = () => true, numbered = false, ended?: () => void, told: (event: BusEvent) => unknown = (event) => event.data): Response {
    const encoder = new TextEncoder();
    let unsubscribe = () => {};
    let ping: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const close = () => {
      unsubscribe();
      if (ping) clearInterval(ping);
      if (!closed) { closed = true; ended?.(); }
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (chunk: string) => { try { controller.enqueue(encoder.encode(chunk)); } catch { close(); } };
        send(': connected\n\n');
        unsubscribe = this.subscribe((event) => {
          if (filter(event)) send(`${numbered ? `id: ${event.id}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(told(event))}\n\n`);
        });
        ping = setInterval(() => send(': ping\n\n'), 20_000);
        if (signal.aborted) close();
        signal.addEventListener('abort', () => { close(); try { controller.close(); } catch { /* already closed */ } });
      },
      cancel: close,
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' },
    });
  }
}
