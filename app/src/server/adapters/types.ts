import type { PromptOutcome, PromptRequest } from '../runs.ts';
import type { Activity, Agent, Attachment, Part } from '../types.ts';
import type { ToolWrites } from '../writers.ts';

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  inputSchema: Record<string, unknown>;
}

export interface ToolSet {
  definitions: ToolDefinition[];
  /**
   * Runs a tool. Always resolves: failures come back as `isError` text the model can read.
   * `content` is set when the result is more than text (an image or a file), as MCP content blocks.
   */
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; content?: unknown[] }>;
}

export interface ChatTurn { role: 'user' | 'assistant'; content: string }

/** A file attached to this turn's message, with where it is on disk. */
export interface RunAttachment extends Attachment { path: string }

/**
 * Offers input to this runtime's current turn. False leaves delivery to Kansei's queue.
 * A runtime that takes it calls `read` once its model has the input in front of it, which is often a step later:
 * most runtimes hold it until the tool call under way ends. If it never says before the turn ends, the input counts as
 * not delivered, and the owner is offered to send it again.
 */
export type Steer = (text: string, attachments: RunAttachment[], read: () => void) => boolean | Promise<boolean>;

export interface RunInput {
  agent: Agent;
  /** Standing instructions: who the agent is and how the workspace works. */
  system: string;
  /** This turn's message, with any per-turn context in front. */
  prompt: string;
  /** Files attached to this turn's message. The prompt already lists them by path. */
  attachments: RunAttachment[];
  /** The folder of attachments this agent may read: its own chat's, or every chat's for the lead. */
  attachmentsFolder: string;
  /**
   * Earlier turns of this chat since its current session began, for runtimes that do not keep their own session
   * and for the first turn of a new one.
   */
  history: ChatTurn[];
  /** The handoff notes the previous session wrote for this one, or "" when there are none. Read with `history`. */
  notes: string;
  /** The standing instructions differ from the ones the saved session last received. A runtime that resumes a session without sending them again should send them now. */
  systemChanged: boolean;
  /** The workspace folder. CLI agents run inside it. */
  cwd: string;
  /** This agent's Kansei MCP endpoint. */
  mcpUrl: string;
  tools: ToolSet;
  signal: AbortSignal;
  /**
   * Offers a way into the running turn (`Steer`) while the runtime takes input, and withdraws it (null) when it no
   * longer does. A runtime calls it only while a message sent now would really reach the turn: Kansei shows "Send now"
   * from it. `files: false` says the runtime takes text only, so a message with files waits for a turn of its own.
   */
  setSteer?(steer: Steer | null, options?: { files?: boolean }): void;
  onText(delta: string): void;
  onActivity(activity: Activity): void;
  /**
   * A tool call that may write files started (with what it may write), or with null, ended. Runtimes in
   * `REPORTS_TOOLS` (runs.ts) report every one, so Kansei can tell which turn wrote a Workspace file.
   */
  onTool?(id: string, writes: ToolWrites | null): void;
  /** Called when the runtime reports a session that later turns can resume. Null forgets it. */
  onSession(sessionId: string | null): void;
  /** Called when the runtime reports how much of its context the session now uses. `window` is the model's limit, if it says. */
  onUsage(usage: { used: number; window: number | null }): void;
  /**
   * Shows the owner a prompt in the chat (a runtime asking permission, or a question) and waits for the answer.
   * Resolves with null when it is dismissed, the turn is stopped, or nobody answers in time; `signal` withdraws it.
   */
  ask(request: PromptRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PromptOutcome>;
  /** Adds a card, code or media to the reply. */
  show(part: Part): void;
  /**
   * For a runtime that stays connected between Kansei's turns: the agent started a turn of its own in session
   * `sessionId` (a background job it was told about finished, a cron job, a webhook), and its reply should become a
   * message in the chat. Kansei runs it as a turn of the agent's queue: next, ahead of any message still waiting for
   * a turn. "gone" means the session is no longer the agent's current one, or the agent is gone; "failed", that Kansei
   * could not take it (as `drop`).
   */
  agentStarted?(sessionId: string, turn: OwnTurn): 'started' | 'gone' | 'failed';
  /**
   * Runs the turn the agent started itself (`agentStarted`) that is waiting, before this turn's prompt goes to the
   * runtime: its reply is shown as a message of its own, above this one. Resolves with whether there was one.
   */
  agentFirst?(): Promise<boolean>;
}

/** What a turn the agent started itself writes into: a reply in its chat, like any other, which nobody asked for. */
export type StartedTurn = Pick<RunInput, 'signal' | 'onText' | 'onActivity' | 'onTool' | 'onUsage' | 'ask' | 'show'>;

/** A turn the agent started itself, waiting for its reply to open. Kansei calls `run` or `drop`, once. */
export interface OwnTurn {
  /** Its reply is open: write into it with these hooks. The turn lasts until this settles. */
  run(turn: StartedTurn): Promise<void>;
  /** The owner pressed Stop before then: whatever the agent waits for is cancelled. `run` still comes, already aborted. */
  stop(): void;
  /** Its reply could not be opened, and the chat says so: whatever the agent waits for is cancelled, and the rest of it let go. */
  drop(): void;
}

/** What a runtime needs to connect to an agent's saved session without running a turn. */
export type AttachInput = Pick<RunInput, 'agent' | 'cwd' | 'mcpUrl' | 'onSession' | 'agentStarted'>;

/**
 * Runs one turn. Resolves when the reply is complete; rejects with a readable message on failure.
 * A runtime that stays connected between turns (ACP) also says how to connect without a turn (`attach`, at start)
 * and how to let go of an agent's connection (`release`: its session ended, or Kansei stops).
 */
export type Adapter = ((input: RunInput) => Promise<void>) & {
  attach?(input: AttachInput): Promise<void>;
  release?(agentId: string): void;
};
