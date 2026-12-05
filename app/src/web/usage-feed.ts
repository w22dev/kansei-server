import { api, type UsageReport } from './api.ts';

/** What the usage dialog shows. */
export interface UsageView { report: UsageReport | null; loading: boolean; error: string | null }

/**
 * The usage dialog's reports, from its own questions (`load`) and the `usage` events it is handed (`heard`). Each report
 * is a full picture, and an answer can be overtaken by an event on its way here, so an older one is dropped, whichever
 * way it came: from the same start of the server (`boot`), one with a lower number; from another, one of the start
 * before this one, or the answer to a question asked before this start was heard of. Anything else from another start
 * is a restarted server's, and shown. Mirrored by `showUsage` in `KanseiStore.swift`.
 */
export class UsageFeed {
  view: UsageView = { report: null, loading: true, error: null };
  #listeners = new Set<() => void>();
  #loads = 0;
  /** The start of the server before the one on screen. */
  #before: string | null = null;

  constructor(readonly ask: (why: 'open' | 'refresh') => Promise<UsageReport> = api.usage) {}

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  snapshot = (): UsageView => this.view;

  heard = (report: UsageReport): void => {
    const shown = this.view.report;
    if (shown && report.boot === shown.boot ? report.seq < shown.seq : report.boot === this.#before) return;
    if (shown && report.boot !== shown.boot) this.#before = shown.boot;
    this.#set({ report });
  };

  async load(why: 'open' | 'refresh'): Promise<void> {
    this.#loads += 1;
    this.#set({ loading: true, error: null });
    const asked = this.view.report?.boot;
    try {
      const answer = await this.ask(why);
      const boot = this.view.report?.boot;
      // Overtaken by a restart: what came from the new start of the server stays.
      if (boot === asked || answer.boot === boot) this.heard(answer);
    } catch (cause) { this.#set({ error: cause instanceof Error ? cause.message : 'Could not read the usage limits.' }); }
    this.#loads -= 1;
    this.#set({ loading: this.#loads > 0 });
  }

  #set(change: Partial<UsageView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.#listeners) listener();
  }
}
