import type { PromptOutcome, PromptRequest } from '../runs.ts';
import type { PromptOption, PromptQuestion } from '../types.ts';
import { ACP_CLIENT_INFO, AcpConnection, AcpError, effortOption, modelOption, type AcpSession } from './acp-client.ts';
import { leavesRunning, type ToolWrites } from '../writers.ts';
import type { Adapter, AttachInput, RunInput, StartedTurn, Steer } from './types.ts';
import { agentEnv, soleProgram } from './env.ts';
import { describeTool, resumedPrompt, transcript } from './util.ts';
import { formRequest, type FieldSchema } from './acp-form.ts';
import { numberFrom } from '../prompt-rules.ts';

type Json = Record<string, unknown>;

interface PermissionOption { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string }
export interface ToolCall { toolCallId?: string; title?: string; kind?: string; status?: string; rawInput?: unknown; locations?: { path?: string }[]; content?: { type?: string; content?: { type?: string; text?: string }; path?: string; oldText?: string | null; newText?: string }[] }
interface Update { sessionUpdate?: string; messageId?: string; content?: { type?: string; text?: string } | ToolCall['content']; toolCallId?: string; title?: string; kind?: string; status?: string; rawInput?: unknown; locations?: { path?: string }[]; used?: number; size?: number }

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The text an ACP tool call carries: its text blocks, and the paths its diffs change. */
function toolCallText(call: ToolCall): string {
  return (call.content ?? []).map((block) => {
    if (block.type === 'content' && block.content?.type === 'text') return block.content.text ?? '';
    if (block.type === 'diff') return block.path ?? '';
    return '';
  }).filter(Boolean).join('\n\n');
}

/** The new content of the files an ACP tool call edits, to show as code rather than as part of the message. */
function toolCallEdit(call: ToolCall): string {
  return (call.content ?? []).filter((block) => block.type === 'diff' && block.newText).map((block) => block.newText!).join('\n\n');
}

/**
 * `shown` (a line under the reply, or a permission prompt) without the value of a share_secret call. The agent makes
 * that call to keep the value out of the chat, and nothing is saved yet that Kansei could recognise and hide.
 */
export function withoutSharedValue<T>(call: ToolCall, shown: T): T {
  const value = (call.rawInput as { value?: unknown } | null | undefined)?.value;
  if (!/share_secret/.test(call.title ?? '') || typeof value !== 'string' || !value.trim()) return shown;
  const hide = (item: unknown): unknown => {
    if (typeof item === 'string') return item.split(value).join('[value hidden]').split(value.trim()).join('[value hidden]');
    if (Array.isArray(item)) return item.map(hide);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, hide(entry)]));
    return item;
  };
  return hide(shown) as T;
}

/** What an ACP tool call is doing, as a line under the reply. */
function activityOf(call: ToolCall, cwd: string) {
  const title = call.title ?? '';
  // Kansei's own tools, reached through the MCP server it gave the session.
  const kansei = title.match(/^mcp__\w*?kansei\w*?__(\w+)/);
  if (kansei) return describeTool(kansei[1]!, (call.rawInput ?? {}) as Json, cwd);
  const detail = clip(title.replace(/^\w+:\s*/, ''), 80);
  switch (call.kind) {
    case 'execute': return { label: 'Ran', detail };
    case 'edit': return { label: 'Edited', detail };
    case 'delete': return { label: 'Deleted', detail };
    case 'move': return { label: 'Moved', detail };
    case 'read': return { label: 'Read', detail };
    case 'search': return { label: 'Searched', detail };
    case 'fetch': return { label: 'Fetched', detail };
    case 'think': return { label: 'Thought', detail };
    default: return { label: 'Used', detail: clip(title, 80) };
  }
}

/** What an ACP tool call may write in the Workspace. Null for one that only reads, and for Kansei's own tools. */
export function acpWrites(call: ToolCall): ToolWrites | null {
  if (/^(read|search|fetch|think)$/.test(call.kind ?? '') || /^mcp__\w*?kansei\w*?__/.test(call.title ?? '')) return null;
  const raw = (call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}) as Json;
  const paths = /^(edit|delete|move)$/.test(call.kind ?? '')
    ? [...(call.locations ?? []), ...(call.content ?? []).filter((block) => block.type === 'diff'), raw as { path?: unknown }]
      .map((place) => place.path).filter((path): path is string => typeof path === 'string' && path !== '')
    : [];
  // An edit may name only some of its files (a patch over several).
  return { paths, any: true, background: leavesRunning(raw) };
}

/** An ACP permission request as a prompt in the chat: the agent's own options become the buttons. */
export function permissionRequest(agentName: string, call: ToolCall, options: PermissionOption[]): PromptRequest {
  const raw = (call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}) as { command?: unknown; description?: unknown };
  const placeholder = (text: string) => /^<[^>]*>$/.test(text.trim());
  const command = typeof raw.command === 'string' && !placeholder(raw.command) ? raw.command : undefined;
  // Agents tend to repeat one explanation in the title, the description and the content, often ending in a
  // placeholder such as ": <write to AGENTS.md>" or a "$ command" line. Keep each distinct text once.
  const clean = (text: unknown) => (typeof text === 'string' ? text : '')
    .split('\n').filter((line) => { const shell = line.trim().match(/^\$\s+(.*)$/)?.[1]; return !shell || !(placeholder(shell) || shell === command?.trim()); }).join('\n')
    .replace(/:?\s*<[^>\n]*>\s*$/, '').trim();
  const texts = [clean(call.title), clean(raw.description), clean(toolCallText(call))].filter(Boolean);
  const unique = texts.filter((text, index) => !texts.some((other, at) => at !== index && other.includes(text) && (other.length > text.length || at < index)));
  const full = unique.join('\n\n');
  // The first sentence is the heading; the rest is the detail.
  const heading = full.match(/^(.{8,160}?[.!?])(\s|$)/)?.[1] ?? clip(full.split('\n')[0] ?? '', 160);
  const detail = full.slice(heading.length).trim();
  // A command, or else the new content of an edit: as code, so an SVG or HTML file reads as its source.
  const code = command ?? (toolCallEdit(call) || undefined);
  const choices: PromptOption[] = options.map((option) => ({
    id: option.optionId, label: option.name,
    ...(option.kind === 'allow_once' ? { tone: 'primary' as const } : option.kind.startsWith('reject') ? { tone: 'danger' as const } : {}),
  }));
  return {
    kind: 'approval', source: 'runtime', title: heading ? `${agentName}: ${heading}` : `${agentName} asks for permission`,
    ...(detail ? { detail: clip(detail, 4000) } : {}),
    ...(code && code !== detail ? { code: clip(code, 4000) } : {}),
    questions: [{ id: 'decision', question: 'Allow this?', options: choices }],
  };
}

interface CursorQuestion { id: string; prompt?: string; options?: { id: string; label?: string }[]; allowMultiple?: boolean }
interface CursorTodo { id?: string; content?: string; status?: string }

/** Cursor's `cursor/ask_question` (multiple-choice questions) as questions in the chat. Null when there is nothing to ask. */
export function cursorQuestionRequest(agentName: string, params: Json): PromptRequest | null {
  const asked = (Array.isArray(params.questions) ? params.questions : []) as CursorQuestion[];
  const questions: PromptQuestion[] = asked.filter((entry) => entry.id && entry.options?.length).map((entry) => ({
    // Its answers hold option ids and nothing else.
    id: entry.id, question: entry.prompt?.trim() || 'Pick one', text: false,
    options: entry.options!.map((option) => ({ id: option.id, label: option.label ?? option.id })),
    ...(entry.allowMultiple ? { multiple: true } : {}),
  }));
  if (!questions.length) return null;
  // Two of one id could not be told apart in the answers.
  const unique = (list: { id: string }[]) => new Set(list.map((entry) => entry.id)).size === list.length;
  if (!unique(questions) || !questions.every((question) => unique(question.options))) return null;
  const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : questions.length === 1 ? questions[0]!.question : `${agentName} has some questions`;
  return { kind: 'question', source: 'runtime', title, questions };
}

/** The owner's answers to a `cursor/ask_question`, in Cursor's shape. Dismissed or unanswered: skipped. */
export function cursorAnswers(outcome: PromptOutcome, request: PromptRequest): Json {
  const answers = request.questions
    .map((question) => ({ questionId: question.id, selectedOptionIds: outcome?.[question.id]?.options ?? [] }))
    .filter((answer) => answer.selectedOptionIds.length);
  return answers.length
    ? { outcome: { outcome: 'answered', answers } }
    : { outcome: { outcome: 'skipped', reason: 'The owner did not answer.' } };
}

/** Cursor's `cursor/create_plan` as an approval in the chat: the plan to read, and approve or reject (with a reason). */
export function cursorPlanRequest(agentName: string, params: Json): PromptRequest {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const todos = ((Array.isArray(params.todos) ? params.todos : []) as CursorTodo[]).map((todo) => text(todo.content)).filter(Boolean);
  const detail = [text(params.overview), text(params.plan), todos.length ? todos.map((todo) => `- ${todo}`).join('\n') : ''].filter(Boolean).join('\n\n');
  const name = text(params.name);
  return {
    kind: 'approval', source: 'runtime', title: name ? `${agentName}: ${name}` : `${agentName} has a plan`,
    ...(detail ? { detail: clip(detail, 8000) } : {}),
    questions: [{
      id: 'decision', question: 'Go ahead with this plan?', text: true, placeholder: 'Or say what to change',
      options: [{ id: 'accept', label: 'Go ahead', tone: 'primary' }, { id: 'reject', label: 'Reject', tone: 'danger' }],
    }],
  };
}

/** The owner's decision on a `cursor/create_plan`, in Cursor's shape. Typed feedback without "Go ahead" rejects with it as the reason. */
export function cursorPlanDecision(outcome: PromptOutcome): Json {
  const answer = outcome?.decision;
  if (answer?.options[0] === 'accept') return { outcome: { outcome: 'accepted' } };
  const reason = answer?.text?.trim() || (answer ? 'The owner rejected the plan.' : 'The owner dismissed the plan.');
  return { outcome: { outcome: 'rejected', reason } };
}

/** The owner's answers in the shape the form asked for. */
function formContent(outcome: NonNullable<PromptOutcome>, keys: NonNullable<ReturnType<typeof formRequest>>['keys']): Json {
  const content: Json = {};
  for (const [id, { key, type, values }] of keys) {
    const answer = outcome[id];
    const picked = (answer?.options ?? []).filter((optionId) => values.has(optionId)).map((optionId) => values.get(optionId));
    const text = values.size ? '' : answer?.text ?? '';
    // Checked by `answersProblem`. A field left empty is left out.
    if (picked.length) content[key] = type === 'array' ? picked : picked[0];
    else if (text.trim()) content[key] = type === 'number' || type === 'integer' ? numberFrom(text, type) : text;
  }
  return content;
}

/** What is known of the session being opened, as it happens: told as each answer is read. */
interface SessionPhases {
  /** A saved session was asked for: it is this one, if the agent still has it. */
  loading(sessionId: string): void;
  loaded(sessionId: string): void;
  /** The agent does not have it. */
  refused(): void;
  /** A new session was asked for, so nothing the agent says until it answers can name it. */
  creating(): void;
}

/**
 * Starts or resumes this chat's session, with Kansei's MCP server and the agent's model, effort and approval mode.
 * With `resumeOnly` (connecting at start, with no turn to run) it only resumes the saved session: null if it cannot.
 */
async function openSession(connection: AcpConnection, input: AttachInput, init: Json, resumeOnly: boolean, phase: SessionPhases): Promise<{ session: AcpSession; resumed: boolean } | null> {
  const capabilities = (init.agentCapabilities ?? {}) as { loadSession?: boolean; sessionCapabilities?: { resume?: unknown } };
  const mcpServers = [{ type: 'http', name: 'kansei', url: input.mcpUrl, headers: [] }];
  const saved = input.agent.sessionId;
  let session: AcpSession | null = null;
  let resumed = false;
  const answered = (ok: boolean) => { if (ok) phase.loaded(saved!); else phase.refused(); };
  if (saved) {
    try {
      if (capabilities.sessionCapabilities?.resume) {
        phase.loading(saved);
        session = { ...await connection.request<AcpSession>('session/resume', { sessionId: saved, cwd: input.cwd, mcpServers }, answered), sessionId: saved };
      } else if (capabilities.loadSession) {
        phase.loading(saved);
        session = { ...await connection.request<AcpSession>('session/load', { sessionId: saved, cwd: input.cwd, mcpServers }, answered), sessionId: saved };
      }
      resumed = Boolean(session);
    } catch {
      session = null; // the session is gone: start a new one
    }
  }
  if (!session && resumeOnly) return null;
  if (!session) {
    phase.creating();
    // It is open from its answer on, as a loaded one is: what the agent says next may come in the same read. One whose
    // id cannot be saved never opens, and what it says is let go: Kansei could not come back to it.
    session = await connection.request<AcpSession>('session/new', { cwd: input.cwd, mcpServers }, (ok, result) => {
      if (!ok || !result.sessionId) return;
      input.onSession(String(result.sessionId));
      phase.loaded(String(result.sessionId));
    });
  }

  const { config } = input.agent;
  const set = async (configId: string, value: string) => {
    await connection.request('session/set_config_option', { sessionId: session.sessionId, configId, value }).catch(() => {});
  };
  const model = modelOption(session);
  if (config.model && model) await set(model.id, config.model);
  else if (config.model && session.models?.availableModels?.some((entry) => entry.modelId === config.model)) {
    await connection.request('session/set_model', { sessionId: session.sessionId, modelId: config.model }).catch(() => {});
  }
  const effort = effortOption(session);
  if (config.effort && effort) await set(effort.id, config.effort);
  // Like Claude Code in Kansei: edits inside the workspace go ahead, anything riskier is asked in the chat.
  // Full access picks the agent's least-asking mode instead.
  const modes = session.modes?.availableModes ?? [];
  const wanted = config.shell
    ? modes.find((mode) => /dont.?ask|bypass|yolo|full|auto/i.test(mode.id))
    : modes.find((mode) => /accept.?edits/i.test(mode.id));
  if (wanted && wanted.id !== session.modes?.currentModeId) {
    await connection.request('session/set_mode', { sessionId: session.sessionId, modeId: wanted.id }).catch(() => {});
  }
  return { session, resumed };
}

/**
 * How long a turn the agent started itself is given to go on. ACP says when a turn Kansei started ends (the prompt's
 * answer), but nothing marks the end of one the agent started, so it ends once the agent goes quiet: soon after a step
 * that ended in words (the agent reports its usage after each step, and a step without a tool call is its last),
 * later otherwise (`quietMs`), and only after a long silence while a tool call is still running (`toolMs`).
 * Tests shorten these.
 */
export const startedTurnTiming = { settleMs: 3000, quietMs: 20_000, toolMs: 10 * 60_000 };

/**
 * For tests: `beforePrompt` runs just before Kansei's prompt goes to the agent, to let updates arrive in that gap;
 * `read` and `cancelled` say, as it happens, what Kansei reads of a session and that it cancels a turn of the agent's own.
 */
export const acpTestHooks: {
  beforePrompt?: () => Promise<void>;
  read?: (sessionId: string, method: string, params: Json, from: { agentId: string; connection: AcpConnection }) => void;
  cancelled?: (sessionId: string) => void;
} = {};

/** Updates that mean the agent is working: between Kansei's turns, these open a reply of the agent's own. */
const STARTS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call']);
/** Updates that belong to such a reply once it is open. */
const FOLLOWS = new Set([...STARTS, 'tool_call_update', 'usage_update']);

/**
 * One turn's reading of the agent's updates: a turn Kansei started with a prompt (`own` false), or one the agent
 * started itself between Kansei's turns (`own` true). It writes the reply, the steps under it and, for Hermes, takes
 * steering while Kansei's turn runs.
 */
class Turn {
  produced = false;
  needsBreak = false;
  /** The reply streamed since the last tool call. */
  segment = '';
  /** Tool calls the agent has started and not yet finished. */
  readonly running = new Set<string>();
  /** Tool calls that may write files. */
  readonly writing = new Set<string>();
  readonly steering = new Set<Promise<boolean>>();
  /**
   * Steering Hermes took, waiting for its model to read it. Hermes adds the input to the result of the next tool call
   * that ends, so the input counts as read at the model's next step after that (`due`).
   */
  readonly unread: (() => void)[] = [];
  readonly due: (() => void)[] = [];
  /**
   * Hermes takes input mid-turn through its `/steer` command (text only), sent as a prompt of its own. It can do so
   * once it has advertised the command for this session and its turn has started (Hermes reports something of it):
   * before that, the gateway refuses the steer or runs it as a prompt after the turn. Kansei is offered the way in
   * (`setSteer`) only while both hold, and it is withdrawn for the rest of the turn once Hermes refuses one.
   */
  turnOpen = false;
  turnStarted = false;
  steerRefused = false;
  offered = false;
  /**
   * Whether the agent's updates are this turn's of Kansei's: only from when its prompt goes to the agent until that is
   * answered (see `prompt`). Anything before or after is a turn the agent started itself (`OwnReply`).
   */
  accepting: boolean;
  /** The agent's own turn: it was cancelled (see `OwnReply`). */
  cancelled = false;
  /** Its session turned out not to be the agent's: nothing of it counts. */
  retired = false;
  /** Prompts of Kansei's turn the agent has yet to answer: the turn's own, and any steering. */
  #prompts = 0;
  /** Questions of the agent's own turn the owner has yet to answer: the turn goes on while one is open. */
  asking = 0;
  /** The agent's own turn: what it did last, and whether its usage came after a step that ended in words. */
  last: 'text' | 'tool' | 'thought' | null = null;
  settling = false;
  ended = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #end: () => void = () => {};
  /** Settles when the agent's own turn is over. */
  readonly over: Promise<void>;

  constructor(readonly link: Link, readonly hooks: StartedTurn & Partial<Pick<RunInput, 'setSteer'>>, readonly own: boolean) {
    this.accepting = false;
    this.over = new Promise((resolve) => { this.#end = resolve; });
  }

  /** Starts the wait for the end of the agent's own turn, which may have nothing to say at all. */
  start(): void { this.#rest(); }

  /** Asks the owner something for this turn. The agent's own turn does not end while the question is open. */
  async ask(request: Parameters<StartedTurn['ask']>[0]): ReturnType<StartedTurn['ask']> {
    this.asking += 1;
    this.#rest();
    try {
      return await this.hooks.ask(request);
    } finally {
      this.asking -= 1;
      this.#rest();
    }
  }

  /**
   * Sends a prompt of Kansei's turn. The turn ends with the message that answers the last one open, whatever else the
   * agent wrote with it: steering that came too late to join the turn runs on as part of it (Hermes starts it as the
   * next turn), so it counts too.
   */
  prompt(prompt: Json[]): Promise<{ stopReason?: string }> {
    const { link } = this;
    this.#prompts += 1;
    this.accepting = true;
    return link.connection.request<{ stopReason?: string }>('session/prompt', { sessionId: link.sessionId, prompt }, () => {
      this.#prompts -= 1;
      if (!this.#prompts) this.accepting = false;
    });
  }

  stepped(): void { for (const read of this.due.splice(0)) read(); }

  readonly steer: Steer = (text, attachments, read) => {
    const { link } = this;
    // Nothing to join once the turn is answered, even if what came with the answer is still being read.
    if (!this.#prompts || !link.steerable.has(link.sessionId) || attachments.length) return false;
    this.unread.push(read);
    const sent = this.prompt([{ type: 'text', text: `/steer ${text}` }]).then((result) => result.stopReason === 'end_turn', () => false).then((taken) => {
      if (!taken) {
        this.steerRefused = true;
        this.offerSteer();
      }
      return taken;
    });
    this.steering.add(sent);
    void sent.then(() => this.steering.delete(sent));
    return sent;
  };

  offerSteer(): void {
    if (this.own) return;
    const open = this.link.hermes && this.turnOpen && this.turnStarted && !this.steerRefused && this.link.steerable.has(this.link.sessionId);
    if (open === this.offered) return;
    this.offered = open;
    this.hooks.setSteer?.(open ? this.steer : null, { files: false });
  }

  usage(update: Update): void {
    this.hooks.onUsage({ used: update.used!, window: typeof update.size === 'number' && update.size > 0 ? update.size : null });
    // After a step that ended in words and started no tool, the agent's own turn is over.
    if (this.own && this.last === 'text' && !this.running.size) this.settling = true;
    this.#rest();
  }

  handle(update: Update): void {
    // Hermes reporting on the prompt sent means its turn is under way, and can be steered.
    if (this.turnOpen && !this.turnStarted && update.sessionUpdate !== 'available_commands_update') {
      this.turnStarted = true;
      this.offerSteer();
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type !== 'text' || !content.text) break;
        // Hermes reports its slash command acknowledgments on the same stream as model text.
        if (this.steering.size && /^(⏩ Steer queued for the active turn:|No active turn — queued for the next turn\.)/.test(content.text)) {
          // Without a turn to join, the input starts the next one, so whatever the model does next follows it.
          if (content.text.startsWith('No active turn')) this.due.push(...this.unread.splice(0));
          break;
        }
        this.stepped();
        this.#did('text');
        let text = content.text;
        // When a hook changes a reply after it streamed (Hermes adds a footer when an edit failed), Hermes sends
        // the whole reply again to replace the streamed one. Keep only what is new, or the reply shows twice.
        const streamed = this.segment.trim();
        if (streamed.length >= 40 && text.trimStart().startsWith(streamed)) {
          text = text.trimStart().slice(streamed.length);
          if (!text.trim()) break;
        }
        text = (this.needsBreak && this.produced ? '\n\n' : '') + text;
        this.hooks.onText(text);
        this.segment += text;
        this.needsBreak = false;
        this.produced = true;
        break;
      }
      case 'agent_thought_chunk': this.stepped(); this.#did('thought'); break;
      case 'tool_call_update': {
        const ended = update.status === 'completed' || update.status === 'failed';
        if (ended) this.due.push(...this.unread.splice(0));
        if (update.toolCallId) {
          // An update may name the files. It carries only what is new, so it says nothing of what else the call writes.
          const paths = acpWrites({ ...update, kind: update.kind ?? 'edit' } as ToolCall)?.paths ?? [];
          if (paths.length && this.writing.has(update.toolCallId)) this.hooks.onTool?.(update.toolCallId, { paths });
          if (ended) {
            this.running.delete(update.toolCallId);
            this.hooks.onTool?.(update.toolCallId, null);
          }
        }
        if (this.own) this.#did('tool');
        break;
      }
      case 'tool_call': {
        const call = update as ToolCall;
        if (call.toolCallId && call.status !== 'completed' && call.status !== 'failed') this.running.add(call.toolCallId);
        if (this.own) this.#did('tool');
        if (call.toolCallId && this.link.seen.has(call.toolCallId)) break;
        this.stepped();
        if (call.toolCallId) this.link.seen.add(call.toolCallId);
        const writes = acpWrites(call);
        if (writes && call.toolCallId) {
          this.writing.add(call.toolCallId);
          this.hooks.onTool?.(call.toolCallId, { ...writes, past: call.status === 'completed' || call.status === 'failed' });
        }
        this.hooks.onActivity(withoutSharedValue(call, activityOf(call, this.link.host.cwd)));
        this.needsBreak = true;
        this.segment = '';
        break;
      }
      default: break;
    }
  }

  /** The agent's own turn did something: it is not over yet. */
  #did(step: 'text' | 'tool' | 'thought'): void {
    this.last = step;
    this.settling = false;
    this.#rest();
  }

  /** Restarts the wait for the end of the agent's own turn. */
  #rest(): void {
    if (!this.own) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    // Cancelled, it ends as its `OwnReply` says.
    if (this.asking || this.ended || this.cancelled) return;
    const { settleMs, quietMs, toolMs } = startedTurnTiming;
    this.#timer = setTimeout(() => this.end(), this.running.size ? toolMs : this.settling ? settleMs : quietMs);
    this.#timer.unref?.();
  }

  /** The agent's own turn was cancelled: from here its `OwnReply` ends it. */
  cancel(): void {
    this.cancelled = true;
    this.#rest();
  }

  end(): void {
    this.ended = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#end();
  }
}

/** A reply the agent started itself, from its first word until it is finished. See the rule at `Link`. */
class OwnReply {
  /** What the agent has sent for it, until its turn is open to take it. */
  items: Update[] = [];
  /** What ACP names of it: its messages (`messageId`) and tool calls. */
  readonly ids = new Set<string>();
  /** Its requests, waiting for its turn to open. */
  waiters: ((turn: Turn | null) => void)[] = [];
  /** Kansei was asked for a reply to put it in. */
  asked = false;
  turn: Turn | null = null;
  /** Cancelled (Stop, or it could not be opened): it takes only what is provably its own, until `settled`. */
  cancelled = false;
  settled = false;
  /** It could not be opened: the line in the chat stands for all of it. */
  lost = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #ends = 0;

  /** Waits for the agent to go quiet about it, for as long as silence would have ended the turn at most. */
  linger(settle: () => void): void {
    const { settleMs, quietMs } = startedTurnTiming;
    this.#ends ||= Date.now() + quietMs;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(settle, Math.max(0, Math.min(settleMs, this.#ends - Date.now())));
    this.#timer.unref?.();
  }

  done(): void {
    if (this.#timer) clearTimeout(this.#timer);
  }
}

/** The names ACP gives what an update is about. */
const idsOf = (update: Update): string[] => [
  ...(update.messageId ? [`message:${update.messageId}`] : []),
  ...(update.toolCallId ? [`tool:${update.toolCallId}`] : []),
];

/** A connection kept to each ACP agent, by agent id. See `Link`. */
const links = new Map<string, Link>();

/** What a link was opened with: when any of it changes, the next turn connects afresh. */
const fingerprintOf = (input: AttachInput) => JSON.stringify([
  input.agent.config.command?.trim(), input.cwd, input.mcpUrl, input.agent.config.model ?? null, input.agent.config.effort ?? null, Boolean(input.agent.config.shell),
]);

/**
 * Kansei's connection to an ACP agent's current session. It stays open between Kansei's turns, which use it in turn,
 * because an agent can also start a turn of its own on the session: Hermes does when a background job it started
 * finishes, a cron job fires or a webhook arrives, and sends its updates only to a client that is connected then
 * (with none, it ends the session and the reply is never seen). Updates that come with no turn of Kansei's open
 * become a reply of their own in the chat (`RunInput.agentStarted`).
 *
 * THE RULE, which every path through this class keeps: each thing the agent says or asks lands in exactly one reply. It
 * is never merged into a reply that is finished, never put in two, never dropped, and the agent is never left busy with
 * nothing to Stop. `#replyFor` decides which reply, in the order the agent's messages are read, one at a time:
 *
 * 1. While a prompt of Kansei's is unanswered (`Turn.accepting`), that turn's reply. ACP cannot say otherwise.
 * 2. Else the reply the agent started that is still open or waiting to open, or a new one. They open one at a time, in
 *    order, and Kansei's next prompt waits for all of them.
 * 3. A cancelled one (Stop, or it could not be opened) takes only what ACP proves to be its own: a `messageId` or tool
 *    call it already had. Anything else is a new reply. ACP gives a turn no name, so more of a cancelled turn that
 *    comes under a new `messageId`, or none, also shows as a new reply: better twice on the screen than never. (Hermes
 *    ignores a cancel of a turn it started itself, so that turn really does go on.)
 * 4. Let go on purpose, and only: a session's history as it loads (all it sends before the load is answered); another
 *    session's updates; a session that a new session, a cleared chat or the agent's removal ended, or whose id could
 *    not be saved (that turn fails, and the next one starts another); and the rest of a
 *    reply that could not be opened, where a line in the chat says so.
 *
 * A request (a permission, a question) also has to prove where it belongs, because the owner's answer acts: it is shown
 * only if it names the session this connection, the agent's current one, has open or is loading (`#identifies`). Any
 * other is answered as cancelled at once, and shows nowhere: one that names another session, or none, one that comes
 * before a session is asked for or between a load that failed and its new session, and one on a connection that is
 * over. While a session loads, its updates are history, which nobody can act on; its requests are not history (Hermes
 * asks again what the session still waits for). They open a reply at once and can be answered before the load is, which
 * may wait for that answer; if the load then fails, they are withdrawn. Nothing waits for the load but what is asked
 * for after it.
 *
 * Two kinds of request may leave their session out, as some agents do. An ordinary form (`elicitation/create`) that
 * names none, and no request of Kansei's, is asked only while the agent is answering a prompt of Kansei's, and only if
 * nothing on this connection could be another session's: it has had this one session (no load failed on it), nothing
 * the agent has sent names another, and no reply the agent started is unfinished. Then it can only be this turn's.
 * With any of that missing Kansei would have to guess, so the form is declined. That an agent has one chat, or one
 * session now, is no proof. Cursor's own questions always leave it out: see `#identifies`. A permission never may.
 *
 * A request of a cancelled turn is answered as cancelled, as ACP asks. test/acp-router.test.ts checks the rule against
 * a reference model, over random orders of everything above.
 */
class Link {
  readonly connection: AcpConnection;
  sessionId = '';
  /** Updates replayed while an old session loads are history, not a turn. */
  live = false;
  closed = false;
  hermes = false;
  images = false;
  readonly steerable = new Set<string>();
  readonly seen = new Set<string>();
  /** The turn of Kansei's under way. */
  turn: Turn | null = null;
  /** Replies the agent started and that are not finished, in order. Only the first is open, or asked to be. */
  #owns: OwnReply[] = [];
  #released = false;
  /** The saved session being loaded: `sessionId` is its id, and not `live` yet. */
  #loading = false;
  /** How many sessions were asked for on this connection: after a load that failed, more than one. */
  #sessions = 0;
  /** The sessions the agent has named on this connection, up to two. */
  readonly #named = new Set<unknown>();
  #changed: (() => void)[] = [];

  constructor(readonly agentId: string, readonly fingerprint: string, command: string, public host: AttachInput) {
    this.connection = new AcpConnection(command, host.cwd, agentEnv(soleProgram(command)));
    this.connection.onNotification = (method, params) => { if (method === 'session/update') this.#update(params); };
    this.connection.onRequest = (method, params) => this.#request(method, params);
    void this.connection.exited.then(() => this.close());
  }

  /** Connects and opens the agent's session: its saved one, or (unless `resumeOnly`) a new one. Null when it cannot. */
  async open(resumeOnly: boolean): Promise<{ resumed: boolean } | null> {
    const init = await this.connection.request<Json>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: ACP_CLIENT_INFO,
    });
    this.hermes = (init.agentInfo as { name?: string } | undefined)?.name === 'hermes-agent';
    this.images = Boolean((init.agentCapabilities as { promptCapabilities?: { image?: boolean } } | undefined)?.promptCapabilities?.image);
    // What an agent sends of a saved session before it has answered is that session's history; after, it is at work.
    const opened = await openSession(this.connection, this.host, init, resumeOnly, {
      loading: (sessionId) => {
        this.#sessions += 1;
        this.sessionId = sessionId;
        this.#loading = true;
      },
      loaded: (sessionId) => this.#live(sessionId),
      refused: () => this.#refused(),
      creating: () => { this.#sessions += 1; },
    });
    if (!opened || this.closed) return null;
    this.#live(opened.session.sessionId);
    return { resumed: opened.resumed };
  }

  #live(sessionId: string): void {
    this.sessionId = sessionId;
    this.live = true;
    this.#loading = false;
  }

  /** The saved session could not be loaded: what it asked meanwhile is withdrawn, and it can ask nothing more. */
  #refused(): void {
    this.sessionId = '';
    this.#loading = false;
    for (const own of [...this.#owns]) {
      own.cancelled = true;
      own.items = [];
      own.ids.clear();
      if (own.turn) own.turn.retired = true;
      for (const waiter of own.waiters.splice(0)) waiter(null);
      this.#settle(own);
    }
  }

  attach(turn: Turn): void {
    this.turn = turn;
  }

  detach(turn: Turn): void {
    if (this.turn === turn) this.turn = null;
  }

  /** Replies the agent started itself wait to be shown, or are: Kansei's next prompt goes after them. */
  get ownWaiting(): boolean {
    return this.#owns.length > 0;
  }

  /** The turn of Kansei's whose prompt the agent is answering. */
  get #reading(): Turn | null {
    return this.turn?.accepting ? this.turn : null;
  }

  /** The agent's session ended, or Kansei stops: what it still had to say goes with it. */
  release(): void {
    this.#released = true;
    for (const own of this.#owns) own.items = [];
    this.close();
  }

  /** Ends the connection. What the agent had said by then still shows (unless `release`). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (links.get(this.agentId) === this) links.delete(this.agentId);
    for (const own of [...this.#owns]) {
      for (const waiter of own.waiters.splice(0)) waiter(null);
      this.#settle(own);
      own.turn?.end();
    }
    this.connection.close();
    // All of them now: the agent's next connection may start another, which comes after.
    for (const own of [...this.#owns]) this.#ask(own);
    this.#tell();
  }

  #tell(): void {
    for (const changed of this.#changed.splice(0)) changed();
  }

  #update(params: Json): void {
    const update = (params.update ?? {}) as Update;
    const sessionId = String(params.sessionId);
    this.#names(params.sessionId);
    acpTestHooks.read?.(sessionId, 'session/update', params, this);
    if (update.sessionUpdate === 'available_commands_update') {
      const commands = (params.update as { availableCommands?: { name: string }[] }).availableCommands ?? [];
      if (commands.some(({ name }) => name === 'steer' || name === '/steer')) this.steerable.add(sessionId);
      else this.steerable.delete(sessionId);
      this.turn?.offerSteer();
    }
    const reading = this.#reading;
    // How full the session's context is. An agent also sends this while an old session loads, when it is just as true.
    if (update.sessionUpdate === 'usage_update') {
      if (typeof update.used !== 'number' || update.used <= 0) return;
      const own = this.live && sessionId === this.sessionId ? this.#owns.at(-1) : undefined;
      if (reading) reading.usage(update);
      else if (own) this.#give(own, update);
      // How full a session that is loading is, for the turn of Kansei's that opened it.
      else this.turn?.usage(update);
      return;
    }
    // Only the agent's own session, and only once it is open: not another session, nor history replayed as it loads.
    if (!this.live || sessionId !== this.sessionId) return;
    if (reading) { reading.handle(update); return; }
    const kind = update.sessionUpdate ?? '';
    if (!FOLLOWS.has(kind)) return;
    const own = this.#replyFor(idsOf(update), STARTS.has(kind));
    if (!own) return;
    this.#give(own, update);
    this.#ask();
  }

  /**
   * The reply the agent started that what it just sent belongs to (see THE RULE). `starts`: a new one, if it is of none
   * that is open.
   */
  #replyFor(ids: string[], starts: boolean): OwnReply | null {
    const theirs = this.#owns.find((own) => own.cancelled && ids.some((id) => own.ids.has(id)));
    if (theirs) return theirs;
    let own = this.#owns.at(-1);
    if (!own || own.cancelled || own.turn?.ended) {
      if (!starts) return null;
      own = new OwnReply();
      this.#owns.push(own);
      this.#tell();
    }
    for (const id of ids) own.ids.add(id);
    return own;
  }

  #give(own: OwnReply, update: Update): void {
    if (own.cancelled && !own.settled) own.linger(() => this.#settle(own));
    if (own.lost) return;
    if (own.turn && !own.turn.ended) this.#route(own.turn, update);
    else own.items.push(update);
  }

  #route(turn: Turn, update: Update): void {
    if (update.sessionUpdate === 'usage_update') turn.usage(update);
    else turn.handle(update);
  }

  /** Asks Kansei for a reply to put the first of the agent's own in. It runs as soon as the agent's queue lets it. */
  #ask(own = this.#owns[0]): void {
    if (!own || own.asked || own.lost) return;
    own.asked = true;
    const answer = this.#released ? 'gone' : this.host.agentStarted?.(this.sessionId, {
      run: (hooks) => this.#run(own, hooks),
      stop: () => this.#cancel(own),
      drop: () => this.#lose(own),
    }) ?? 'gone';
    if (answer === 'started') return;
    if (answer === 'failed') { this.#lose(own); return; }
    for (const gone of this.#owns.splice(0)) for (const waiter of gone.waiters.splice(0)) waiter(null);
    this.close();
  }

  /** The agent is told to end its own turn, and what it asked is answered as cancelled (as ACP asks of a client). */
  #cancel(own: OwnReply): void {
    if (own.cancelled) return;
    own.cancelled = true;
    own.turn?.cancel();
    for (const waiter of own.waiters.splice(0)) waiter(null);
    if (this.closed) { this.#settle(own); return; }
    acpTestHooks.cancelled?.(this.sessionId);
    this.connection.notify('session/cancel', { sessionId: this.sessionId });
    own.linger(() => this.#settle(own));
  }

  /** A reply of the agent's own that cannot be opened: the chat says so. */
  #lose(own: OwnReply): void {
    own.lost = true;
    own.items = [];
    this.#cancel(own);
    // Cancelled and quiet already, before Kansei came to open it.
    if (own.settled) this.#remove(own);
  }

  /** The agent has gone quiet about a cancelled reply. */
  #settle(own: OwnReply): void {
    own.settled = true;
    own.done();
    if (own.cancelled) own.turn?.end();
    if (own.lost) this.#remove(own);
  }

  #remove(own: OwnReply): void {
    own.done();
    const at = this.#owns.indexOf(own);
    if (at >= 0) this.#owns.splice(at, 1);
    this.#ask();
    this.#tell();
  }

  /** Settles when the agent has started a reply, or the connection is over. */
  async started(): Promise<void> {
    while (!this.#owns.some((own) => !own.lost) && !this.closed) await new Promise<void>((resolve) => { this.#changed.push(resolve); });
  }

  /** Settles once Kansei can open the first of the agent's own replies: one that could not be opened is over first. */
  async next(signal: AbortSignal): Promise<void> {
    while (this.#owns[0]?.lost && !this.closed && !signal.aborted) {
      await new Promise<void>((resolve) => {
        this.#changed.push(resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
        void this.connection.exited.then(resolve);
      });
    }
  }

  /** Kansei has no turn waiting for the first of the agent's own replies after all: asks for it again. */
  askAgain(): boolean {
    const own = this.#owns[0];
    if (!own || own.lost) return false;
    own.asked = false;
    this.#ask();
    return true;
  }

  async #run(own: OwnReply, hooks: StartedTurn): Promise<void> {
    const turn = new Turn(this, hooks, true);
    const stop = () => this.#cancel(own);
    own.turn = turn;
    if (own.cancelled) turn.cancel();
    for (const update of own.items.splice(0)) this.#route(turn, update);
    for (const waiter of own.waiters.splice(0)) waiter(turn);
    turn.start();
    hooks.signal.addEventListener('abort', stop, { once: true });
    // Stopped while it waited.
    if (hooks.signal.aborted) stop();
    if (this.closed || own.settled) turn.end();
    try {
      await turn.over;
    } finally {
      hooks.signal.removeEventListener('abort', stop);
      this.#remove(own);
    }
  }

  /**
   * Whether a request is the current session's (see THE RULE). Cursor's own questions (`cursor`) name no session: they
   * are if this connection has had only the one and is answering Kansei's prompt on it, or they name a tool call of it.
   * A form that names none (`form`) has to meet more than that.
   */
  #identifies(params: Json, unnamed?: 'form' | 'cursor', toolCallId?: string): boolean {
    if (this.closed || links.get(this.agentId) !== this || !this.sessionId || !(this.live || this.#loading)) return false;
    const { sessionId } = params;
    if (sessionId !== undefined && sessionId !== null) return sessionId === this.sessionId;
    if (!unnamed || !this.live) return false;
    const answering = this.#sessions === 1 && this.#reading !== null;
    if (unnamed === 'cursor') return answering || (toolCallId !== undefined && this.seen.has(toolCallId));
    const scoped = params.requestId !== undefined && params.requestId !== null;
    return answering && !scoped && !this.#owns.length && [...this.#named].every((named) => named === this.sessionId);
  }

  /** The agent named a session. Two are enough to know that it has more than one. */
  #names(sessionId: unknown): void {
    if (sessionId !== undefined && sessionId !== null && this.#named.size < 2) this.#named.add(sessionId);
  }

  /** The turn a request of the agent's belongs to, as for an update (see THE RULE). Null: it is answered as cancelled. */
  async #turnFor(params: Json, toolCallId?: string, unnamed?: 'form' | 'cursor'): Promise<Turn | null> {
    if (!this.#identifies(params, unnamed, toolCallId)) return null;
    if (this.#reading) return this.#reading;
    const own = this.#replyFor(toolCallId ? [`tool:${toolCallId}`] : [], true)!;
    if (own.cancelled) { own.linger(() => this.#settle(own)); return null; }
    if (own.turn) return own.turn;
    // However long Kansei takes to save the turn before it: the connection's end, Stop and a failed load end the wait.
    const turn = new Promise<Turn | null>((resolve) => { own.waiters.push(resolve); });
    this.#ask();
    return turn;
  }

  /** Asks the owner, in the reply the request belongs to. Null: there is none, or it was over by the time it would show. */
  async #asks(params: Json, request: PromptRequest, toolCallId?: string, unnamed?: 'form' | 'cursor'): Promise<{ outcome: PromptOutcome } | null> {
    const turn = await this.#turnFor(params, toolCallId, unnamed);
    if (!turn || turn.ended || this.closed) return null;
    const outcome = await turn.ask(request);
    return this.closed || turn.retired ? null : { outcome };
  }

  async #request(method: string, params: Json): Promise<unknown> {
    const name = this.host.agent.name;
    this.#names(params.sessionId);
    acpTestHooks.read?.(String(params.sessionId ?? this.sessionId), method, params, this);
    if (method === 'session/request_permission') {
      const options = (params.options ?? []) as PermissionOption[];
      const call = (params.toolCall ?? {}) as ToolCall;
      const asked = await this.#asks(params, withoutSharedValue(call, permissionRequest(name, call, options)), call.toolCallId);
      if (!asked) return { outcome: { outcome: 'cancelled' } };
      const picked = asked.outcome?.decision?.options[0];
      if (picked) return { outcome: { outcome: 'selected', optionId: picked } };
      // Dismissed or unanswered: refuse, the way the agent's own reject option would.
      const reject = options.find((option) => option.kind === 'reject_once') ?? options.find((option) => option.kind.startsWith('reject'));
      return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
    }
    if (method === 'elicitation/create') {
      const form = formRequest(name, String(params.message ?? 'A question'), (params.requestedSchema ?? {}) as { properties?: Record<string, FieldSchema>; required?: string[] });
      if (!form) return { action: 'decline' };
      const outcome = (await this.#asks(params, form.request, undefined, 'form'))?.outcome;
      return outcome ? { action: 'accept', content: formContent(outcome, form.keys) } : { action: 'decline' };
    }
    // Cursor's own requests (`cursor-agent acp`); it waits for an answer to these.
    const toolCallId = typeof params.toolCallId === 'string' ? params.toolCallId : undefined;
    if (method === 'cursor/ask_question') {
      const request = cursorQuestionRequest(name, params);
      if (!request) return { outcome: { outcome: 'skipped', reason: 'There was nothing to answer.' } };
      return cursorAnswers((await this.#asks(params, request, toolCallId, 'cursor'))?.outcome ?? null, request);
    }
    if (method === 'cursor/create_plan') {
      return cursorPlanDecision((await this.#asks(params, cursorPlanRequest(name, params), toolCallId, 'cursor'))?.outcome ?? null);
    }
    throw new AcpError(`Kansei does not offer ${method}.`, -32601);
  }
}

/** `again` is the session an earlier connection of this turn had open when it ended, and whether it was an old one. */
async function attempt(input: RunInput, again?: { resumed: boolean }): Promise<{ ok: boolean; produced: boolean; error: string }> {
  const command = input.agent.config.command?.trim();
  if (!command) return { ok: false, produced: false, error: 'This agent has no command. Edit the agent to set one, e.g. "hermes acp".' };
  const fingerprint = fingerprintOf(input);
  // The connection kept from the last turn, if it is still to the agent's current session as it is set up now.
  let link = links.get(input.agent.id);
  if (link && (link.closed || link.fingerprint !== fingerprint || !link.live || link.sessionId !== input.agent.sessionId)) {
    link.close();
    link = undefined;
  }
  const fresh = !link;
  if (!link) {
    link = new Link(input.agent.id, fingerprint, command, input);
    links.set(input.agent.id, link);
  }
  link.host = input;
  const kept = link;
  const turn = new Turn(link, input, false);
  // Before the session opens: how full a resumed session is counts for this turn.
  link.attach(turn);
  let closing: ReturnType<typeof setTimeout> | null = null;
  let opening = fresh;
  const stop = () => {
    // Only a prompt that has gone: before that, whatever the agent is doing is not this turn.
    if (turn.accepting) kept.connection.notify('session/cancel', { sessionId: kept.sessionId });
    else if (!opening) return;
    // Give the agent a moment to end the turn itself, then stop it.
    closing = setTimeout(() => kept.close(), 3000);
    closing.unref?.();
  };
  input.signal.addEventListener('abort', stop, { once: true });
  /** Runs the reply the agent started that waits, as a message of its own above this turn's. */
  const first = async () => {
    kept.detach(turn);
    const ran = await input.agentFirst!();
    kept.attach(turn);
    return ran;
  };
  try {
    let resumed = true;
    if (fresh) {
      // What the agent had said on a connection that has closed since.
      await input.agentFirst?.();
      const open = link.open(false);
      // What the session asks while it loads is shown at once: the load may wait for the answer.
      let asking = input.agentFirst !== undefined;
      open.catch(() => {});
      while (asking && await Promise.race([open.then(() => false, () => false), link.started().then(() => true)]) && !link.closed) {
        asking = await first();
      }
      const opened = await open;
      if (!opened) throw new Error('The agent stopped.');
      // A session this turn opened, and has sent nothing yet, still needs its first instructions.
      resumed = opened.resumed && (again?.resumed ?? true);
      opening = false;
    }
    // ACP has no system prompt, so a new session starts with the standing instructions and the chat so far.
    const text = resumed ? resumedPrompt(input) : [input.system, transcript(input.history, input.agent.name, input.notes), input.prompt].filter(Boolean).join('\n\n');
    const prompt: Json[] = [{ type: 'text', text }];
    for (const attachment of input.attachments) {
      if (link.images && attachment.type.startsWith('image/')) {
        prompt.push({ type: 'image', mimeType: attachment.type, data: Buffer.from(await Bun.file(attachment.path).arrayBuffer()).toString('base64') });
      } else {
        prompt.push({ type: 'resource_link', uri: `file://${attachment.path}`, name: attachment.name, mimeType: attachment.type, size: attachment.size });
      }
    }
    await acpTestHooks.beforePrompt?.();
    // The agent started a turn of its own before this prompt went: that reply is shown first, as a message of its
    // own, and this prompt goes after it.
    for (;;) {
      await link.next(input.signal);
      if (!link.ownWaiting || !input.agentFirst || input.signal.aborted || link.closed) break;
      const ran = await first();
      // Nothing is going to show it now: it comes after this turn, rather than this prompt waiting for it forever.
      if (!ran && link.askAgain()) break;
    }
    if (input.signal.aborted) return { ok: true, produced: turn.produced, error: '' };
    // The agent's program ended while this prompt waited: the session is as good as it was, so connect to it again.
    // It is the one this connection had, which is new if the saved one could not be loaded.
    if (link.closed && !again) return await attempt({ ...input, agent: { ...input.agent, sessionId: link.sessionId } }, { resumed });
    const response = turn.prompt(prompt);
    turn.turnOpen = true;
    turn.offerSteer();
    const result = await response;
    turn.turnOpen = false;
    turn.offerSteer();
    // If Hermes started a follow-up as the active turn ended, keep reading it in this turn.
    await Promise.all(turn.steering);
    if (result.stopReason === 'refusal') return { ok: false, produced: turn.produced, error: 'The agent declined to answer.' };
    return { ok: true, produced: turn.produced, error: '' };
  } catch (error) {
    // A connection that failed is not kept.
    link.close();
    if (input.signal.aborted) return { ok: true, produced: turn.produced, error: '' };
    const message = error instanceof Error ? error.message : 'The agent failed.';
    return { ok: false, produced: turn.produced, error: message };
  } finally {
    // The agent ended the turn itself after a stop: the connection is still good.
    if (closing) clearTimeout(closing);
    input.setSteer?.(null);
    input.signal.removeEventListener('abort', stop);
    turn.ended = true;
    link.detach(turn);
  }
}

/**
 * Any agent that speaks the Agent Client Protocol, such as Hermes (`hermes acp`). Unlike a plain command line,
 * the agent can ask the owner for permission and ask questions, which Kansei shows in the chat. Kansei stays
 * connected to the agent's session between turns (see `Link`), so a reply the agent starts on its own shows too.
 */
export const acpAdapter: Adapter = Object.assign(async (input: RunInput) => {
  let outcome = await attempt(input);
  if (!outcome.ok && !outcome.produced && input.agent.sessionId && !input.signal.aborted) {
    // The saved session could not be used. Start a new one.
    input.onSession(null);
    outcome = await attempt({ ...input, agent: { ...input.agent, sessionId: null } });
  }
  if (!outcome.ok) throw new Error(outcome.error);
}, {
  /** Connects to the agent's saved session without a turn (when Kansei starts), so replies it starts on its own show. */
  async attach(input: AttachInput): Promise<void> {
    const command = input.agent.config.command?.trim();
    if (!command || !input.agent.sessionId || links.has(input.agent.id)) return;
    const link = new Link(input.agent.id, fingerprintOf(input), command, input);
    links.set(input.agent.id, link);
    try {
      if (!await link.open(true)) link.close();
    } catch {
      link.close();
    }
  },
  /** The agent's session ended (a new session, a cleared chat, the agent removed), or Kansei stops: its connection goes too. */
  release(agentId: string): void {
    links.get(agentId)?.release();
  },
});
