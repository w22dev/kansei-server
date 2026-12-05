import { ArrowUpCircle, Crown, Gauge, History, PanelLeftClose, PanelLeftOpen, Plus, RotateCw, ScrollText, Server, Settings, Settings2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Panes } from './App.tsx';
import { CONTEXT_FULL, contextFill, effortLabel, KIND_LABEL, type AgentState, type AppInfo, type PublicAgent, type UpdateInfo } from './api.ts';
import type { Panel } from './Workspace.tsx';
import orbit from './orbit.svg';
import { updateNotice } from './update-notice.ts';

/** What the dot shows. "unread" is the browser's own idea: a finished reply the owner has not opened yet. */
type DotState = AgentState | 'unread';

const DOT_LABEL: Record<DotState, string> = {
  idle: 'Idle',
  working: 'Working',
  asking: 'Waiting for decision',
  waiting: 'Message waiting to be picked up',
  error: 'Last reply failed',
  unread: 'New reply',
};

/** What an agent's dot shows in this browser. */
export const dotState = (agent: PublicAgent, unread: Record<string, boolean>): DotState => (agent.state === 'idle' && unread[agent.id] ? 'unread' : agent.state);

/** What is happening with an agent, in words, or null when it is idle. */
export function activity(dot: DotState): string | null {
  if (dot === 'working') return 'Working…';
  if (dot === 'asking') return 'Waiting for decision';
  if (dot === 'waiting') return 'Message waiting';
  if (dot === 'error') return 'Last reply failed';
  return null;
}

/** What an agent runs on, in a few words: runtime, model and effort ("Hermes · claude-opus-5-5 · High"), the API's
 * model and host, the program, or the app that connected. `compact` (the agent list, which shows the runtime beside
 * the name) leaves out the runtime and a model's provider ("Anthropic · claude-opus-5-5" is claude-opus-5-5). */
export function runsOnText(agent: PublicAgent, compact = false): string {
  const { harness, model, effort, app, detail } = agent.runsOn;
  if (agent.kind === 'claude-code' || agent.kind === 'codex' || agent.kind === 'acp') {
    const shownModel = model && compact ? model.split(' · ').pop() : model;
    return [!compact && harness, shownModel ?? 'Default model', effort && effortLabel(effort)].filter(Boolean).join(' · ');
  }
  if (agent.kind === 'openai') return [model ?? 'No model chosen', detail].filter(Boolean).join(' · ');
  if (agent.kind === 'command') return detail ?? KIND_LABEL.command;
  return app ?? KIND_LABEL.mcp;
}

/** The tag beside the agent's name: its runtime ("Hermes"), program, "API" or "MCP". */
export const harnessTag = (agent: PublicAgent): string | null => agent.runsOn.harness ?? null;

/** A session close to its limit, in words, or null while there is room. */
export function sessionFull(agent: PublicAgent): string | null {
  const fill = contextFill(agent.context);
  return fill !== null && fill >= CONTEXT_FULL ? `Session ${Math.round(fill * 100)}% full` : null;
}

/** Second line under the name: what is happening, a session that is nearly full, or else what it runs on, if the owner
 * has that shown (`showRunsOn`). Null when there is nothing to say. */
const subtitle = (agent: PublicAgent, dot: DotState, showRunsOn: boolean): string | null => activity(dot) ?? sessionFull(agent) ?? (showRunsOn ? runsOnText(agent, true) : null);

/** What the palette shows after an agent's name: whether it leads, and what is happening or else what it runs on. */
export const paletteDetail = (agent: PublicAgent, dot: DotState, lead: boolean, showRunsOn: boolean): string =>
  [lead && 'Lead', activity(dot) ?? (showRunsOn && runsOnText(agent))].filter(Boolean).join(' · ');

/** A small status mark: a dot when idle, a spinning ring while working, a bouncing accent dot while it waits for the owner's decision, a pulsing ring while a message waits, a red diamond on failure. */
export function StatusDot({ state }: { state: DotState }) {
  return <span className={`status-dot ${state}`} role="img" aria-label={DOT_LABEL[state]} title={DOT_LABEL[state]} />;
}

/** How far a mouse moves before a press on a row becomes a drag, and how long a finger holds still first. */
const DRAG_SLOP = 4;
const HOLD_MS = 350;
const HOLD_SLOP = 8;

interface Drag { id: string; from: number; to: number; dy: number; shift: number }

/**
 * Reordering the agent list by dragging a row: a mouse drags once it moves a few pixels, a finger after holding still
 * (moving sooner scrolls the list instead). The other rows slide aside to show where it lands; letting go calls
 * `onReorder` with the new order, and the click that ends a drag does not open the agent.
 */
function useReorder(ids: string[], onReorder: (ids: string[]) => void) {
  const listRef = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const press = useRef<{ id: string; pointerId: number; x: number; y: number; touch: boolean; armed: boolean; timer?: ReturnType<typeof setTimeout>; rows?: DOMRect[]; from?: number } | null>(null);
  const swallowClick = useRef(false);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;

  // A finger dragging a row must not scroll the list (or the page) under it. React's touch handlers are passive.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const block = (event: TouchEvent) => { if (press.current?.armed) event.preventDefault(); };
    list.addEventListener('touchmove', block, { passive: false });
    return () => list.removeEventListener('touchmove', block);
  }, []);

  const end = () => {
    if (press.current?.timer) clearTimeout(press.current.timer);
    press.current = null;
    setDrag(null);
  };

  const begin = (row: HTMLElement) => {
    const current = press.current;
    const list = listRef.current;
    if (!current || !list) return;
    const rows = [...list.children].map((child) => child.getBoundingClientRect());
    const from = ids.indexOf(current.id);
    if (from < 0) return;
    current.armed = true;
    current.rows = rows;
    current.from = from;
    try { row.setPointerCapture(current.pointerId); } catch { /* the pointer is already gone */ }
    const gap = rows.length > 1 ? rows[1]!.top - rows[0]!.bottom : 0;
    setDrag({ id: current.id, from, to: from, dy: 0, shift: rows[from]!.height + gap });
    if (current.touch) navigator.vibrate?.(10);
  };

  const rowProps = (id: string) => ({
    onPointerDown: (event: React.PointerEvent<HTMLLIElement>) => {
      if (event.button !== 0 || ids.length < 2 || (event.target as HTMLElement).closest('.agent-settings')) return;
      const row = event.currentTarget;
      const touch = event.pointerType !== 'mouse';
      press.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, touch, armed: false };
      if (touch) press.current.timer = setTimeout(() => begin(row), HOLD_MS);
    },
    onPointerMove: (event: React.PointerEvent<HTMLLIElement>) => {
      const current = press.current;
      if (!current || current.pointerId !== event.pointerId) return;
      if (!current.armed) {
        const moved = Math.hypot(event.clientX - current.x, event.clientY - current.y);
        if (current.touch) { if (moved > HOLD_SLOP) end(); return; }
        if (moved < DRAG_SLOP) return;
        begin(event.currentTarget);
        if (!press.current?.armed) return;
      }
      const rows = current.rows!;
      const from = current.from!;
      // The row stays within the list, where it can land.
      const dy = Math.min(Math.max(event.clientY - current.y, rows[0]!.top - rows[from]!.top), rows.at(-1)!.bottom - rows[from]!.bottom);
      const centre = rows[from]!.top + rows[from]!.height / 2 + dy;
      const to = rows.reduce((count, rect, index) => (index !== from && rect.top + rect.height / 2 < centre ? count + 1 : count), 0);
      setDrag((previous) => (previous ? { ...previous, dy, to } : previous));
    },
    onPointerUp: (event: React.PointerEvent<HTMLLIElement>) => {
      if (press.current?.pointerId !== event.pointerId) return;
      const finished = press.current.armed ? dragRef.current : null;
      end();
      if (!finished) return;
      swallowClick.current = true;
      setTimeout(() => { swallowClick.current = false; }, 0);
      if (finished.to === finished.from) return;
      const next = ids.filter((other) => other !== finished.id);
      next.splice(finished.to, 0, finished.id);
      onReorder(next);
    },
    onPointerCancel: end,
    onLostPointerCapture: (event: React.PointerEvent<HTMLLIElement>) => { if (press.current?.armed && press.current.pointerId === event.pointerId) end(); },
    onClickCapture: (event: React.MouseEvent) => { if (swallowClick.current) { event.preventDefault(); event.stopPropagation(); } },
    onContextMenu: (event: React.MouseEvent) => { if (press.current?.touch) event.preventDefault(); },
  });

  /** Where a row is drawn while another is dragged: the dragged one under the pointer, the rows it passed moved aside. */
  const rowStyle = (id: string, index: number): React.CSSProperties | undefined => {
    if (!drag) return undefined;
    if (id === drag.id) return { transform: `translateY(${drag.dy}px)` };
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return { transform: `translateY(${-drag.shift}px)` };
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return { transform: `translateY(${drag.shift}px)` };
    return undefined;
  };

  // Escape puts the row back where it was.
  useEffect(() => {
    if (!drag) return;
    const cancel = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); end(); } };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [drag !== null]);

  return { listRef, drag, rowProps, rowStyle };
}

export function AgentRail(props: {
  agents: PublicAgent[]; leadAgentId: string | null; selectedId: string | null; unread: Record<string, boolean>;
  /** Whether rows show each agent's provider and model (Settings → Appearance). */
  showRunsOn: boolean;
  onSelect(id: string): void; onReorder(ids: string[]): void; onConnect(): void; onEdit(agent: PublicAgent): void; onSettings(): void; onUsage(): void; onClose(): void;
  workspace: AppInfo['workspace']; panel: Panel; onPanel(panel: Panel): void; onReload(): void;
  /** What a wide window shows; null on a narrow one, where nothing can be hidden. */
  panes: Panes | null; onHideChat(hidden: boolean): void;
  update: UpdateInfo | null; serverMachine: string; serverAddress: string; dismissedUpdate: string | null; onOpenUpdates(): void; onDismissUpdate(version: string): void;
  /** A press on the list's edge, which drags it wider or narrower. */
  onResize(event: React.PointerEvent): void;
}) {
  const { panel, panes } = props;
  const reorder = useReorder(props.agents.map((agent) => agent.id), props.onReorder);
  /** The agent list and chat are hidden: a slim strip keeps the way back, the Workspace's controls and Settings. */
  const slim = panes === 'workspace';
  const backend = props.workspace.backend.state;
  const backendLabel = `Backend ${backend === 'running' ? 'running' : backend === 'starting' ? 'starting' : 'stopped'}`;
  const reload = (
    <button type="button" className="icon-button reload" title="Reload the workspace" aria-label="Reload the workspace" onClick={props.onReload}>
      <RotateCw size={15} />
    </button>
  );
  // With a backend, its icon (a server with its state's dot, the state on hover) is the way to the logs.
  const logs = backend === 'none'
    ? <button type="button" className={`icon-button${panel === 'logs' ? ' active' : ''}`} title="Logs" aria-label="Logs" aria-pressed={panel === 'logs'} onClick={() => props.onPanel(panel === 'logs' ? null : 'logs')}><ScrollText size={15} /></button>
    : (
      <button
        type="button" className={`icon-button backend ${backend}${panel === 'logs' ? ' active' : ''}`} title={backendLabel}
        aria-label={`${backendLabel}. Logs`} aria-pressed={panel === 'logs'} onClick={() => props.onPanel(panel === 'logs' ? null : 'logs')}
      >
        <Server size={15} />
      </button>
    );
  const history = <button type="button" className={`icon-button${panel === 'history' ? ' active' : ''}`} title="Version history" aria-label="Version history" aria-pressed={panel === 'history'} onClick={() => props.onPanel(panel === 'history' ? null : 'history')}><History size={15} /></button>;
  const waiting = slim && props.agents.some((agent) => agent.state === 'asking' || props.unread[agent.id]);
  const update = updateNotice(props.update, props.serverMachine, props.serverAddress, props.dismissedUpdate);

  // The rail's foot is the same in the full rail and the slim strip, so hiding the agents and chat leaves the button
  // that did it and Settings where they were. The strip stacks the Workspace's controls upward
  // from that button and drops the words.
  const foot = (
    <>
      <div className="workspace-tools" role="toolbar" aria-label="Workspace" aria-orientation={slim ? 'vertical' : undefined}>
        {slim && (
          <button
            type="button" className={`icon-button show-agents${waiting ? ' unread' : ''}`} title="Show the agents and chat"
            aria-label={`Show the agents and chat${waiting ? ' (an agent is waiting)' : ''}`} onClick={() => props.onHideChat(false)}
          >
            <PanelLeftOpen size={15} />
          </button>
        )}
        {panes && !slim && (
          <button type="button" className="icon-button" title="Hide the agents and chat" aria-label="Hide the agents and chat" onClick={() => props.onHideChat(true)}>
            <PanelLeftClose size={15} />
          </button>
        )}
        {reload}{logs}{history}
      </div>
      {update && (
        <div className="update-pill">
          <button type="button" className="update-pill-action" onClick={props.onOpenUpdates} title={update.help} aria-label={`Update: ${update.help}`}>
            <ArrowUpCircle size={14} />
            {/* Last part first: the line is laid out from its end, so the version always has its room (styles.css). */}
            <span className="update-pill-text">
              <span className="update-pill-version">v{update.version}</span>
              <span className="update-pill-name">{update.name}</span>
              <span>Update</span>
            </span>
          </button>
          {!slim && (
            <button type="button" className="icon-button update-pill-dismiss" aria-label="Dismiss update notice" onClick={() => props.onDismissUpdate(update.version)}>
              <X size={13} />
            </button>
          )}
        </div>
      )}
      <div className="rail-footer">
        {/* The strip keeps it, unseen, for its height: Settings stays as far from the window's foot. */}
        <button type="button" className="connect" title="Add an agent" aria-label="Add an agent" onClick={props.onConnect}>
          {/* A narrow list says only "+ Agent", so the usage and Settings buttons keep their room. */}
          <Plus size={15} /> <span className="connect-long">Add agent</span><span className="connect-short">Agent</span>
        </button>
        {/* Usage limits, for a screen with no keyboard for ⌘U. The slim strip has no room for it. */}
        <button type="button" className="icon-button rail-settings rail-usage" title="Usage limits" aria-label="Usage limits" onClick={props.onUsage}>
          <Gauge size={16} />
        </button>
        <button type="button" className="icon-button rail-settings" title="Settings" aria-label="Settings" onClick={props.onSettings}>
          <Settings size={16} />
        </button>
      </div>
    </>
  );

  if (slim) return <nav className="rail slim" id="agents" aria-label="Agents">{foot}</nav>;

  return (
    <nav className="rail" id="agents" aria-label="Agents">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true" style={{ maskImage: `url("${orbit}")`, WebkitMaskImage: `url("${orbit}")` }} />
        <span>Kansei</span>
        {/* Narrow windows show this list as a drawer over the chat. */}
        <button type="button" className="icon-button rail-close" aria-label="Close the agent list" onClick={props.onClose}><X size={18} /></button>
      </div>
      <div className="rail-label">Agents</div>
      <ul className={`agent-list${reorder.drag ? ' reordering' : ''}`} ref={reorder.listRef}>
        {props.agents.map((agent, index) => {
          const lead = agent.id === props.leadAgentId;
          const dot = dotState(agent, props.unread);
          const sub = subtitle(agent, dot, props.showRunsOn);
          const runsOn = agent.kind === 'claude-code' || agent.kind === 'codex' ? runsOnText(agent) : `${KIND_LABEL[agent.kind]} · ${runsOnText(agent)}`;
          return (
            <li
              key={agent.id} className={`agent-row${reorder.drag?.id === agent.id ? ' dragging' : ''}`}
              style={reorder.rowStyle(agent.id, index)} {...reorder.rowProps(agent.id)}
            >
              <button
                type="button" className={`agent-item${agent.id === props.selectedId ? ' selected' : ''}`}
                aria-current={agent.id === props.selectedId ? 'true' : undefined} onClick={() => props.onSelect(agent.id)}
              >
                <span className="agent-mark"><StatusDot state={dot} /></span>
                <span className="agent-text">
                  <span className="agent-name">
                    <span>{agent.name}</span>
                    {lead && <Crown size={12} className="lead-mark" aria-label="Lead agent" />}
                    {props.showRunsOn && harnessTag(agent) && <span className="agent-harness">{harnessTag(agent)}</span>}
                  </span>
                  {sub && <span className="agent-sub" title={props.showRunsOn ? runsOn : undefined}>{sub}</span>}
                </span>
              </button>
              <button type="button" className="icon-button agent-settings" title={`${agent.name} settings`} aria-label={`${agent.name} settings`} onClick={() => props.onEdit(agent)}>
                <Settings2 size={15} />
              </button>
            </li>
          );
        })}
      </ul>
      {/* The Workspace's controls sit here rather than over the page, where they would cover what agents build. */}
      <div className="rail-label">Workspace</div>
      {foot}
      {/* A wide window's list is as wide as its edge is dragged. */}
      {panes && <div className="rail-resize" onPointerDown={props.onResize} role="separator" aria-orientation="vertical" aria-label="Resize the agent list" />}
    </nav>
  );
}
