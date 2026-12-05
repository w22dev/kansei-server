import { AlertCircle, RotateCw, X } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RuntimeUsage, UsageReport, UsageWindow } from './api.ts';
import { USAGE_EVENT } from './store.ts';
import { UsageFeed, type UsageView } from './usage-feed.ts';

/**
 * Usage limits of the subscriptions the agents run on (Claude, Codex, Cursor, Antigravity), as each runtime reports
 * them. Each bar shows what is left; the tick shows what would be left if use were spread evenly over the window.
 * Mirrored by `UsageSheet.swift` in the Apple app.
 */

/** What is left of a limit, 0–100. */
export const remaining = (window: UsageWindow) => Math.max(0, Math.min(100, 100 - window.usedPercent));

/** The share of the window still to run, 0–100: where the bar would be if use were spread evenly. Null when unknown. */
export function pace(window: UsageWindow, now = Date.now()): number | null {
  if (!window.resetsAt || !window.minutes) return null;
  const left = (Date.parse(window.resetsAt) - now) / (window.minutes * 60_000);
  return Number.isFinite(left) && left >= 0 && left <= 1 ? left * 100 : null;
}

/** Running out before the window resets, at the rate so far, or nearly out. */
export function behind(window: UsageWindow, now = Date.now()): boolean {
  const left = remaining(window);
  const even = pace(window, now);
  return left <= 5 || (even !== null && left < even - 15);
}

/** When a limit starts over: "11h 39m", "2d 14h", "Nov 29", "now". */
export function resetText(window: UsageWindow, now = Date.now()): string | null {
  if (!window.resetsAt) return null;
  const at = Date.parse(window.resetsAt);
  if (window.resetsDay) return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const minutes = Math.round((at - now) / 60_000);
  if (minutes <= 0) return 'now';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** How long ago the limits were read: "checked just now", "checked 12 min ago", "checked 3 h ago", "checked 2 days ago". */
export function checkedText(checkedAt: string, now = Date.now()): string | null {
  const at = Date.parse(checkedAt);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'checked just now';
  if (minutes < 60) return `checked ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `checked ${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `checked ${days} day${days === 1 ? '' : 's'} ago`;
}

const percent = (value: number) => `${Math.round(value)}%`;

function Limit({ window, now }: { window: UsageWindow; now: number }) {
  const left = remaining(window);
  const even = pace(window, now);
  const low = behind(window, now);
  const reset = resetText(window, now);
  return (
    <div className={`usage-row${low ? ' low' : ''}`}>
      <span className="usage-label" title={window.label}>{window.label}</span>
      <span className="usage-bar" role="img" aria-label={`${percent(left)} left${even !== null ? `, ${percent(even)} of the time left` : ''}`}>
        <i style={{ width: `${left}%` }} />
        {even !== null && <b style={{ left: `${even}%` }} />}
      </span>
      <span className="usage-left">{percent(left)}</span>
      <span className="usage-reset" title={window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : undefined}>{reset && `↻ ${reset}`}</span>
    </div>
  );
}

export function Runtime({ usage, now }: { usage: RuntimeUsage; now: number }) {
  const checked = usage.off ? null : checkedText(usage.checkedAt, now);
  return (
    <section className="usage-runtime" data-runtime={usage.runtime}>
      <header>
        <i className="usage-swatch" aria-hidden="true" />
        <h3>{usage.name}</h3>
        {usage.plan && <span className="usage-plan">{usage.plan}</span>}
        {usage.freeResets ? <span className="usage-resets">↻ {usage.freeResets} free reset{usage.freeResets === 1 ? '' : 's'}</span> : null}
      </header>
      {usage.windows.map((window) => <Limit key={window.id} window={window} now={now} />)}
      {usage.off && <p className="meta usage-off">{usage.off}</p>}
      {usage.error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{usage.error}</span></div>}
      {checked && <p className="usage-checked" title={new Date(usage.checkedAt).toLocaleString()}>{checked}</p>}
    </section>
  );
}

/** The dialog under its header. Mirrored by `content` in `UsageSheet.swift`. */
export function UsageBody({ view: { report, loading, error }, now }: { view: UsageView; now: number }) {
  const none = !report?.runtimes.length;
  // The answer comes at once, so with nothing saved yet the first readings are still on their way.
  const waiting = none && (loading || !!report?.refreshing);
  return (
    <div className="usage-body">
      {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      {waiting && <p className="meta">Asking each agent’s runtime for its limits…</p>}
      {report && none && !waiting && (
        <p className="meta">None of your agents runs on a subscription whose limits Kansei can read. It reads them for Claude Code, Codex, Cursor and Antigravity.</p>
      )}
      {report && !none && (
        <>
          <div className="usage-grid">{report.runtimes.map((usage) => <Runtime key={usage.runtime} usage={usage} now={now} />)}</div>
          <p className="meta">Bars show what is left. The tick shows where you would be if you used it evenly until it resets.</p>
        </>
      )}
    </div>
  );
}

export function UsageDialog(props: { onClose(): void }) {
  const [feed] = useState(() => new UsageFeed());
  const view = useSyncExternalStore(feed.subscribe, feed.snapshot, feed.snapshot);
  const [now, setNow] = useState(Date.now());

  // The server answers with the readings on hand at once and reads old ones anew in the background; the newer ones
  // arrive as `usage` events. Antigravity is read only for this and for Refresh, so nothing else may ask this way.
  useEffect(() => {
    const changed = (event: Event) => feed.heard((event as CustomEvent<UsageReport>).detail);
    window.addEventListener(USAGE_EVENT, changed);
    void feed.load('open');
    return () => window.removeEventListener(USAGE_EVENT, changed);
  }, [feed]);
  // The countdowns keep moving while the dialog is open.
  useEffect(() => { setNow(Date.now()); }, [view.report]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  const busy = view.loading || !!view.report?.refreshing;

  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="modal usage" role="dialog" aria-modal="true" aria-label="Usage limits">
        <header className="modal-header">
          <div><h2>Usage limits</h2></div>
          {/* Not disabled by `refreshing`: if the event that ends it is lost, Refresh is the way out. */}
          <button type="button" className="icon-button" aria-label="Refresh" title="Refresh" disabled={view.loading} onClick={() => void feed.load('refresh')}>
            <RotateCw size={15} className={busy ? 'spin' : undefined} />
          </button>
          <button type="button" className="icon-button" aria-label="Close" onClick={props.onClose}><X size={16} /></button>
        </header>
        <UsageBody view={view} now={now} />
      </div>
    </div>
  );
}
