/**
 * Which agent turn wrote a Workspace file. Nothing on the system says so (agents write with their own tools, mostly
 * shell commands), so it is worked out from when the file changed and which tools were running then (see `writersOf`).
 */

/** What a tool call an agent's runtime reports may write. A tool that cannot write (reading, searching) is not reported. */
export interface ToolWrites {
  /** Files it says it writes (full, or relative to the Workspace). */
  paths?: string[];
  /** It may write any file (a shell command). */
  any?: boolean;
  /** It carries on after the runtime says it ended (a command left in the background): until the turn ends. */
  background?: boolean;
  /** The runtime reports it only now that it has ended. */
  past?: boolean;
}

/** A tool call reported a moment after it began to write still counts as running then. */
const REPORT_LAG_MS = 500;

interface ToolSpan { from: number; to: number | null; paths: string[]; any: boolean; background: boolean }

/** `path` and `other` are the same file, or one is a folder holding the other. */
export const overlaps = (path: string, other: string) => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`);

/** One agent turn, as far as its writing goes. */
export class Turn {
  readonly from = Date.now();
  to: number | null = null;
  #spans: ToolSpan[] = [];
  #open = new Map<string, ToolSpan>();
  /** Every file a tool of this turn said it writes. */
  #named = new Set<string>();
  #reported = this.from;

  /**
   * `reportsTools`: its runtime says when each tool starts and ends. Any other turn may be writing from start to end.
   * `root` is the Workspace folder.
   */
  constructor(readonly root: string, readonly reportsTools: boolean) {}

  get running(): boolean { return this.to === null; }

  /** The runtime says tool call `id` has started (with what it may write), or with null, ended. */
  tool(id: string, writes: ToolWrites | null): void {
    const now = Date.now();
    const open = this.#open.get(id);
    if (!writes) {
      if (open && !open.background) { open.to = now; this.#open.delete(id); }
      this.#reported = now;
      return;
    }
    const paths = (writes.paths ?? []).map((path) => this.#relative(path)).filter((path) => path !== null);
    for (const path of paths) this.#named.add(path);
    if (open) {
      // The same call reported again, with more known about it.
      open.paths.push(...paths);
      open.any ||= writes.any === true;
      open.background ||= writes.background === true;
    } else {
      const span: ToolSpan = { from: writes.past ? this.#reported : now, to: null, paths, any: writes.any === true, background: writes.background === true };
      this.#spans.push(span);
      this.#open.set(id, span);
    }
    this.#reported = now;
    if (writes.past) this.tool(id, null);
  }

  end(): void { this.to ??= Date.now(); }

  /** A tool of this turn has said it writes `path`. */
  names(path: string): boolean {
    for (const named of this.#named) if (overlaps(path, named)) return true;
    return false;
  }

  /** Whether this turn ran at some time from `from` to `to`. */
  ranBetween(from: number, to: number): boolean { return this.from <= to && (this.to === null || from <= this.to); }

  /** Whether a tool that named `path`, or that may write any file, ran at some time from `from` to `to`. */
  couldWrite(path: string, from: number, to: number): boolean {
    return !this.reportsTools || this.#spans.some((span) => span.from - REPORT_LAG_MS <= to && (span.to === null || from <= span.to)
      && (span.any || span.paths.some((named) => overlaps(path, named))));
  }

  /** Forgets tool calls that ended before `at`. */
  forget(at: number): void { this.#spans = this.#spans.filter((span) => span.to === null || span.to >= at); }

  /** A path in the Workspace as the Workspace names it, or null for a file outside it. */
  #relative(path: string): string | null {
    const clean = path.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!clean.startsWith('/')) return clean && !clean.startsWith('../') ? clean : null;
    return clean.startsWith(`${this.root}/`) ? clean.slice(this.root.length + 1) : null;
  }
}

/**
 * The turns, of `turns`, that may have made a change to `path` at `at`, or at some time from `from` to `at`:
 *
 * 1. those with a tool running that said it writes this file, or that may write any file (a shell command);
 * 2. with none, every turn that was running.
 *
 * A tool that named the file does not rule out a shell command running at the same time: both may have written it. When it cannot tell, it names more turns rather than fewer: a file is then held longer, never shown too soon.
 */
export function writersOf(path: string, at: number, turns: Turn[], from = at): Turn[] {
  const ran = turns.filter((turn) => turn.ranBetween(from, at));
  const able = ran.filter((turn) => turn.couldWrite(path, from, at));
  return able.length ? able : ran;
}

/** Whether a shell command may leave something running after it returns (a lone `&`, or said so in the tool's input). */
export function leavesRunning(input: Record<string, unknown>): boolean {
  if (input.run_in_background === true || input.background === true || input.is_background === true) return true;
  const command = Array.isArray(input.command) ? input.command.join(' ') : input.command;
  return typeof command === 'string' && /(^|[^&>|<])&(?![&>])|\b(nohup|setsid|disown)\b/.test(command);
}
