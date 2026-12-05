import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Json = Record<string, any>;
const RELAY = join(import.meta.dir, 'fixtures', 'relay-acp.ts');

/** The agent's end of an ACP connection, for a test to play: it writes exactly the bytes it wants, when it wants. */
export class ScriptedAgent {
  readonly path = join(mkdtempSync(join(tmpdir(), 'kansei-test-')), 'agent.sock');
  readonly command = `RELAY_SOCKET=${this.path} bun ${RELAY}`;
  #server: Server;
  #socket: Socket | null = null;
  #nextId = 1;
  #writing: Promise<void> = Promise.resolve();
  /** The prompt of Kansei's that is not answered yet. */
  prompt: { id: number; text: string } | null = null;
  /** Every prompt it was sent, in order. */
  readonly prompts: string[] = [];
  cancels = 0;
  /** Its session is open on this connection: until then it has nothing to say. */
  open = false;
  /** The requests it made, by id, with the answers they got. */
  readonly requests = new Map<number, { connection: number; answers: Json[] }>();
  connection = 0;
  onCancel: () => void = () => {};
  /** Called as a request of its own is answered. */
  onAnswer: (id: number) => void = () => {};
  /** Called with each request of Kansei's, before it is answered. */
  onRequest: (method: string, id: number) => void = () => {};
  /** Every id its sessions have had. A new session gets a new one. */
  readonly sessions: string[] = [];
  /** What it writes when its saved session is loaded, given the answer that it is. */
  load: (answer: Json) => Json[] = (answer) => [answer];

  /** The same, as a new session is opened. */
  create: (answer: Json) => Json[] = (answer) => [answer];

  sessionId: string;

  constructor(readonly name: string) {
    this.sessionId = `${name}/0`;
    this.#server = createServer((socket) => {
      this.#socket = socket;
      this.connection += 1;
      this.prompt = null;
      this.open = false;
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) this.#read(JSON.parse(line));
      });
      const gone = () => { if (this.#socket === socket) { this.#socket = null; this.prompt = null; this.open = false; } };
      for (const event of ['end', 'error', 'close']) socket.on(event, gone);
    }).listen(this.path);
  }

  get connected(): boolean { return this.#socket !== null; }

  #read(message: Json): void {
    if (message.method === undefined) { this.requests.get(message.id)?.answers.push(message.result ?? { error: message.error }); this.onAnswer(message.id); return; }
    this.onRequest(message.method, message.id);
    const answer = (result: Json) => ({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') void this.write([answer({ protocolVersion: 1, agentInfo: { name: 'scripted' }, agentCapabilities: { loadSession: true } })]);
    else if (message.method === 'session/new') {
      this.sessionId = `${this.name}/${this.sessions.length + 1}`;
      this.sessions.push(this.sessionId);
      this.open = true;
      void this.write(this.create(answer({ sessionId: this.sessionId })));
    }
    else if (message.method === 'session/load') { this.open = true; this.sessionId = message.params.sessionId; void this.write(this.load(answer({}))); }
    else if (message.method === 'session/prompt') {
      this.prompt = { id: message.id, text: message.params.prompt[0].text };
      this.prompts.push(this.prompt.text);
    } else if (message.method === 'session/cancel') { this.cancels += 1; this.onCancel(); }
  }

  /** Writes messages in one piece, or with `cuts` (each from 0 to 1) in pieces cut there, anywhere in a message. */
  write(messages: Json[], cuts: number[] = []): Promise<void> {
    const bytes = messages.map((message) => `${JSON.stringify(message)}\n`).join('');
    const at = [0, ...cuts.map((cut) => Math.floor(cut * bytes.length)).sort((a, b) => a - b), bytes.length];
    const socket = this.#socket;
    this.#writing = this.#writing.then(async () => {
      for (let i = 1; i < at.length; i += 1) {
        if (socket?.writable) socket.write(bytes.slice(at[i - 1], at[i]));
        if (i < at.length - 1) await Bun.sleep(2);
      }
    });
    return this.#writing;
  }

  update(update: Json): Json { return { jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.sessionId, update } }; }

  say(text: string, messageId?: string): Json {
    return this.update({ sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } });
  }

  /** A permission request, with its id, from session `sessionId` (null: it names none). */
  ask(title: string, toolCallId: string, sessionId: string | null = this.sessionId): Json & { id: number } {
    const id = this.#nextId++;
    this.requests.set(id, { connection: this.connection, answers: [] });
    return {
      jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        ...(sessionId === null ? {} : { sessionId }), toolCall: { toolCallId, title, kind: 'execute', status: 'pending' },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      },
    };
  }

  /** A form. It names only what `scope` names: with `{}`, no session at all. */
  form(title: string, scope: Json): Json & { id: number } {
    const id = this.#nextId++;
    this.requests.set(id, { connection: this.connection, answers: [] });
    return {
      jsonrpc: '2.0', id, method: 'elicitation/create', params: {
        ...scope, mode: 'form', message: title,
        requestedSchema: { type: 'object', properties: { answer: { type: 'string', enum: ['red', 'blue'] } }, required: ['answer'] },
      },
    };
  }

  /** A question of Cursor's own, which names no session. */
  cursor(title: string, toolCallId: string): Json & { id: number } {
    const id = this.#nextId++;
    this.requests.set(id, { connection: this.connection, answers: [] });
    return { jsonrpc: '2.0', id, method: 'cursor/ask_question', params: { toolCallId, title, questions: [{ id: 'q', prompt: title, options: [{ id: 'a', label: 'A' }] }] } };
  }

  /** The answer to Kansei's prompt, which ends its turn. */
  end(stopReason = 'end_turn'): Json {
    const { id } = this.prompt!;
    this.prompt = null;
    return { jsonrpc: '2.0', id, result: { stopReason } };
  }

  /** The agent's program exits. */
  exit(): void { this.#socket?.destroy(); }

  close(): void {
    this.exit();
    this.#server.close();
  }
}
