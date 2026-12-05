import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { agentEnv } from './adapters/env.ts';
import { killTree } from './adapters/util.ts';
import { parseCommand } from './command-line.ts';
import type { Bus } from './events.ts';
import type { Agent, RuntimeUsage, UsageReport, UsageRuntime, UsageWindow } from './types.ts';

/**
 * Usage limits of the subscriptions agents run on, read from each runtime's own CLI, the way its own `/usage` screen
 * reads them: Claude Code's `get_usage` control request, Codex's app server, Antigravity's `agy -p /usage`, and
 * Cursor's `/usage` screen. Kansei never reads a runtime's login to ask the providers itself.
 *
 * Cursor's terms ban reading its service by automated means, so its screen is read only once the owner turns that on
 * (`cursorUsage` in the settings). Until then Kansei does not start Cursor for its limits at all.
 */

const NAMES: Record<UsageRuntime, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', antigravity: 'Antigravity' };
/** What Cursor's card says while its reading is off. */
export const CURSOR_OFF = 'Reading Cursor’s limits is off. To turn it on, open Settings → Usage limits and switch on “Read Cursor usage (opens Cursor’s /usage screen)”.';
/** A reading this recent is shown without asking the runtime anew; an older one is shown while it is read again. */
const FRESH = 2 * 60_000;
/** While the owner uses Kansei, readings older than this are taken again in the background (see `warm`). */
const WARM = 5 * 60_000;
/**
 * Runtimes read only while the owner looks at the usage limits (the dialog opens, or they press Refresh in it), never
 * in the background: the owner's call for Antigravity, 2026-12-02. An open asks again only after `open`, a refresh only
 * after `refresh`, counted from the last try, so a failing CLI is not started over and over either.
 */
const ON_DEMAND: Partial<Record<UsageRuntime, { open: number; refresh: number }>> = { antigravity: { open: 5 * 60_000, refresh: 60_000 } };
/** Even a refresh reuses a reading this recent: each one starts a CLI. */
const MIN_REFRESH = 10_000;
const TIMEOUT = 25_000;
const SESSION = 300;
const WEEK = 7 * 24 * 60;

/** The subscription an agent runs on, if Kansei can read its limits. */
export function usageRuntimeOf(agent: Pick<Agent, 'kind' | 'config'>): UsageRuntime | null {
  if (agent.kind === 'claude-code') return 'claude';
  if (agent.kind === 'codex') return 'codex';
  if (agent.kind !== 'acp' && agent.kind !== 'command') return null;
  const program = basename(parseCommand(agent.config.command ?? '').program ?? '');
  if (program === 'cursor-agent') return 'cursor';
  if (program === 'agy') return 'antigravity';
  return null;
}

const clamp = (percent: number) => Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
const iso = (value: unknown): string | null => {
  const date = typeof value === 'number' ? new Date(value * 1000) : typeof value === 'string' ? new Date(value) : null;
  // Antigravity sends the epoch for a window that has not started.
  return date && Number.isFinite(date.getTime()) && date.getTime() > 86_400_000 ? date.toISOString() : null;
};
/** A window's name from its length: "Session" for the five hours, "Weekly" for the week. */
const durationLabel = (minutes: number | null | undefined) =>
  minutes === SESSION ? 'Session' : minutes === WEEK ? 'Weekly' : minutes === 1440 ? 'Daily' : minutes ? `${Math.round(minutes / 60)}-hour` : 'Limit';
const words = (text: string) => text.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

/** Waits for `work`, but no longer than the timeout; `stop` ends whatever it started. */
async function bounded<T>(name: string, work: Promise<T>, stop: () => void): Promise<T> {
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} did not answer within ${TIMEOUT / 1000} seconds.`)), TIMEOUT); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); stop(); }
}

/** Starts a program that speaks JSON lines, sends it `requests`, and hands each line it prints to `pick` until that returns something. */
async function exchange<T>(
  name: string, cmd: string[], cwd: string, requests: unknown[], pick: (message: Record<string, unknown>) => T | undefined, env = agentEnv(cmd[0]!),
): Promise<T> {
  if (!Bun.which(cmd[0]!)) throw new Error(`${name} is not installed on this Mac.`);
  const proc = Bun.spawn(cmd, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stdin = proc.stdin as import('bun').FileSink;
  for (const request of requests) stdin.write(`${JSON.stringify(request)}\n`);
  await stdin.flush();
  const read = async (): Promise<T> => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        const found = pick(message);
        if (found !== undefined) return found;
      }
    }
    const stderr = (await new Response(proc.stderr as ReadableStream<Uint8Array>).text()).trim();
    throw new Error(stderr.split('\n').slice(-2).join(' ').slice(0, 300) || `${name} stopped before answering.`);
  };
  return bounded(name, read(), () => { try { stdin.end(); } catch { /* closed */ } void killTree(proc.pid, 'TERM'); });
}

type Reading = Omit<RuntimeUsage, 'runtime' | 'name' | 'checkedAt' | 'error'>;

interface ClaudeLimit { kind?: string; percent?: number; resets_at?: string | null; scope?: { model?: { display_name?: string | null } | null; surface?: { display_name?: string | null } | null } | null }
interface ClaudeRateLimits {
  five_hour?: { utilization?: number; resets_at?: string | null } | null;
  seven_day?: { utilization?: number; resets_at?: string | null } | null;
  model_scoped?: { display_name?: string; utilization?: number; resets_at?: string | null }[] | null;
  limits?: ClaudeLimit[] | null;
  spend?: { enabled?: boolean; percent?: number } | null;
  cedar_ember?: { eligible?: boolean; grants?: { resets_left?: number; usable_now?: boolean; paused?: boolean }[] } | null;
}
interface ClaudeUsage { subscription_type?: string; rate_limits_available?: boolean; rate_limits?: ClaudeRateLimits | null }

/** Claude Code's answer to `get_usage`, as windows. Percentages there are already 0–100. */
export function claudeWindows(limits: ClaudeRateLimits): UsageWindow[] {
  const windows: UsageWindow[] = [];
  if (limits.limits?.length) {
    limits.limits.forEach((limit, index) => {
      if (typeof limit.percent !== 'number') return;
      const scope = limit.scope?.model?.display_name ?? limit.scope?.surface?.display_name;
      const [label, minutes] = limit.kind === 'session' ? ['Session', SESSION]
        : limit.kind === 'weekly_all' ? ['Weekly', WEEK]
        : scope ? [`${scope} only`, limit.kind?.startsWith('weekly') ? WEEK : null]
        : [words(limit.kind ?? 'Limit'), limit.kind?.startsWith('weekly') ? WEEK : null];
      windows.push({ id: `${limit.kind ?? 'limit'}-${index}`, label, usedPercent: clamp(limit.percent), resetsAt: iso(limit.resets_at), minutes });
    });
  } else {
    // Older Claude Code: the two main windows and any model's own.
    for (const [id, label, minutes] of [['five_hour', 'Session', SESSION], ['seven_day', 'Weekly', WEEK]] as const) {
      const window = limits[id];
      if (typeof window?.utilization === 'number') windows.push({ id, label, usedPercent: clamp(window.utilization), resetsAt: iso(window.resets_at), minutes });
    }
    for (const scoped of limits.model_scoped ?? []) {
      if (typeof scoped.utilization !== 'number' || !scoped.display_name) continue;
      windows.push({ id: `scoped-${scoped.display_name}`, label: `${scoped.display_name} only`, usedPercent: clamp(scoped.utilization), resetsAt: iso(scoped.resets_at), minutes: WEEK });
    }
  }
  if (limits.spend?.enabled && typeof limits.spend.percent === 'number') {
    windows.push({ id: 'spend', label: 'Extra usage', usedPercent: clamp(limits.spend.percent), resetsAt: null, minutes: null });
  }
  return windows;
}

async function readClaude(cwd: string): Promise<Reading> {
  let plan: string | null = null;
  // A token made with `claude setup-token` runs agents but cannot read the plan's limits, so this check leaves it out
  // and Claude Code uses its own sign-in.
  const { CLAUDE_CODE_OAUTH_TOKEN: token, ...env } = agentEnv('claude');
  const usage = await exchange<ClaudeUsage>(
    'Claude Code',
    ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'],
    cwd,
    [
      { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } },
      { type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } },
    ],
    (message) => {
      if (message.type !== 'control_response') return undefined;
      const response = message.response as { request_id?: string; subtype?: string; error?: string; response?: Record<string, unknown> };
      if (response.subtype !== 'success') throw new Error(response.error ?? 'Claude Code could not read its usage.');
      if (response.request_id === 'init') {
        const account = (response.response?.account ?? {}) as { subscriptionType?: string };
        if (account.subscriptionType) plan = account.subscriptionType.replace(/^Claude\s+/i, '');
        return undefined;
      }
      return response.request_id === 'usage' ? (response.response ?? {}) as ClaudeUsage : undefined;
    },
    env,
  );
  if (!usage.rate_limits_available || !usage.rate_limits) {
    throw new Error(token
      ? 'Claude Code’s own sign-in is needed to read its limits (a CLAUDE_CODE_OAUTH_TOKEN cannot). Run `claude` in a terminal and sign in.'
      : 'Claude Code reports no usage limits for this account. Is it signed in with a subscription?');
  }
  const ember = usage.rate_limits.cedar_ember;
  const resets = ember?.eligible ? (ember.grants ?? []).filter((grant) => grant.usable_now && !grant.paused).reduce((sum, grant) => sum + (grant.resets_left ?? 0), 0) : null;
  return {
    plan: plan ?? (usage.subscription_type ? words(usage.subscription_type) : null),
    freeResets: resets || null,
    windows: claudeWindows(usage.rate_limits),
  };
}

interface CodexWindow { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }
interface CodexLimit { limitId?: string; limitName?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null; planType?: string | null }
interface CodexRateLimits { rateLimits?: CodexLimit; rateLimitsByLimitId?: Record<string, CodexLimit> | null; rateLimitResetCredits?: { availableCount?: number } | null }

const CODEX_PLANS: Record<string, string> = { prolite: 'Pro Lite', pro: 'Pro', plus: 'Plus', free: 'Free', go: 'Go', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };

/** Codex's `account/rateLimits/read` answer, as windows: each limit's primary and secondary window. */
export function codexWindows(answer: CodexRateLimits): UsageWindow[] {
  const limits = Object.values(answer.rateLimitsByLimitId ?? {});
  if (!limits.length && answer.rateLimits) limits.push(answer.rateLimits);
  const windows: UsageWindow[] = [];
  for (const limit of limits) {
    const main = !limit.limitId || limit.limitId === 'codex';
    for (const [slot, window] of [['primary', limit.primary], ['secondary', limit.secondary]] as const) {
      if (typeof window?.usedPercent !== 'number') continue;
      const minutes = window.windowDurationMins ?? null;
      const label = durationLabel(minutes);
      windows.push({
        id: `${limit.limitId ?? 'codex'}-${slot}`,
        label: main ? label : `${limit.limitName ?? words(limit.limitId!)} ${label.toLowerCase()}`,
        usedPercent: clamp(window.usedPercent), resetsAt: iso(window.resetsAt), minutes,
      });
    }
  }
  // The five hours before the week.
  return windows.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
}

async function readCodex(cwd: string): Promise<Reading> {
  const answers: Record<number, Record<string, unknown>> = {};
  await exchange('Codex', ['codex', 'app-server'], cwd, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'kansei', version: '0.1' } } },
    { jsonrpc: '2.0', method: 'initialized' },
    { jsonrpc: '2.0', id: 2, method: 'account/read', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'account/rateLimits/read', params: {} },
  ], (message) => {
    if (typeof message.id !== 'number') return undefined;
    const error = message.error as { message?: string } | undefined;
    if (error) throw new Error(error.message ?? 'Codex could not read its usage.');
    answers[message.id] = (message.result ?? {}) as Record<string, unknown>;
    return answers[2] && answers[3] ? true : undefined;
  });
  const account = answers[2]!.account as { planType?: string } | null | undefined;
  if (!account && answers[2]!.requiresOpenaiAuth !== false) throw new Error('Codex is not signed in. Run `codex login` in a terminal.');
  const limits = answers[3] as CodexRateLimits;
  const planType = account?.planType ?? limits.rateLimits?.planType ?? null;
  return {
    plan: planType ? CODEX_PLANS[planType] ?? words(planType) : null,
    freeResets: limits.rateLimitResetCredits?.availableCount || null,
    windows: codexWindows(limits),
  };
}

interface AgyBucket { id?: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string }
interface AgyUsage { status?: string; response?: string; command?: { name?: string; data?: { groups?: { name?: string; buckets?: AgyBucket[] }[] } } }

/** `agy -p /usage --output-format json`, as windows. Antigravity reports what remains. */
export function antigravityWindows(answer: AgyUsage): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const group of answer.command?.data?.groups ?? []) {
    const start = windows.length;
    const family = (group.name ?? '').replace(/\s+models$/i, '').replace(/\s+and\s+/i, ' & ').trim();
    for (const bucket of group.buckets ?? []) {
      if (typeof bucket.remaining_fraction !== 'number') continue;
      const minutes = bucket.window === '5h' ? SESSION : bucket.window === 'weekly' ? WEEK : null;
      const span = minutes === SESSION ? '5-hour' : minutes === WEEK ? 'weekly' : bucket.name ?? 'limit';
      windows.push({
        id: bucket.id ?? `${family}-${span}`, label: family ? `${family} ${span}` : words(span),
        usedPercent: clamp((1 - bucket.remaining_fraction) * 100), resetsAt: iso(bucket.reset_time), minutes,
      });
    }
    // Within each group, the five hours before the week.
    windows.splice(start, Infinity, ...windows.slice(start).sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity)));
  }
  return windows;
}

async function readAntigravity(cwd: string): Promise<Reading> {
  if (!Bun.which('agy')) throw new Error('Antigravity (agy) is not installed on this Mac.');
  const proc = Bun.spawn(['agy', '-p', '/usage', '--output-format', 'json'], { cwd, env: agentEnv('agy'), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const output = await bounded('Antigravity', Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]), () => void killTree(proc.pid, 'TERM'));
  let answer: AgyUsage;
  try { answer = JSON.parse(output[0]) as AgyUsage; } catch { throw new Error(output[1].trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'Antigravity did not report its usage.'); }
  const windows = antigravityWindows(answer);
  if (!windows.length) throw new Error(answer.response?.trim().slice(0, 300) || 'Antigravity reports no usage limits. Is it signed in?');
  return { plan: null, freeResets: null, windows };
}

/** The text a terminal program drew, without colours, cursor moves or carriage returns. */
const plainText = (text: string) => text.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]|\r/g, '');

/** Cursor's `/usage` screen, as windows. It names the reset day ("Resets Nov 29") but not the time. */
export function cursorWindows(screen: string, now = new Date()): Reading {
  const text = screen.slice(screen.lastIndexOf('Usage •'));
  const header = text.match(/^Usage •\s*(.*?)(?:\s{2,}Resets\s+([A-Z][a-z]{2,8}\s+\d{1,2}))?\s*$/m);
  let resetsAt: string | null = null;
  if (header?.[2]) {
    const day = new Date(`${header[2]} ${now.getFullYear()}`);
    // Late in December, a reset in January is next year's.
    if (day.getTime() < now.getTime() - 86_400_000) day.setFullYear(day.getFullYear() + 1);
    if (Number.isFinite(day.getTime())) resetsAt = day.toISOString();
  }
  const windows: UsageWindow[] = [];
  for (const row of text.matchAll(/^\s*([A-Za-z][\w -]*?)\s{2,}(\d+(?:\.\d+)?)% used/gm)) {
    const label = row[1]!.trim();
    windows.push({
      id: label.toLowerCase(), label, usedPercent: clamp(Number(row[2])),
      // A billing month.
      resetsAt, ...(resetsAt ? { resetsDay: true } : {}), minutes: resetsAt ? 30 * 1440 : null,
    });
  }
  return { plan: header?.[1]?.trim() || null, freeResets: null, windows };
}

/**
 * Cursor shows its usage only in its interactive screen, so Kansei opens it in a pseudo-terminal, types `/usage`,
 * reads the screen and closes it. `--trust` only skips the question about trusting Kansei's own empty folder.
 */
async function readCursor(cwd: string, signal: AbortSignal): Promise<Reading> {
  signal.throwIfAborted();
  if (!Bun.which('cursor-agent')) throw new Error('Cursor (cursor-agent) is not installed on this Mac.');
  let screen = '';
  const decoder = new TextDecoder();
  const proc = Bun.spawn(['cursor-agent', '--trust'], {
    cwd, env: agentEnv('cursor-agent'),
    terminal: { cols: 120, rows: 50, data(_terminal, chunk) { screen = (screen + decoder.decode(chunk, { stream: true })).slice(-200_000); } },
  });
  const terminal = proc.terminal!;
  // The owner turned the reading off: Cursor closes at once, whatever it was showing.
  signal.addEventListener('abort', () => void killTree(proc.pid, 'KILL'), { once: true });
  const shows = async (pattern: RegExp, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      signal.throwIfAborted();
      if (pattern.test(plainText(screen))) return true;
      if (proc.exitCode !== null) return false;
      await Bun.sleep(100);
    }
    return false;
  };
  const work = async (): Promise<Reading> => {
    if (!(await shows(/→|Plan, search|Log in|login/i, 15_000))) throw new Error('Cursor did not start.');
    if (/not (logged|signed) in|cursor-agent login|agent login/i.test(plainText(screen))) throw new Error('Cursor is not signed in. Run `cursor-agent login` in a terminal.');
    terminal.write('/usage');
    await shows(/Show plan and on-demand usage/, 3000);
    signal.throwIfAborted();
    // Enter, as the kitty keyboard protocol Cursor turns on writes it.
    terminal.write('\x1b[13u');
    if (!(await shows(/Usage •[\s\S]*Esc to close/, 15_000))) throw new Error('Cursor did not show its usage.');
    const reading = cursorWindows(plainText(screen));
    if (!reading.windows.length) throw new Error('Cursor showed no usage limits for this account.');
    return reading;
  };
  return bounded('Cursor', work(), () => { void killTree(proc.pid, 'KILL'); try { terminal.close(); } catch { /* closed */ } });
}

const READERS: Record<UsageRuntime, (cwd: string, signal: AbortSignal) => Promise<Reading>> = { claude: readClaude, codex: readCodex, cursor: readCursor, antigravity: readAntigravity };

/** Who asks: anything at all, the usage dialog opening, or the owner pressing Refresh in it. */
export type UsageAsk = 'look' | 'open' | 'refresh';
/** A reading as `last.json` keeps it, with when the runtime was last asked (later than `checkedAt` if that failed). */
type SavedUsage = RuntimeUsage & { triedAt?: string };

/** Reads and remembers usage limits; one reading per runtime at a time. */
export class Usage {
  #cache = new Map<UsageRuntime, { at: number; value: RuntimeUsage }>();
  #pending = new Map<UsageRuntime, { result: Promise<RuntimeUsage>; stop: AbortController }>();
  #cursor: boolean;
  /** This start of the server, and the number of its last report. */
  readonly #boot = crypto.randomUUID();
  #seq = 0;
  readonly #cwd: string;
  readonly #file: string;

  /**
   * `home` is Kansei's data folder: the CLIs start in an empty folder inside it, and the last readings are kept there
   * so a restarted server still has something to show. `bus` hears each new reading as a `usage` event. `cursor` is
   * whether the owner lets Kansei read Cursor's limits.
   */
  constructor(home: string, readonly agents: () => Agent[], readonly readers = READERS, readonly bus?: Bus, cursor = false) {
    this.#cursor = cursor;
    this.#cwd = join(home, 'usage');
    this.#file = join(this.#cwd, 'last.json');
    try {
      const saved = JSON.parse(readFileSync(this.#file, 'utf8')) as SavedUsage[];
      for (const { triedAt, ...value } of saved) {
        const at = Date.parse(triedAt ?? value.checkedAt);
        if (NAMES[value.runtime] && Number.isFinite(at)) this.#cache.set(value.runtime, { at, value });
      }
    } catch { /* none yet, or unreadable: read anew */ }
    if (!cursor) this.#forgetCursor();
  }

  /** The owner turned Cursor's reading on or off. Off stops one being taken and drops the last one. */
  allowCursor(on: boolean): void {
    if (on === this.#cursor) return;
    this.#cursor = on;
    if (on && this.runtimes().includes('cursor')) void this.#read('cursor', 0);
    if (!on) {
      this.#pending.get('cursor')?.stop.abort();
      this.#pending.delete('cursor');
      this.#forgetCursor();
      this.bus?.emit('usage', this.#known());
    }
  }

  #forgetCursor(): void {
    if (this.#cache.delete('cursor')) this.#save();
  }

  /** The card of a runtime Kansei may not read, or null when it may. */
  #off(runtime: UsageRuntime): RuntimeUsage | null {
    if (runtime !== 'cursor' || this.#cursor) return null;
    return { runtime, name: NAMES[runtime], plan: null, freeResets: null, windows: [], error: null, off: CURSOR_OFF, checkedAt: new Date().toISOString() };
  }

  /** The runtimes connected agents use, in the order of the agent list. */
  runtimes(): UsageRuntime[] {
    return [...new Set(this.agents().map(usageRuntimeOf).filter((runtime): runtime is UsageRuntime => runtime !== null))];
  }

  /**
   * Every connected runtime's limits. The readings on hand come back at once, without waiting for any runtime; what is
   * missing or older than a couple of minutes is read in the background, and a `usage` event brings each as it is done.
   * Only a refresh waits, for all but the very newest to be read anew. A runtime in `ON_DEMAND` is read only for an open or a
   * refresh; a look gets its saved reading, if there is one.
   */
  async report(ask: UsageAsk = 'look'): Promise<UsageReport> {
    const reads = this.runtimes().map((runtime) => {
      const rule = ON_DEMAND[runtime];
      if (rule && ask === 'look') return undefined;
      return this.#read(runtime, ask === 'refresh' ? rule?.refresh ?? MIN_REFRESH : rule?.open ?? FRESH);
    });
    if (ask === 'refresh') await Promise.all(reads);
    // Taken last, so a report never holds a reading older than one already sent.
    return this.#known();
  }

  /**
   * The owner is using Kansei: reads anew what is older than a few minutes, so the limits are ready when asked for.
   * Not the runtimes in `ON_DEMAND`.
   */
  warm(): void {
    for (const runtime of this.runtimes()) if (!ON_DEMAND[runtime]) void this.#read(runtime, WARM);
  }

  /** The readings on hand, without asking any runtime, as the newest report. */
  #known(): UsageReport {
    const runtimes = this.runtimes().map((runtime) => this.#off(runtime) ?? this.#cache.get(runtime)?.value).filter((value): value is RuntimeUsage => !!value);
    return { boot: this.#boot, seq: ++this.#seq, runtimes, refreshing: this.#refreshing() };
  }

  #refreshing(): boolean {
    const runtimes = new Set(this.runtimes());
    return [...this.#pending.keys()].some((runtime) => runtimes.has(runtime));
  }

  /** A reading no older than `maxAge`: the one on hand, the one being taken, or a new one. */
  #read(runtime: UsageRuntime, maxAge: number): Promise<RuntimeUsage> {
    const off = this.#off(runtime);
    if (off) return Promise.resolve(off);
    const cached = this.#cache.get(runtime);
    // Either way from now: after the clock was set back, a reading from "later" must not count as new until then.
    if (cached && Math.abs(Date.now() - cached.at) < maxAge) return Promise.resolve(cached.value);
    const pending = this.#pending.get(runtime);
    if (pending) return pending.result;
    const stop = new AbortController();
    const result = (async (): Promise<RuntimeUsage> => {
      const base = { runtime, name: NAMES[runtime], checkedAt: new Date().toISOString() };
      try {
        mkdirSync(this.#cwd, { recursive: true });
        return { ...base, ...await this.readers[runtime](this.#cwd, stop.signal), error: null };
      } catch (error) {
        // Keep showing the last limits read, with what went wrong this time.
        const message = error instanceof Error ? error.message : 'Could not read the usage limits.';
        return cached ? { ...cached.value, error: message } : { ...base, plan: null, freeResets: null, windows: [], error: message };
      }
    })().then((value) => {
      // Turned off meanwhile: this reading is dropped, and whoever waited for it hears how things stand now.
      if (stop.signal.aborted) return this.#read(runtime, maxAge);
      this.#cache.set(runtime, { at: Date.now(), value });
      this.#pending.delete(runtime);
      this.#save();
      this.bus?.emit('usage', this.#known());
      return value;
    });
    this.#pending.set(runtime, { result, stop });
    this.bus?.emit('usage', this.#known());
    return result;
  }

  #save(): void {
    try {
      mkdirSync(this.#cwd, { recursive: true });
      writeFileSync(this.#file, JSON.stringify([...this.#cache.values()].map(({ at, value }): SavedUsage => ({ ...value, triedAt: new Date(at).toISOString() }))));
    } catch { /* only a convenience after a restart */ }
  }
}
