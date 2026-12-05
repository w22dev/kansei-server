import { createHash, randomUUID } from 'node:crypto';
import { acpAdapter } from './adapters/acp.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { codexAdapter } from './adapters/codex.ts';
import { commandAdapter } from './adapters/command.ts';
import { openaiAdapter } from './adapters/openai.ts';
import type { Adapter, OwnTurn, StartedTurn, Steer } from './adapters/types.ts';
import { LOOK_STEP } from './adapters/util.ts';
import { editsFilesDirectly, incomingText, sessionMemory, systemPrompt, turnContext } from './context.ts';
import type { Core } from './core.ts';
import { HELD_NOTICE } from './db.ts';
import { answersProblem, answerWords, typedAnswer } from './prompt-rules.ts';
import { toolsFor } from './tools.ts';
import { canEditQueued, canResend, canSendNow, FOLLOW_UP_FAILED } from './types.ts';
import type { Activity, Agent, Commit, Message, MessageStatus, Part, PlacedPart, PromptAnswer, PromptPart, Quote, SendNow } from './types.ts';
import { wake } from './webhook.ts';

/** A retry that cannot happen, with the HTTP status that says why. */
export class RetryError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const ADAPTERS: Partial<Record<Agent['kind'], Adapter>> = {
  'claude-code': claudeAdapter, codex: codexAdapter, openai: openaiAdapter, command: commandAdapter, acp: acpAdapter,
};

/** A message that cannot be taken back, with the HTTP status that says why. */
export class CancelError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** A new session that cannot be started, with the HTTP status that says why. */
export class SessionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Live {
  controller: AbortController; messageId: string; text: string; activity: Activity[]; parts: PlacedPart[];
  /**
   * The message this turn answers. Null while the agent writes handoff notes (`handoff`), which nobody asked in the
   * chat, and in a turn the agent started itself (`started`).
   */
  incoming: Message | null;
  handoff: boolean;
  started: boolean;
  /** How full the runtime says the session is now. */
  usage: { used: number; window: number | null } | null;
  steer?: Steer;
  /** Whether `steer` takes a message with files, or text only. */
  steerFiles: boolean;
  /** The runtime has finished the turn; Kansei is still saving it. */
  ended: boolean;
  /** The runtime turned down a message offered while it said it took input: "Send now" is not offered again this turn. */
  refused: boolean;
  /**
   * Messages sent into this turn before the runtime could take them (it is still starting, or between steps that take
   * input). Each goes in as soon as the runtime offers a way to steer, or, if the turn ends first, gets a turn of its own.
   */
  offers: { messageId: string; deliver(steer: Steer): Promise<boolean>; resolve(taken: boolean): void }[];
  /** Messages offered to this turn that the runtime has taken but its model has not read yet. */
  unread: Set<string>;
  /** Replies this turn finished early, when its model read a message that steered it: the reply goes on below that message. */
  earlier: string[];
}

/**
 * What a turn is for: answering a message (`retrying` is a failed reply to fill again), writing the handoff notes
 * of the session mark `handoff`, or a turn the agent's runtime started itself (`started` reads it into the reply).
 * `ticket` is the message's place in the queue (see `Runs.#tickets`).
 */
type Job = { incoming: Message; retrying?: Message; ticket?: number } & Opened | { handoff: Message; ticket?: number } & Opened | OwnJob;
interface OwnJob extends Opened { started: (turn: StartedTurn) => Promise<void>; ticket?: undefined }
/** How far a turn came, set as it goes, to end it whole if Kansei fails at it. */
interface Opened { reply?: string; live?: Live; run?: ReturnType<Core['workspace']['beginRun']>; unqueued?: boolean }
/** What a reply says that Kansei failed to open or save. */
const REPLY_FAILED = "Couldn't finish the agent's reply.";

/** What Kansei asks the old session when the owner starts a new one with handoff notes. The reply becomes the notes. */
/** Kinds whose runtime says when each tool that may write files starts and ends. Any other may be writing all turn long. */
const REPORTS_TOOLS = new Set<Agent['kind']>(['claude-code', 'codex', 'acp']);

const HANDOFF_PROMPT = [
  '[From Kansei, not the owner.] The owner is starting a new session in this chat. After this reply your memory of the conversation is gone: the next session begins with your standing instructions, the Workspace as it is, and only the notes you write now.',
  'Write those handoff notes for yourself. Cover what the next session needs in order to carry on without asking the owner to repeat anything:',
  '- what the owner is working on and what they want from you;\n- decisions made, and why, including things the owner turned down;\n- the state of the work: what is done, what is half done, what comes next;\n- where things are (Workspace files and widgets, data, secrets by name, other agents involved);\n- how the owner likes things done, as far as you have learned it;\n- anything you promised, or are waiting on.',
  'Be specific: names, paths, numbers, exact wording where it matters. Leave out pleasantries, whatever the Workspace files already make plain, and your standing instructions and the rules of the Workspace, which the next session is given again. Do not use tools, change files or ask anything. Reply with the notes only, as Markdown, in at most about 500 words.',
].join('\n\n');

/** A prompt as an agent or runtime asks it: everything but what Kansei fills in. */
export type PromptRequest = Omit<PromptPart, 'type' | 'id' | 'state' | 'answers' | 'answeredAt'>;
/** The owner's answers by question id, or null when the prompt was dismissed or nobody answered. */
export type PromptOutcome = Record<string, PromptAnswer> | null;

/** How long an agent waits for the owner to answer before going on without an answer. Runtimes' tool timeouts are set above it. */
export const PROMPT_TIMEOUT_MS = 30 * 60_000;

/** Raised when an answer cannot be taken, with the HTTP status that says why. */
export class AnswerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * How many messages agents may send the lead (with message_lead or a reply relayed to its chat) before the owner writes again.
 * Agents that keep messaging each other would otherwise run turns forever. Past it, message_lead is refused, and a reply
 * the lead asked for waits in its chat until the owner writes or presses Continue (see `#hold`): it is never dropped.
 */
export const MAX_RELAYED = 10;

/** Delivers messages to agents and runs their turns, one at a time per agent. */
export class Runs {
  #live = new Map<string, Live>();
  #queued = new Map<string, number>();
  #queues = new Map<string, Promise<unknown>>();
  /** Queued messages the owner sent into the running turn after all (see sendNow), with whether the runtime took them. */
  #sentNow = new Map<string, Promise<boolean>>();
  /**
   * The place in the queue each waiting message holds now. A message is delivered at most once: its turn runs only
   * for the newest place it was given (a Resend gives a new one, so an older place left in the queue does nothing),
   * and not at all once Send now has put it into a running turn.
   */
  #tickets = new Map<string, number>();
  #nextTicket = 0;
  /** Places whose message the running turn took after all, so no turn comes of them when their place is reached. */
  #taken = new Set<number>();
  /** Prompts an agent is waiting on, by part id. */
  /** Open prompts by part id, with the reply each is shown in. */
  #waiting = new Map<string, { agentId: string; messageId: string; resolve(outcome: PromptOutcome): void }>();
  /**
   * Turns agents started themselves while they were busy (see `agentStarted`), in order. A connection has one at most,
   * but one that has closed may have left its last behind. Each runs next:
   * ahead of the next job in the queue, or of the prompt of a turn that has not reached its runtime yet.
   */
  #deferred = new Map<string, { turn: OwnTurn; stopped: boolean }[]>();
  #stopped = false;
  /** What could not be saved of failed turns, by agent: saved before its next turn (see `#owe`). */
  #owed = new Map<string, (() => void)[]>();
  /** Agents with a turn that lets one they started themselves go first (see `agentFirst`). */
  #paused = new Set<string>();
  /** Messages agents have sent the lead since the owner last wrote. */
  #relayed = 0;
  /**
   * By agent, the replies held back in its chat, and the notice that asks the owner to let them through while it is open.
   * The database marks these messages `held`, so a restart finds them again (see `restoreHeld`).
   */
  #held = new Map<string, { messages: string[]; notice: { messageId: string; partId: string } | null }>();
  /** Tests can swap in a fake runtime. */
  adapters: Partial<Record<Agent['kind'], Adapter>> = { ...ADAPTERS };

  constructor(readonly core: Core) {}

  isBusy(agentId: string): boolean {
    return this.#live.has(agentId) || (this.#queued.get(agentId) ?? 0) > 0;
  }

  /**
   * How many turns come before a message sent to the agent now, or before the one waiting as `messageId`: the turn
   * under way and every place in the queue that will become one, whether or not its message shows as queued yet.
   */
  turnsAhead(agentId: string, messageId?: string): number {
    const before = (messageId && this.#tickets.get(messageId)) || Infinity;
    let ahead = this.#live.has(agentId) ? 1 : 0;
    // A turn the agent started itself, waiting to go first, and one of Kansei's that waits for such a turn.
    ahead += this.#deferred.get(agentId)?.length ?? 0;
    if (this.#paused.has(agentId)) ahead += 1;
    for (const [id, ticket] of this.#tickets) {
      if (ticket < before && !this.#taken.has(ticket) && this.core.store.message(id)?.agentId === agentId) ahead += 1;
    }
    return ahead;
  }

  /** The reply being written right now, so a page that loads mid-turn can show it. */
  liveMessage(agentId: string): { id: string; text: string; activity: Activity[]; parts: PlacedPart[] } | null {
    const live = this.#live.get(agentId);
    return live ? { id: live.messageId, text: this.core.secrets.redact(live.text), activity: live.activity, parts: live.parts } : null;
  }

  /** Whether the agent is waiting for the owner to answer one of its prompts. */
  isAsking(agentId: string): boolean {
    for (const waiting of this.#waiting.values()) if (waiting.agentId === agentId) return true;
    return false;
  }

  /**
   * Adds a card, code, media or prompt to the agent's reply in progress. With no turn running (an external app,
   * which works between turns), it becomes a reply of its own. Returns the message it went into.
   */
  show(agentId: string, shown: Part): { messageId: string; part: PlacedPart } {
    const { store, bus } = this.core;
    // A saved secret's value is hidden in whatever an agent shows or asks, as it is in its text.
    const part = this.core.secrets.redactDeep(shown);
    const live = this.#live.get(agentId);
    // Handoff notes are text only: nothing else belongs in the mark where a session began.
    if (live?.handoff) return { messageId: live.messageId, part: { ...part, at: 0 } as PlacedPart };
    if (live) {
      const placed = { ...part, at: live.text.length } as PlacedPart;
      live.parts.push(placed);
      bus.emit('message.part', { id: live.messageId, agentId, part: placed });
      return { messageId: live.messageId, part: placed };
    }
    const placed = { ...part, at: 0 } as PlacedPart;
    const message = store.addMessage({ agentId, role: 'agent', parts: [placed] });
    bus.emit('message.upsert', message);
    return { messageId: message.id, part: placed };
  }

  /** Whether the agent's turn is the one in which it writes its handoff notes. */
  isHandingOff(agentId: string): boolean {
    return this.#live.get(agentId)?.handoff === true;
  }

  /**
   * Adds a step Kansei saw itself to the agent's reply in progress. With no turn running (an external app), it goes
   * into a reply of its own, which further steps join until something else is said.
   */
  note(agentId: string, step: Activity): void {
    const { store, bus } = this.core;
    const activity = step.detail ? { ...step, detail: this.core.secrets.redact(step.detail) } : step;
    const live = this.#live.get(agentId);
    if (live) {
      live.activity.push(activity);
      bus.emit('message.activity', { id: live.messageId, agentId, activity });
      return;
    }
    const last = store.messages(agentId, 1)[0];
    const joins = last && last.role === 'agent' && last.status === 'done' && !last.text && !last.parts.length && last.activity.length > 0;
    const message = joins ? last : store.addMessage({ agentId, role: 'agent' });
    const noted = store.updateMessage(message.id, { activity: [...message.activity, activity] });
    if (noted) bus.emit('message.upsert', noted);
  }

  /** The message an agent's next part goes into: its reply in progress, or a new message. Media is stored against it. */
  replyId(agentId: string): string | null {
    return this.#live.get(agentId)?.messageId ?? null;
  }

  /**
   * Shows a prompt in the agent's chat and waits for the owner's answer. Resolves with null when the owner dismisses it,
   * the turn ends or is stopped, or nobody answers in time. `signal` ends the wait early (a runtime that withdrew its question).
   */
  ask(agentId: string, request: PromptRequest, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<PromptOutcome> {
    // While it writes handoff notes an agent is told not to ask or act; a prompt there would have nowhere to show.
    if (this.#live.get(agentId)?.handoff) return Promise.resolve(null);
    const part: PromptPart = { ...request, type: 'prompt', id: randomUUID(), state: 'open' };
    // The chat keeps a question without the saved secrets in it, and answers are checked against what it keeps: a limit
    // that holds one could not be checked.
    if (request.questions.some(({ rule }) => rule?.pattern !== undefined && this.core.secrets.redact(rule.pattern) !== rule.pattern)) return Promise.resolve(null);
    // Withdrawn before it was asked, or asked by a turn the owner has stopped: there is nothing left to decide.
    if (options.signal?.aborted || this.#live.get(agentId)?.controller.signal.aborted) return Promise.resolve(null);
    const shown = this.show(agentId, part);
    return new Promise<PromptOutcome>((resolve) => {
      const expire = () => this.#settle(part.id, 'expired');
      const timer = setTimeout(expire, options.timeoutMs ?? PROMPT_TIMEOUT_MS);
      timer.unref?.();
      this.#waiting.set(part.id, {
        agentId, messageId: shown.messageId,
        resolve: (outcome) => { clearTimeout(timer); options.signal?.removeEventListener('abort', expire); resolve(outcome); },
      });
      options.signal?.addEventListener('abort', expire, { once: true });
      // Only now that it counts as open: the agent list would otherwise be told that the agent is working.
      this.#prompted(agentId, shown);
    });
  }

  /** Shows a prompt without waiting for it, for an external app: the answer is delivered to its inbox as a message. */
  askLater(agentId: string, request: PromptRequest): PromptPart {
    const part: PromptPart = { ...request, type: 'prompt', id: randomUUID(), state: 'open' };
    this.#prompted(agentId, this.show(agentId, part));
    return part;
  }

  /** A prompt was put in the chat and is open: the agent list says so, and the owner is told, once. */
  #prompted(agentId: string, shown: { messageId: string; part: PlacedPart }): void {
    this.core.announceAgent(agentId);
    const agent = this.core.store.agent(agentId);
    if (agent && shown.part.type === 'prompt') this.core.push.asked(agent, shown.messageId, shown.part);
  }

  /** Closes every prompt of an agent whose chat is cleared or which is removed: nothing is left there to answer. */
  closePrompts(agentId: string): void {
    for (const [partId, waiting] of [...this.#waiting]) if (waiting.agentId === agentId) this.#settle(partId, 'expired');
    this.core.push.forget(agentId);
  }

  /** The owner answers (or, with null, dismisses) a prompt. */
  answer(messageId: string, partId: string, answers: Record<string, PromptAnswer> | null): PromptPart {
    const { store } = this.core;
    const message = store.message(messageId);
    if (!message) throw new AnswerError(404, 'That message no longer exists.');
    const live = this.#live.get(message.agentId);
    const parts = live?.messageId === messageId ? live.parts : message.parts;
    const part = parts.find((candidate) => candidate.id === partId);
    if (!part || part.type !== 'prompt') throw new AnswerError(404, 'That question no longer exists.');
    if (part.state !== 'open') throw new AnswerError(409, part.state === 'answered' ? 'That was already answered.' : 'The agent is no longer waiting for this answer.');
    const agent = store.agent(message.agentId);
    const waiting = this.#waiting.get(partId);
    if (!waiting && agent?.kind !== 'mcp') {
      // Nothing is waiting any more (the turn ended without the prompt being closed): close it now.
      this.#update(message.agentId, messageId, { ...part, state: 'expired' });
      throw new AnswerError(409, 'The agent is no longer waiting for this answer.');
    }
    if (answers) {
      for (const question of part.questions) {
        if (answers[question.id]?.text === undefined) continue;
        const { text: typed, ...rest } = answers[question.id]!;
        const text = typedAnswer(question, typed);
        answers = { ...answers, [question.id]: { ...rest, ...(text ? { text } : {}) } };
      }
      for (const question of part.questions) {
        const given = answers[question.id];
        const known = new Set(question.options.map((option) => option.id));
        if (given && given.options.some((id) => !known.has(id))) throw new AnswerError(400, 'Pick one of the listed choices.');
        if (!question.optional && !given?.options.length && !given?.text?.trim()) throw new AnswerError(400, `Answer "${question.question}" first.`);
      }
    }
    // A secret goes only to whoever asked: the chat keeps a note that one was given, never the value.
    // In any other answer, a saved secret's value is replaced by its name, for the chat and for the agent.
    const secretQuestion = (id: string) => part.questions.find((question) => question.id === id)?.secret === true;
    const hide = (given: PromptAnswer): PromptAnswer => (given.text ? { ...given, text: this.core.secrets.redact(given.text) } : given);
    const kept = answers && Object.fromEntries(Object.entries(answers).map(([id, given]) => (
      [id, secretQuestion(id) ? { options: [], ...(given.text?.trim() ? { secret: true } : {}) } : hide(given)]
    )));
    const delivered = answers && Object.fromEntries(Object.entries(answers).map(([id, given]) => [id, secretQuestion(id) ? given : hide(given)]));
    // Checked as it will be delivered: a saved secret's value, replaced by its name above, may no longer fit a field.
    const changed = delivered && part.questions.find((question) => question.rule && answers![question.id]?.text !== delivered[question.id]?.text);
    if (changed) throw new AnswerError(400, `"${changed.question}" holds the value of a saved secret, which Kansei does not pass on in an answer.`);
    const problem = delivered && part.kind === 'question' ? answersProblem(part, delivered) : null;
    if (problem) throw new AnswerError(400, problem);
    if (answers && part.kind === 'secret' && part.secret && agent) {
      const value = answers[part.questions[0]?.id ?? '']?.text?.trim();
      if (value) {
        try { this.core.secrets.set(part.secret, value, { ...(part.detail ? { description: part.detail } : {}), savedBy: agent.name }); }
        catch (error) { throw new AnswerError(400, error instanceof Error ? error.message : 'Could not save the secret.'); }
        this.core.bus.emit('secrets', this.core.secrets.list());
        void this.core.backend.restart();
      }
    }
    const settled = this.#settle(partId, answers ? 'answered' : 'dismissed', kept ?? undefined, { agentId: message.agentId, messageId }, delivered ?? undefined);
    if (!waiting && agent) {
      // An external app asked without waiting: the answer reaches it as a message in its inbox.
      this.send(agent.id, ownerReply(settled));
    }
    return settled;
  }

  /** Closes a prompt and wakes whoever waits on it. */
  /** `delivered` is what the waiting agent receives when it differs from what the chat keeps (a secret's value). */
  #settle(partId: string, state: PromptPart['state'], answers?: Record<string, PromptAnswer>, where?: { agentId: string; messageId: string }, delivered?: Record<string, PromptAnswer>): PromptPart {
    const waiting = this.#waiting.get(partId);
    this.#waiting.delete(partId);
    this.core.push.settled(partId);
    const agentId = where?.agentId ?? waiting?.agentId;
    let settled: PromptPart | null = null;
    if (agentId) {
      const live = this.#live.get(agentId);
      const messageId = where?.messageId ?? waiting?.messageId ?? live?.messageId;
      const parts = live && live.messageId === messageId ? live.parts : messageId ? this.core.store.message(messageId)?.parts ?? [] : [];
      const part = parts.find((candidate) => candidate.id === partId);
      if (part?.type === 'prompt' && part.state === 'open' && messageId) {
        settled = { ...part, state, ...(answers ? { answers } : {}), answeredAt: new Date().toISOString() };
        this.#update(agentId, messageId, settled);
      }
      this.core.announceAgent(agentId);
    }
    waiting?.resolve(state === 'answered' ? delivered ?? answers ?? {} : null);
    return settled ?? ({ type: 'prompt', id: partId, kind: 'question', source: 'agent', title: '', questions: [], state } satisfies PromptPart);
  }

  /** Replaces a part in a reply: in memory while the turn runs, in the database after. */
  #update(agentId: string, messageId: string, part: Part): void {
    const { store, bus } = this.core;
    const live = this.#live.get(agentId);
    if (live?.messageId === messageId) {
      const index = live.parts.findIndex((candidate) => candidate.id === part.id);
      if (index < 0) return;
      const placed = { ...part, at: live.parts[index]!.at } as PlacedPart;
      live.parts[index] = placed;
      bus.emit('message.part', { id: messageId, agentId, part: placed });
      return;
    }
    const message = store.message(messageId);
    if (!message) return;
    const parts = message.parts.map((candidate) => (candidate.id === part.id ? { ...part, at: candidate.at } as PlacedPart : candidate));
    const saved = store.updateMessage(messageId, { parts });
    if (saved) bus.emit('message.upsert', saved);
  }

  /** The message the agent's current turn is answering, if it is working. */
  answering(agentId: string): Message | null {
    return this.#live.get(agentId)?.incoming ?? null;
  }

  /**
   * Delivers a message from another agent into the lead's chat and starts the lead's turn, without waiting for it.
   * Returns the lead. Throws when there is no lead to send to, or agents have sent it too many messages in a row.
   */
  toLead(from: Agent, text: string): Agent {
    const { store } = this.core;
    const leadId = store.leadAgentId();
    const lead = leadId ? store.agent(leadId) : null;
    if (!lead) throw new Error('There is no lead agent right now.');
    if (lead.id === from.id) throw new Error('You are the lead agent.');
    if (this.#relayed >= MAX_RELAYED) {
      throw new Error(`Agents have messaged ${lead.name} ${MAX_RELAYED} times since the owner last wrote. Wait for the owner before sending more.`);
    }
    this.#relayed += 1;
    this.send(lead.id, text, from);
    return lead;
  }

  /**
   * Delivers a reply into the chat of the agent that asked for it (the lead, when it sent the brief) and starts that
   * agent's turn. Once agents have messaged the lead too many times in a row, the reply waits there for the owner instead.
   */
  replyTo(askerId: string, from: Agent, text: string): { asker: Agent; held: boolean } {
    const asker = this.core.store.agent(askerId);
    if (!asker) throw new Error('The agent that asked no longer exists.');
    const held = this.#relayed >= MAX_RELAYED;
    if (held) this.#hold(asker, from, text);
    else {
      this.#relayed += 1;
      this.send(asker.id, text, from);
    }
    return { asker, held };
  }

  /** How many replies wait in an agent's chat for the owner to let them through. */
  heldFor(agentId: string): number {
    return this.#held.get(agentId)?.messages.length ?? 0;
  }

  /** Forgets what was held for an agent whose chat is cleared or which is removed, and closes its notice. */
  forgetHeld(agentId: string): void {
    const notice = this.#held.get(agentId)?.notice;
    this.#held.delete(agentId);
    if (notice) this.#settle(notice.partId, 'expired');
  }

  /**
   * After a restart: takes up again the replies that were held, and those let through that their agent had not picked
   * up yet. The limit stays reached, and the notice is the one already open, or a new one.
   */
  restoreHeld(): void {
    for (const { id, agentId } of this.core.store.heldMessages()) {
      const held = this.#held.get(agentId) ?? { messages: [], notice: null };
      held.messages.push(id);
      this.#held.set(agentId, held);
    }
    for (const [agentId, held] of this.#held) {
      this.#relayed = MAX_RELAYED;
      const agent = this.core.store.agent(agentId);
      const notice = this.core.store.heldNotice(agentId);
      if (notice) this.#awaitNotice(agentId, held, notice);
      else if (agent) this.#notice(agent, held);
    }
  }

  /** Puts a reply in the agent's chat as a queued message with no turn of its own yet, and asks the owner to let it through. */
  #hold(agent: Agent, from: Agent, text: string): void {
    const message = this.core.store.addMessage({
      agentId: agent.id, role: 'peer', text: this.core.secrets.redact(text), fromAgentId: from.id, status: 'queued', held: true,
    });
    this.core.bus.emit('message.upsert', message);
    const held = this.#held.get(agent.id) ?? { messages: [], notice: null };
    held.messages.push(message.id);
    this.#held.set(agent.id, held);
    this.#notice(agent, held);
  }

  /** Shows how many replies are held, in one notice at the end of the chat: a message of its own, so no turn's end closes it. */
  #notice(agent: Agent, held: { messages: string[]; notice: { messageId: string; partId: string } | null }): void {
    const { store, bus } = this.core;
    const count = held.messages.length;
    const title = count === 1 ? '1 agent message is waiting. Continue?' : `${count} agent messages are waiting. Continue?`;
    const ask = {
      title,
      detail: `Kansei paused them: agents have messaged ${agent.name} ${MAX_RELAYED} times since you last wrote, which can mean they are going in circles. Nothing is lost. Continue, or write to any agent, and ${agent.name} gets them.`,
      questions: [{ id: 'decision', question: title, options: [{ id: 'continue', label: 'Continue', tone: 'primary' as const }] }],
    };
    const open = held.notice && store.message(held.notice.messageId);
    if (open) {
      const parts = open.parts.map((part) => (part.type === 'prompt' && part.id === held.notice!.partId ? { ...part, ...ask } : part));
      store.moveDown(open.id);
      const saved = store.updateMessage(open.id, { parts });
      if (saved) bus.emit('message.upsert', saved);
      return;
    }
    const part: PromptPart = { ...ask, type: 'prompt', id: `${HELD_NOTICE}${randomUUID()}`, kind: 'question', source: 'agent', state: 'open' };
    const message = store.addMessage({ agentId: agent.id, role: 'agent', parts: [{ ...part, at: 0 }] });
    this.#awaitNotice(agent.id, held, { messageId: message.id, partId: part.id });
    bus.emit('message.upsert', message);
    this.core.announceAgent(agent.id);
    this.core.push.asked(agent, message.id, part);
  }

  #awaitNotice(agentId: string, held: { notice: { messageId: string; partId: string } | null }, notice: { messageId: string; partId: string }): void {
    held.notice = notice;
    this.#waiting.set(notice.partId, {
      agentId, messageId: notice.messageId,
      resolve: (outcome) => {
        held.notice = null;
        // Dismissed: they go on waiting, for the owner to write or for the next notice.
        if (outcome) this.#ownerSpoke();
      },
    });
  }

  /** The owner wrote, or pressed Continue: agents may message the lead again, and what was held goes on its way. */
  #ownerSpoke(): void {
    this.#relayed = 0;
    for (const [agentId, held] of [...this.#held]) {
      // Closing a notice comes back here: each is let through once.
      if (!this.#held.delete(agentId)) continue;
      if (held.notice) this.#settle(held.notice.partId, 'answered', { decision: { options: ['continue'] } });
      const agent = this.core.store.agent(agentId);
      if (agent) for (const id of held.messages) this.#deliverHeld(agent, id);
    }
  }

  /** Gives a held reply its turn, at the end of the chat, as if it had just arrived. */
  #deliverHeld(agent: Agent, messageId: string): void {
    const { store, bus } = this.core;
    if (store.message(messageId)?.status !== 'queued') return;
    store.moveDown(messageId);
    // Queued until its turn picks it up, so a restart before then finds it.
    const message = store.updateMessage(messageId, { status: agent.kind === 'mcp' ? 'waiting' : 'queued' })!;
    bus.emit('message.upsert', message);
    if (agent.kind === 'mcp') void wake(this.core, agent, message);
    else void this.#enqueue(agent.id, message);
  }

  /** Gives a message a place in the agent's queue, for a turn of its own. Resolves with the reply. */
  #enqueue(agentId: string, incoming: Message): Promise<Message | null> {
    const ticket = this.#place(incoming.id);
    this.#queued.set(agentId, (this.#queued.get(agentId) ?? 0) + 1);
    this.core.announceAgent(agentId);
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    const reply = previous.then(() => this.#run(agentId, { incoming, ticket }));
    this.#queues.set(agentId, reply.catch(() => {}));
    return reply;
  }

  /**
   * Adds a message to an agent's chat and starts the agent's turn.
   * `from` is set when another agent, not the owner, is the sender: the lead handing work over, or an agent writing to the lead.
   * `reply` resolves with the agent's finished reply, or null when the agent cannot be run from here.
   * `quote` is the earlier message of this chat the new one replies to.
   */
  send(agentId: string, text: string, from?: Agent, attachments: string[] = [], quote: Quote | null = null, delivery: 'queue' | 'steer' = 'queue'): { message: Message; reply: Promise<Message | null> } {
    const sent = this.#send(agentId, text, from, attachments, quote, delivery);
    // What was held for the owner comes after what they wrote.
    if (!from) this.#ownerSpoke();
    return sent;
  }

  #send(agentId: string, text: string, from: Agent | undefined, attachments: string[], quote: Quote | null, delivery: 'queue' | 'steer'): { message: Message; reply: Promise<Message | null> } {
    const { store, bus } = this.core;
    const agent = store.agent(agentId);
    if (!agent) throw new Error('That agent no longer exists.');
    const external = agent.kind === 'mcp';
    const live = this.#live.get(agentId);
    const steering = !external && delivery === 'steer' && !from ? this.#steerable(agent, live) : null;
    // A message that has to wait for the agent's turn says so in the chat until the agent picks it up.
    // One offered to the running turn waits to be read until the runtime's model has it, and becomes queued
    // instead if the runtime does not take it.
    const status: MessageStatus = external ? 'waiting' : steering ? 'unread' : this.isBusy(agentId) ? 'queued' : 'done';
    const message = store.addMessage({
      // A saved secret's value is hidden in what the owner or another agent writes, as it is in a reply:
      // the agent reading it gets the secret's name, and the value from Kansei.
      agentId, role: from ? 'peer' : 'user', text: this.core.secrets.redact(text), fromAgentId: from?.id ?? null, status, attachments, quote,
    });
    bus.emit('message.upsert', message);
    // An external app picks its messages up itself, through read_inbox. Its webhook, if set, tells it to.
    if (external) {
      void wake(this.core, agent, message);
      return { message, reply: Promise.resolve(null) };
    }

    // Reserve the message's place in the queue before waiting for the runtime to acknowledge it.
    // If the turn already ended or cannot take this input, the same message becomes a normal follow-up.
    const delivered = steering ? this.#offer(agent, steering, message) : false;
    const ticket = this.#place(message.id);
    if (delivered) void delivered.then((taken) => { if (taken) this.#taken.add(ticket); }, () => {});
    this.#queued.set(agentId, (this.#queued.get(agentId) ?? 0) + 1);
    this.core.announceAgent(agentId);
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    const reply = previous.then(async () => {
      if (!await Promise.resolve(delivered).catch(() => false)) return this.#run(agentId, { incoming: message, ticket });
      if (this.#tickets.get(message.id) === ticket) this.#tickets.delete(message.id);
      this.#taken.delete(ticket);
      this.#release(agentId);
      this.core.announceAgent(agentId);
      return null;
    });
    this.#queues.set(agentId, reply.catch(() => {}));
    return { message, reply };
  }

  /**
   * Runs a failed turn again. For a reply that ended in an error, the agent answers the same message again,
   * in the same place in the chat. For a message an external app's webhook could not deliver, the webhook is called again.
   * Only the newest message in the chat can be retried, and only while the agent is not working.
   */
  retry(messageId: string): { message: Message; reply: Promise<Message | null> } {
    const { store, bus } = this.core;
    const failed = store.message(messageId);
    if (!failed) throw new RetryError(404, 'That message no longer exists.');
    const agent = store.agent(failed.agentId);
    if (!agent) throw new RetryError(404, 'That agent no longer exists.');
    if (this.isBusy(agent.id)) throw new RetryError(409, `${agent.name} is working. Wait for it to finish, or stop it first.`);
    if (store.messages(agent.id, 1).at(-1)?.id !== failed.id) throw new RetryError(409, 'Only the newest message can be retried.');

    if (agent.kind === 'mcp') {
      if (failed.role === 'agent' || !failed.error) throw new RetryError(409, 'There is nothing to retry.');
      const cleared = store.updateMessage(failed.id, { error: null })!;
      bus.emit('message.upsert', cleared);
      return { message: cleared, reply: wake(this.core, agent, cleared).then(() => null) };
    }

    if (failed.role !== 'agent' || failed.status !== 'error' || failed.error === FOLLOW_UP_FAILED) throw new RetryError(409, 'Only a reply that failed can be retried.');
    const incoming = store.messages(agent.id, 80, failed.seq).filter((message) => message.role === 'user' || message.role === 'peer').at(-1);
    if (!incoming) throw new RetryError(409, 'There is no message to answer.');
    const reset = store.updateMessage(failed.id, { text: '', activity: [], parts: [], status: 'streaming', error: null, commit: null })!;
    this.#queued.set(agent.id, (this.#queued.get(agent.id) ?? 0) + 1);
    this.core.announceAgent(agent.id);
    const reply = this.#run(agent.id, { incoming, retrying: reset });
    this.#queues.set(agent.id, reply.catch(() => {}));
    return { message: reset, reply };
  }

  /**
   * Takes back a message the agent has not picked up yet: one queued behind its running turn, or one an external app
   * has not collected. It leaves the chat, and the turn it was waiting for is skipped (see #turn). Its files go with it,
   * unless `keepFiles` (the owner is editing it): then they are unsent again, for the message box to send them anew.
   */
  cancel(messageId: string, keepFiles = false): Message {
    const { store, bus, attachments } = this.core;
    const message = store.message(messageId);
    if (!message) throw new CancelError(404, 'That message no longer exists.');
    if (message.role === 'agent' || message.role === 'session' || (message.status !== 'queued' && message.status !== 'waiting')) {
      throw new CancelError(409, 'The agent has already picked this message up.');
    }
    // Another agent's message is not the owner's to rewrite: it can only be removed.
    if (keepFiles && !canEditQueued(message)) throw new CancelError(409, 'A message from another agent cannot be edited. Remove it instead.');
    // Its place in the queue goes with it.
    this.#tickets.delete(message.id);
    if (keepFiles) store.releaseAttachments(message.id);
    const files = store.attachmentsOf(message.id);
    store.deleteMessage(message.id);
    for (const file of files) attachments.remove(file);
    bus.emit('message.remove', { id: message.id, agentId: message.agentId });
    const held = this.#held.get(message.agentId);
    const agent = store.agent(message.agentId);
    if (held?.messages.includes(message.id)) {
      held.messages = held.messages.filter((id) => id !== message.id);
      if (!held.messages.length) this.forgetHeld(message.agentId);
      else if (held.notice && agent) this.#notice(agent, held);
    }
    this.core.announceAgent(message.agentId);
    return message;
  }

  /**
   * Sends a queued message of the owner's into the agent's running turn now, as a message sent while it works would
   * be (it steers the turn), instead of waiting for the turn to end. Only while the turn takes it (`sendNowFor`): it
   * fails, leaving the message queued, when the runtime cannot take input at this point, or turns the message down.
   */
  async sendNow(messageId: string): Promise<Message> {
    const { store } = this.core;
    const message = store.message(messageId);
    if (!message) throw new CancelError(404, 'That message no longer exists.');
    const agent = store.agent(message.agentId);
    if (!agent) throw new CancelError(404, 'That agent no longer exists.');
    if (message.role !== 'user' || message.status !== 'queued') throw new CancelError(409, 'Only a queued message of yours can be sent now.');
    if (!this.core.steers(agent)) throw new CancelError(409, `${agent.name} cannot read messages while it works. This one goes as soon as it finishes.`);
    const live = this.#steerable(agent, this.#live.get(agent.id));
    if (!live) throw new CancelError(409, `${agent.name} is between turns. This one goes next.`);
    const now = this.sendNowFor(agent);
    if (now === 'none') throw new CancelError(409, `${agent.name} cannot take a message at this point of its work. This one goes as soon as it finishes.`);
    if (!canSendNow({ sendNow: now }, message)) throw new CancelError(409, `${agent.name} takes only text while it works. This message has files, so it goes as soon as ${agent.name} finishes.`);
    this.#mark(message.id, 'unread');
    const taking = this.#offer(agent, live, message);
    const ticket = this.#tickets.get(message.id);
    if (ticket !== undefined) void taking.then((taken) => { if (taken) this.#taken.add(ticket); }, () => {});
    this.#sentNow.set(message.id, taking);
    if (await taking) return store.message(message.id) ?? message;
    throw new CancelError(409, `${agent.name} could not take the message now. It stays queued and goes as soon as ${agent.name} finishes.`);
  }

  /**
   * Which queued messages of the owner's the agent's running turn can take right now (see `SendNow`): only while the
   * runtime has said it takes input, and has not turned a message down since.
   */
  sendNowFor(agent: Agent): SendNow {
    const live = this.#steerable(agent, this.#live.get(agent.id));
    if (!live?.steer || live.refused) return 'none';
    return live.steerFiles ? 'all' : 'text';
  }

  /**
   * Starts a new session for an agent. The chat stays as it is: a "session" message marks where the new session
   * begins, and the agent remembers the chat only from there.
   * With `notes`, the old session first writes handoff notes into that mark (the agent works while it does), and
   * the new session starts from them. Without, it starts blank. Returns the mark.
   */
  newSession(agentId: string, notes: boolean): Message {
    const { store, bus } = this.core;
    const agent = store.agent(agentId);
    if (!agent) throw new SessionError(404, 'That agent no longer exists.');
    if (agent.kind === 'mcp') throw new SessionError(409, `${agent.name} keeps its own memory in its app, so Kansei cannot start a new session for it.`);
    if (this.isBusy(agentId)) throw new SessionError(409, `${agent.name} is working. Stop it first.`);
    const newest = store.messages(agentId, 1).at(-1);
    if (!newest || newest.role === 'session') throw new SessionError(409, `${agent.name}'s session is already new.`);

    if (!notes || !this.adapters[agent.kind]) {
      const mark = store.addMessage({ agentId, role: 'session' });
      this.core.dropSession(agent);
      bus.emit('message.upsert', mark);
      this.core.announceAgent(agentId);
      return mark;
    }
    const mark = store.addMessage({ agentId, role: 'session', status: 'streaming' });
    const ticket = this.#place(mark.id);
    bus.emit('message.upsert', mark);
    this.#queued.set(agentId, (this.#queued.get(agentId) ?? 0) + 1);
    this.core.announceAgent(agentId);
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    this.#queues.set(agentId, previous.then(() => this.#run(agentId, { handoff: mark, ticket })).catch(() => {}));
    return mark;
  }

  /**
   * The agent's runtime started a turn of its own between Kansei's (see `RunInput.agentStarted`): a background job it
   * started finished, a cron job fired, a webhook arrived. Its reply becomes a message of its own, like any other.
   * It runs next: at once when the agent is free, else as soon as the turn under way is saved, ahead of any message
   * still waiting (which goes below it), or before the next turn's prompt reaches the runtime (`agentFirst`).
   */
  agentStarted(agentId: string, sessionId: string, turn: OwnTurn): 'started' | 'gone' | 'failed' {
    try {
      const agent = this.core.store.agent(agentId);
      // Only the agent's current session: not one a new session or a cleared chat has ended.
      if (!agent || agent.sessionId !== sessionId) return 'gone';
    } catch (cause) {
      this.#unshown(agentId, cause, {}, FOLLOW_UP_FAILED);
      return 'failed';
    }
    this.#queued.set(agentId, (this.#queued.get(agentId) ?? 0) + 1);
    this.#deferred.set(agentId, [...this.#deferred.get(agentId) ?? [], { turn, stopped: false }]);
    // With nothing ahead of it this runs it now; otherwise whichever comes first of the next job and this does.
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    this.#queues.set(agentId, previous.then(() => this.#runDeferred(agentId)).catch(() => {}));
    this.#tell(agentId);
    return 'started';
  }

  /**
   * Runs the agent's own turn that waits (see `#deferred`), if it has not run yet, and says whether there was one.
   * Never throws: a turn Kansei cannot show ends there, with a line in the chat, and whatever comes next goes on.
   */
  async #runDeferred(agentId: string): Promise<boolean> {
    const [waiting, ...rest] = this.#deferred.get(agentId) ?? [];
    if (!waiting) return false;
    if (rest.length) this.#deferred.set(agentId, rest);
    else this.#deferred.delete(agentId);
    let running = false;
    const job: OwnJob = {
      started: (turn) => {
        running = true;
        if (waiting.stopped) this.#live.get(agentId)?.controller.abort();
        return waiting.turn.run(turn);
      },
    };
    try {
      await this.#turn(agentId, job);
      if (!running) waiting.turn.drop();
    } catch (cause) {
      this.#giveUp(agentId, job);
      if (!running) waiting.turn.drop();
      this.#unshown(agentId, cause, job, FOLLOW_UP_FAILED);
    }
    return true;
  }

  /** Runs a turn of Kansei's. One it fails at ends there, with a line in the chat, and whatever comes next goes on. */
  async #run(agentId: string, job: Exclude<Job, OwnJob>): Promise<Message | null> {
    try {
      return await this.#turn(agentId, job);
    } catch (cause) {
      this.#giveUp(agentId, job);
      if ('incoming' in job) {
        const asked = job.incoming;
        // It was picked up: what became of it is the line below it, which offers Retry.
        try { if (/^(queued|unread)$/.test(this.core.store.message(asked.id)?.status ?? '')) this.#mark(asked.id, 'done'); }
        catch {
          this.core.bus.emit('message.upsert', { ...asked, status: 'done' });
          this.#owe(agentId, () => { if (/^(queued|unread)$/.test(this.core.store.message(asked.id)?.status ?? '')) this.#mark(asked.id, 'done'); });
        }
        return this.#unshown(agentId, cause, { live: job.live, reply: job.reply ?? job.retrying?.id }, REPLY_FAILED, this.#tellsOwner(agentId, asked));
      }
      // The old session is over, as after notes it could not write.
      try { const agent = this.core.store.agent(agentId); if (agent) this.core.dropSession(agent); } catch { /* the next turn finds it as it was */ }
      return this.#unshown(agentId, cause, { reply: job.handoff.id, handoff: true }, REPLY_FAILED, false);
    }
  }

  /** Whether the owner is told of the reply to `asked`. Not knowing, they are. */
  #tellsOwner(agentId: string, asked: Message): boolean {
    try { const agent = this.core.store.agent(agentId); return asked.role === 'user' || !agent || this.core.isLead(agent); } catch { return true; }
  }

  /** Ends a turn Kansei failed at, wherever it was: nothing of it stays running, waiting or counted. */
  #giveUp(agentId: string, job: Job): void {
    const { live, run, ticket } = job;
    if (!job.unqueued) this.#release(agentId);
    if (ticket !== undefined) {
      this.#taken.delete(ticket);
      const id = 'incoming' in job ? job.incoming.id : 'handoff' in job ? job.handoff.id : '';
      if (this.#tickets.get(id) === ticket) this.#tickets.delete(id);
    }
    if (live) {
      live.ended = true;
      live.steer = undefined;
      // Whatever it still waits for the owner's answer to is withdrawn.
      live.controller.abort();
      for (const part of live.parts) if (part.type === 'prompt' && part.state === 'open') this.#withdraw(part.id);
      for (const [partId, waiting] of this.#waiting) if (waiting.messageId === live.messageId || live.earlier.includes(waiting.messageId)) this.#withdraw(partId);
      if (this.#live.get(agentId) === live) this.#live.delete(agentId);
      for (const offer of live.offers.splice(0)) { live.unread.delete(offer.messageId); offer.resolve(false); }
      const agent = { id: agentId, name: 'The agent' };
      try { for (const id of [...live.unread]) this.#undelivered(this.core.store.agent(agentId) ?? agent, live, id); } catch { /* it stays as it is */ }
    }
    try { if (run) this.core.workspace.endRun(run); } catch { /* the page hears with the next turn */ }
  }

  /** Saves something later that cannot be saved now. */
  #owe(agentId: string, save: () => void): void {
    this.#owed.set(agentId, [...this.#owed.get(agentId) ?? [], save]);
  }

  #saveOwed(agentId: string): void {
    const owed = this.#owed.get(agentId);
    if (!owed) return;
    this.#owed.delete(agentId);
    for (const save of owed) {
      try { save(); } catch { this.#owe(agentId, save); }
    }
  }

  /** Closes a prompt whose turn is over, even when that cannot be saved. */
  #withdraw(partId: string): void {
    const waiting = this.#waiting.get(partId);
    try { this.#settle(partId, 'expired'); } catch { waiting?.resolve(null); }
  }

  /** Says in the chat that a reply could not be shown, even when nothing can be saved, and returns that line. */
  #unshown(agentId: string, cause: unknown, { reply, live, handoff }: Pick<Opened, 'reply' | 'live'> & { handoff?: boolean }, error: string, tellOwner = true): Message | null {
    console.error(`${error.slice(0, -1)}:`, cause instanceof Error ? cause.message : cause);
    const { store, bus } = this.core;
    const ended = { status: 'error' as const, error, ...(live ? { ...this.#saved(live), parts: live.parts } : {}) };
    const gone = () => { try { return !store.agent(agentId); } catch { return false; } };
    let line: Message;
    try {
      const open = reply ? store.message(reply) : null;
      // It was saved after all: something after that failed.
      if (open && open.status !== 'streaming') {
        bus.emit('message.upsert', open);
        this.#tell(agentId);
        return open;
      }
      // The chat was cleared, or the agent removed, meanwhile.
      if (!open && (handoff || gone())) return null;
      line = store.updateMessage((open ?? store.addMessage({ agentId, role: 'agent', status: 'error' })).id, ended)!;
      for (const waiting of store.requeue(agentId)) bus.emit('message.upsert', waiting);
    } catch {
      // Nothing can be saved now: open chats see the line, and an open reply ends in the database when it can.
      if (reply) this.#owe(agentId, () => { if (store.message(reply)?.status === 'streaming') store.updateMessage(reply, ended); });
      let seq = 1;
      try { seq = (store.messages(agentId, 1).at(-1)?.seq ?? 0) + 1; } catch { /* nothing can be read either */ }
      line = {
        id: reply ?? randomUUID(), seq, agentId, role: handoff ? 'session' : 'agent', fromAgentId: null, text: '', attachments: [], activity: [], parts: [],
        commit: null, quote: null, createdAt: new Date().toISOString(), ...ended,
      };
    }
    bus.emit('message.upsert', line);
    this.#tell(agentId);
    try {
      const agent = store.agent(agentId);
      if (agent && tellOwner) this.core.push.replied(agent, line);
    } catch { /* the line in the chat says it */ }
    return line;
  }

  /** Tells every client how the agent is doing now, where a failure to must not stop what comes next. */
  #tell(agentId: string): void {
    try { this.core.announceAgent(agentId); } catch { /* they hear of it with the next change */ }
  }

  /** Connects to each agent's saved session whose runtime stays connected between turns (ACP), so the replies it starts on its own show from the start. */
  attachAll(): void {
    const { core } = this;
    for (const agent of core.store.agents()) {
      const attach = this.adapters[agent.kind]?.attach;
      if (!attach || !agent.sessionId) continue;
      void attach({
        agent, cwd: core.workspace.root, mcpUrl: core.mcpUrl(agent),
        onSession: (sessionId) => { core.store.updateAgent(agent.id, { sessionId }); },
        agentStarted: (sessionId, turn) => this.agentStarted(agent.id, sessionId, turn),
      }).catch(() => {});
    }
  }

  /** The agent's session is over: a runtime that stays connected to it lets go. */
  release(agent: Agent): void {
    this.adapters[agent.kind]?.release?.(agent.id);
  }

  /** The agent's running turn, if a message of the owner's can be sent into it: it answers the owner and its runtime steers. */
  #steerable(agent: Agent, live: Live | undefined): Live | null {
    return live?.incoming && !live.ended && !live.controller.signal.aborted && this.core.steers(agent) ? live : null;
  }

  /**
   * Hands a message (already marked unread) to the running turn: now if the runtime takes input, else as soon as it
   * does. Resolves with whether it took the message; if not, the message is queued again for a turn of its own.
   */
  #offer(agent: Agent, live: Live, message: Message): Promise<boolean> {
    live.unread.add(message.id);
    const deliver = async (steer: Steer) => {
      const files = this.#attachments(message);
      // A runtime that takes text only gives a message with files a turn of its own. That says nothing against the next.
      if (files.length && !live.steerFiles) return false;
      const taken = await (async () => steer(
        this.core.secrets.redact(incomingText(this.core, agent, message)), files, () => this.#read(agent.id, live, message.id, true),
      ))().catch(() => false);
      // Turned down while the runtime said it took input: it is not offered as "Send now" again this turn.
      if (!taken && live.steer === steer && !live.refused) {
        live.refused = true;
        this.core.announceAgent(agent.id);
      }
      return taken;
    };
    const taking = live.steer
      ? deliver(live.steer)
      : new Promise<boolean>((resolve) => live.offers.push({ messageId: message.id, deliver, resolve }));
    return taking.then((taken) => {
      if (!taken) {
        live.unread.delete(message.id);
        if (this.core.store.message(message.id)?.status === 'unread') this.#mark(message.id, 'queued');
      }
      return taken;
    });
  }

  /**
   * A message handed to the running turn that the runtime never said its model read, by the time the turn ended:
   * it says so, and the owner can send it again (`resend`).
   */
  #undelivered(agent: Pick<Agent, 'id' | 'name'>, live: Live, messageId: string): void {
    live.unread.delete(messageId);
    if (this.core.store.message(messageId)?.status !== 'unread') return;
    const why = live.controller.signal.aborted
      ? `Not delivered: ${agent.name} was stopped before it confirmed reading this.`
      : `Not delivered: ${agent.name} ended its turn without confirming it read this.`;
    const saved = this.core.store.updateMessage(messageId, { status: 'error', error: why });
    if (saved) this.core.bus.emit('message.upsert', saved);
  }

  /**
   * Sends again a message of the owner's that was not delivered (see `canResend`). It moves to the end of the chat,
   * as a message sent now would, and waits for a turn of its own: the next, or the one after the turn under way.
   */
  resend(messageId: string): { message: Message; reply: Promise<Message | null> } {
    const { store, bus } = this.core;
    const message = store.message(messageId);
    if (!message) throw new CancelError(404, 'That message no longer exists.');
    const agent = store.agent(message.agentId);
    if (!agent) throw new CancelError(404, 'That agent no longer exists.');
    if (!canResend(message) || agent.kind === 'mcp') throw new CancelError(409, 'Only a message of yours that was not delivered can be sent again.');
    store.moveDown(message.id);
    const sent = store.updateMessage(message.id, { status: this.isBusy(agent.id) ? 'queued' : 'done', error: null })!;
    bus.emit('message.upsert', sent);
    // This attempt starts afresh: what Send now did with the last one no longer counts, and the place that one still
    // holds in the queue, if its turn has not come yet, is given up for the new one.
    this.#sentNow.delete(message.id);
    return { message: sent, reply: this.#enqueue(agent.id, sent) };
  }

  /** Gives a message a new place in the queue, which replaces any older one (see `#tickets`). */
  #place(messageId: string): number {
    const ticket = ++this.#nextTicket;
    this.#tickets.set(messageId, ticket);
    return ticket;
  }

  /** Changes where a sent message stands (queued, or picked up) and tells the chat. */
  #mark(messageId: string, status: MessageStatus): void {
    const saved = this.core.store.updateMessage(messageId, { status });
    if (saved) this.core.bus.emit('message.upsert', saved);
  }

  /**
   * The runtime's model now has a message offered to its running turn in front of it. With `move`, the message goes
   * above the reply in progress: what the agent wrote before reading it stays a reply of its own, and the rest of the
   * turn is a new reply below the message, answering it.
   */
  #read(agentId: string, live: Live, messageId: string, move: boolean): void {
    if (!live.unread.delete(messageId)) return;
    const { store, bus } = this.core;
    if (store.message(messageId)?.status !== 'unread') return;
    this.#mark(messageId, 'done');
    if (!move || this.#live.get(agentId) !== live || live.controller.signal.aborted) return;
    if (live.text.trim() || live.activity.length || live.parts.length) {
      const finished = store.updateMessage(live.messageId, { ...this.#saved(live), status: 'done' });
      if (finished) bus.emit('message.upsert', finished);
      live.earlier.push(live.messageId);
      const next = store.addMessage({ agentId, role: 'agent', status: 'streaming' });
      Object.assign(live, { messageId: next.id, text: '', activity: [], parts: [] });
      bus.emit('message.upsert', next);
    } else {
      // Nothing written yet: the empty reply just moves down.
      const moved = store.moveDown(live.messageId);
      if (moved) bus.emit('message.upsert', moved);
    }
    // What the agent has yet to read stays below the reply.
    for (const waiting of store.requeue(agentId)) bus.emit('message.upsert', waiting);
    this.core.announceAgent(agentId);
  }

  /** A reply's text, steps and parts as they are kept: with saved secrets' values hidden. */
  #saved(live: Live): Pick<Message, 'text' | 'activity' | 'parts'> {
    const redact = (text: string) => this.core.secrets.redact(text);
    return {
      text: redact(live.text.trim()),
      activity: live.activity.map((step) => (step.detail ? { ...step, detail: redact(step.detail) } : step)),
      parts: live.parts,
    };
  }

  #release(agentId: string): void {
    this.#queued.set(agentId, Math.max(0, (this.#queued.get(agentId) ?? 1) - 1));
  }

  #attachments(message: Message | null) {
    const { store, attachments } = this.core;
    return (message?.attachments ?? []).flatMap((attachment) => {
      const stored = store.attachment(attachment.id);
      return stored && !stored.removed ? [{ ...attachment, path: attachments.path(stored) }] : [];
    });
  }

  /** A turn that has nothing to do after all gives up its place in the queue. */
  #skip(agentId: string, job: Job): null {
    this.#release(agentId);
    job.unqueued = true;
    this.core.announceAgent(agentId);
    return null;
  }

  async #turn(agentId: string, job: Job): Promise<Message | null> {
    const { core } = this;
    const { store, bus, workspace, attachments } = core;
    const agent = store.agent(agentId);
    const handoff = 'handoff' in job ? job.handoff : null;
    const started = 'started' in job ? job.started : null;
    this.#saveOwed(agentId);
    // A turn the agent started itself while it was busy goes first, and the message this turn answers below it.
    if (!started) while (await this.#runDeferred(agentId));
    // A queued message the owner sent into the turn before this one needs no turn of its own.
    const incomingId = 'incoming' in job ? job.incoming.id : handoff?.id ?? '';
    // A place in the queue that a Resend has since replaced: the newer one delivers the message, not this.
    const { ticket } = job;
    if (ticket !== undefined) {
      if (this.#tickets.get(incomingId) !== ticket) { this.#taken.delete(ticket); return this.#skip(agentId, job); }
      this.#tickets.delete(incomingId);
    }
    const sentNow = this.#sentNow.get(incomingId);
    if (sentNow) {
      this.#sentNow.delete(incomingId);
      const taken = await sentNow.catch(() => false);
      if (ticket !== undefined) this.#taken.delete(ticket);
      if (taken) return this.#skip(agentId, job);
    }
    // The agent, or the message itself, may have been removed while this turn waited. A message that waited was
    // also moved down the chat meanwhile, so it is read again for where it stands now.
    const askedId = 'handoff' in job ? job.handoff.id : 'incoming' in job ? job.incoming.id : null;
    const asked = askedId ? store.message(askedId) : null;
    if (!agent || (!started && !asked)) return this.#skip(agentId, job);
    const incoming = handoff || started ? null : asked;
    // The agent picks the message up now.
    if (asked?.status === 'queued' || asked?.status === 'unread') this.#mark(asked.id, 'done');

    const reply = handoff ?? ('retrying' in job ? job.retrying : undefined) ?? store.addMessage({ agentId, role: 'agent', status: 'streaming' });
    job.reply = reply.id;
    // Whatever still waits for a turn of its own goes below this reply, so the chat reads in the order things happen.
    for (const waiting of store.requeue(agentId)) bus.emit('message.upsert', waiting);
    const live: Live = {
      controller: new AbortController(), messageId: reply.id, text: '', activity: [], parts: [], incoming, handoff: Boolean(handoff), started: Boolean(started), usage: null,
      steerFiles: true, ended: false, refused: false, offers: [], unread: new Set(), earlier: [],
    };
    job.live = live;
    this.#live.set(agentId, live);
    this.#release(agentId);
    job.unqueued = true;
    bus.emit('message.upsert', reply);
    core.announceAgent(agentId);
    let status: MessageStatus = 'done';
    let error: string | null = null;
    const system = systemPrompt(core, agent);
    const systemHash = createHash('sha256').update(system).digest('hex').slice(0, 16);
    // What it writes is told to the Workspace page when it ends (see writers.ts).
    const turn = workspace.beginRun({ reportsTools: REPORTS_TOOLS.has(agent.kind) });
    job.run = turn;
    // What the runtime writes into the reply, in Kansei's turn or the agent's own.
    const hooks: StartedTurn = {
      signal: live.controller.signal,
      onText: (delta) => { live.text += delta; bus.emit('message.delta', { id: live.messageId, agentId, delta: core.secrets.redact(delta) }); },
      onActivity: (step) => {
        // Kansei notes each look at the Workspace itself, with what was seen.
        if (step.label === LOOK_STEP) return;
        const activity = step.detail ? { ...step, detail: core.secrets.redact(step.detail) } : step;
        live.activity.push(activity);
        bus.emit('message.activity', { id: live.messageId, agentId, activity });
      },
      onTool: (id, writes) => { turn.tool(id, writes); },
      onUsage: (usage) => { live.usage = usage; },
      ask: (request, options) => this.ask(agentId, request, { ...options, signal: options?.signal ?? live.controller.signal }),
      show: (part) => { this.show(agentId, part); },
    };
    try {
      const adapter = this.adapters[agent.kind];
      if (started) await started(hooks);
      else {
        if (!adapter) throw new Error('This kind of agent cannot be run by Kansei.');
        // Whatever Kansei hands the runtime goes on to its model provider, so saved values are hidden in all of it.
        const memory = core.secrets.redactDeep(sessionMemory(core, agent, (handoff ?? incoming)!.seq));
        await adapter({
          ...hooks,
          agent,
          system,
          prompt: incoming ? core.secrets.redact(`${await turnContext(core, agent)}\n\n${incomingText(core, agent, incoming)}`) : HANDOFF_PROMPT,
          attachments: this.#attachments(incoming),
          attachmentsFolder: core.isLead(agent) ? attachments.root : attachments.folder(agent.id),
          history: memory.history,
          notes: memory.notes,
          systemChanged: agent.systemHash !== systemHash,
          cwd: workspace.root,
          mcpUrl: core.mcpUrl(agent),
          tools: toolsFor(core, agent, { fileTools: !editsFilesDirectly(agent) }),
          setSteer: (steer, options) => {
            const before = this.sendNowFor(agent);
            live.steer = steer ?? undefined;
            live.steerFiles = options?.files !== false;
            // Messages sent while the runtime could not take input go in now that it can.
            if (steer) for (const offer of live.offers.splice(0)) void offer.deliver(steer).then(offer.resolve);
            // Whether "Send now" is offered follows the runtime.
            if (this.#live.get(agentId) === live && this.sendNowFor(agent) !== before) core.announceAgent(agentId);
          },
          onSession: (sessionId) => { store.updateAgent(agentId, { sessionId }); },
          agentStarted: (sessionId, own) => this.agentStarted(agentId, sessionId, own),
          agentFirst: async () => {
            if (!this.#deferred.has(agentId)) return false;
            // This turn's prompt has not reached the runtime, so its reply is still empty: it and the message it
            // answers wait, and go below the agent's own reply, as a message that waited for a turn does.
            this.#live.delete(agentId);
            this.#paused.add(agentId);
            try {
              while (await this.#runDeferred(agentId));
            } finally {
              this.#paused.delete(agentId);
              this.#live.set(agentId, live);
            }
            try {
              for (const id of [incoming?.id, live.messageId]) {
                const moved = id ? store.moveDown(id) : null;
                if (moved) bus.emit('message.upsert', moved);
              }
              for (const waiting of store.requeue(agentId)) bus.emit('message.upsert', waiting);
            } catch { /* only the order: the turn goes on */ }
            this.#tell(agentId);
            return true;
          },
        });
      }
      if (live.controller.signal.aborted) status = 'stopped';
    } catch (cause) {
      if (live.controller.signal.aborted) status = 'stopped';
      else { status = 'error'; error = cause instanceof Error ? cause.message : 'The agent failed.'; }
    } finally {
      // The runtime is done with the turn. Kansei still saves it, but nothing more is offered to it: a message sent
      // meanwhile waits for a turn of its own instead of for a way in that will not come.
      live.ended = true;
      live.steer = undefined;
      // Messages still waiting for a way in get turns of their own, which come next.
      for (const offer of live.offers.splice(0)) { live.unread.delete(offer.messageId); offer.resolve(false); }
      // Whatever the runtime took and never said its model read may not have reached it: it is not delivered, and
      // the owner can send it again. It is never counted as read without the runtime saying so.
      for (const id of [...live.unread]) this.#undelivered(agent, live, id);
      // A prompt still open when the turn ends can no longer be answered, in this reply or one the turn finished early.
      for (const part of live.parts) if (part.type === 'prompt' && part.state === 'open') this.#settle(part.id, 'expired', undefined, { agentId, messageId: live.messageId });
      for (const [partId, waiting] of this.#waiting) if (live.earlier.includes(waiting.messageId)) this.#settle(partId, 'expired');
    }

    // Save whatever the turn changed as one version, credited to the agent.
    const subject = incoming?.text.split('\n').find((line) => line.trim())?.trim() || 'Update workspace';
    let commit: Commit | null = null;
    try {
      commit = await workspace.commit(agent.name, subject).catch(() => null);
      await core.backend.sync().catch(() => {});
    } finally {
      // The turn is over once its version is saved and its backend restarted: only then does the page hear of the files
      // it changed (but for any that another running turn may still be writing).
      workspace.endRun(turn);
    }

    this.#live.delete(agentId);
    // A saved secret's value never stays in the chat, even if the agent wrote it out.
    const { text, activity } = this.#saved(live);
    let saved: Message | null;
    if (handoff) {
      // The old session is over whether or not it managed to write its notes. Without them the new session is
      // handed the chat's last messages instead (see sessionMemory), so only whole notes are kept.
      if (status === 'done' && !text) { status = 'error'; error = `${agent.name} wrote no notes.`; }
      core.dropSession(store.agent(agentId) ?? agent);
      saved = store.updateMessage(live.messageId, { text: status === 'done' ? text : '', activity: [], parts: [], status, error, commit: commit?.hash ?? null });
    } else {
      store.updateAgent(agentId, {
        ...(live.usage ? { context: { ...live.usage, at: new Date().toISOString() } } : {}),
        // The session now has these instructions, unless the turn broke off before the runtime read them. A turn the
        // agent started itself was sent none.
        ...(status === 'done' && !started ? { systemHash } : {}),
      });
      if (started && !text && !activity.length && !live.parts.length && !commit && status !== 'error') {
        // The agent's own turn left nothing to read (it only thought, or was stopped first): no empty reply stays.
        store.deleteMessage(live.messageId);
        bus.emit('message.remove', { id: live.messageId, agentId });
        saved = null;
      } else {
        saved = store.updateMessage(live.messageId, { text, activity, parts: live.parts, status, error, commit: commit?.hash ?? null });
      }
    }
    if (saved) bus.emit('message.upsert', saved);
    core.announceAgent(agentId);
    // The owner hears of a reply to their own message, of one the agent started itself (nobody else asked for it), and
    // of whatever the lead writes: its chat is where the other agents report. What an agent answers the lead goes to
    // the lead, not to the owner's phone.
    if (saved && (started || (incoming && (incoming.role === 'user' || core.isLead(agent))))) core.push.replied(agent, saved);
    return saved;
  }

  /** Stops the turn in progress, and one the agent started itself that waits for it. Messages already waiting still run. */
  stop(agentId: string): boolean {
    const live = this.#live.get(agentId);
    const own = this.#deferred.get(agentId);
    for (const waiting of own ?? []) {
      waiting.stopped = true;
      waiting.turn.stop();
    }
    if (!live) return Boolean(own);
    live.controller.abort();
    // A stopping turn takes nothing more: "Send now" goes at once.
    this.core.announceAgent(agentId);
    return true;
  }

  stopAll(): void {
    if (this.#stopped) return; // Kansei may be stopped twice, and its database is closed by the second time.
    this.#stopped = true;
    for (const live of this.#live.values()) live.controller.abort();
    for (const agent of this.core.store.agents()) this.release(agent);
  }
}

/** A prompt's outcome in words, for the agent that asked and for transcripts. */
export function describeOutcome(part: PromptPart): string {
  if (part.kind === 'secret' && part.state === 'answered') return `[The owner saved the secret ${part.secret ?? ''}.]`;
  if (part.state === 'dismissed') return `[The owner dismissed "${part.title}" without answering.]`;
  if (part.state === 'expired') return `[Nobody answered "${part.title}".]`;
  if (part.state === 'open') return `[Waiting for the owner to answer "${part.title}".]`;
  const lines = part.questions.map((question) => {
    const given = part.answers?.[question.id];
    const picked = (given?.options ?? []).map((id) => question.options.find((option) => option.id === id)?.label ?? id);
    const answer = given?.secret ? '(a secret, not shown)' : (part.kind === 'question' ? answerWords(question, given) : [...picked, ...(given?.text?.trim() ? [given.text.trim()] : [])].join(', ')) || '(no answer)';
    return part.questions.length === 1 && question.question === part.title ? answer : `${question.question}: ${answer}`;
  });
  return `[The owner answered "${part.title}": ${lines.join('; ')}]`;
}

/** The owner's answer as a message in their own words, for an external app that asked without waiting. */
export function ownerReply(part: PromptPart): string {
  if (part.state !== 'answered') return `(Dismissed "${part.title}" without answering.)`;
  if (part.kind === 'secret') return `Saved the secret ${part.secret ?? ''}. Get its value with read_secret when you need it.`;
  const answers = part.questions.map((question) => {
    const given = part.answers?.[question.id];
    return { question, answer: given?.secret ? '(a secret, not shown)' : answerWords(question, given) };
  });
  if (part.kind === 'approval') {
    const decision = part.questions[0]?.options.find((option) => part.answers?.[part.questions[0]!.id]?.options.includes(option.id));
    const note = part.answers?.[part.questions[0]?.id ?? '']?.text?.trim();
    return `${decision?.tone === 'danger' ? 'Denied' : 'Approved'}: ${part.title}${note ? `\n\n${note}` : ''}`;
  }
  if (answers.length === 1) return `${part.title}\n${answers[0]!.answer || '(no answer)'}`;
  return `${part.title}\n${answers.map(({ question, answer }) => `- ${question.question} ${answer || '(no answer)'}`).join('\n')}`;
}
