import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { customThemeCss } from '../server/themes.ts';
import { resolveShortcuts, SHORTCUT_ACTIONS } from '../shortcuts.ts';
import { AgentDialog } from './AgentDialog.tsx';
import { AgentRail, dotState, paletteDetail, sessionFull } from './AgentRail.tsx';
import { Chat } from './Chat.tsx';
import { useShortcuts } from './keys.ts';
import { FileEnvContext } from './Markdown.tsx';
import { Palette, type Command } from './Palette.tsx';
import { SessionDialog } from './SessionDialog.tsx';
import { SettingsDialog, useSettingsSaver, type SettingsTab } from './SettingsDialog.tsx';
import { DISMISSED_UPDATE_KEY } from './update-notice.ts';
import { setFavicon } from './favicon.ts';
import type { Notice } from '../server/types.ts';
import { closeQuestions, showBrowserNotification } from './notifications.ts';
import { NOTIFY_EVENT, useKansei } from './store.ts';
import { TopBar, type View } from './TopBar.tsx';
import { UsageDialog } from './UsageDialog.tsx';
import { WorkspacePane, type Panel } from './Workspace.tsx';
import { api, BACKGROUND_PANES, paneShowsEffects, type PublicAgent, type Settings } from './api.ts';
import { useMedia } from './viewport.ts';

/** The window background and, for each pane that shows them, its effects, as CSS variables and data attributes on the shell. */
function windowLook(settings: Settings) {
  const style: Record<string, string> = {
    '--agents-font-scale': String(settings.fontSizes.agents / 100),
    '--chat-font-scale': String(settings.fontSizes.chat / 100),
  };
  const attributes: Record<string, string> = {};
  if (settings.background) {
    style['--window-image'] = `url("${api.backgroundUrl(settings.background)}")`;
    attributes['data-backdrop'] = '';
  }
  for (const pane of BACKGROUND_PANES) {
    if (!paneShowsEffects(settings, pane)) continue;
    const { opacity, blur, glass, tint } = settings.panes[pane];
    Object.assign(style, { [`--${pane}-opacity`]: opacity + '%', [`--${pane}-blur`]: blur + 'px', [`--${pane}-glass`]: glass ? '1' : '0' });
    if (tint) style[`--${pane}-tint`] = tint;
    attributes[`data-${pane}-look`] = '';
  }
  return { style, attributes };
}

const WIDTH_KEY = 'kansei.chatWidth';
const RAIL_KEY = 'kansei.railWidth';
const savedWidth = (key: string, fallback: number) => {
  try { return Number(localStorage.getItem(key)) || fallback; } catch { return fallback; }
};
/** The lines between the panes, and how far each can be dragged: the agent list's edge and the chat's. */
const DRAGS = { rail: { pane: '.rail', min: 180, max: 360 }, chat: { pane: '.chat', min: 300, max: 720 } } as const;
const savedDismissedUpdate = () => {
  try { return localStorage.getItem(DISMISSED_UPDATE_KEY); } catch { return null; }
};
/** Below this width only one of the chat and the Workspace shows (see styles.css). */
const NARROW = '(max-width: 900px)';
const narrow = () => window.matchMedia(NARROW).matches;
/** A choice this browser remembers between visits. */
function useSavedFlag(key: string) {
  const [value, setValue] = useState(() => { try { return localStorage.getItem(key) === '1'; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem(key, value ? '1' : '0'); } catch { /* private mode */ } }, [key, value]);
  return [value, setValue] as const;
}
/**
 * What a wide window shows: everything, the Workspace alone (the agent list and chat are one set, hidden together),
 * or the agent list and chat alone, with the chat centred in the room the Workspace leaves.
 */
export type Panes = 'both' | 'workspace' | 'chat';
/** Puts the cursor in the message box, once the chat has drawn. */
const focusMessage = () => requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus());
const actionLabel = (id: string) => SHORTCUT_ACTIONS.find((action) => action.id === id)?.label ?? id;

export function App() {
  const { state, dispatch, select, refresh, loadEarlier, loadSince } = useKansei();
  // Settings' saves belong to the page, not to the dialog: one on its way is still on its way when Settings opens again.
  const settingsSaves = useSettingsSaver((settings) => dispatch({ type: 'settings', settings }));
  // What the page shows: its settings with any pane slider's value not yet saved over them.
  const settings = settingsSaves.saver.shown(state.settings);
  /** Settings is open, at this tab: General when it is opened plainly, which nothing opens directly. */
  const [settingsOpen, setSettingsOpen] = useState<false | SettingsTab>(false);
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(savedDismissedUpdate);
  const dismissUpdate = (version: string) => {
    setDismissedUpdate(version);
    try { localStorage.setItem(DISMISSED_UPDATE_KEY, version); } catch { /* private mode */ }
  };
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [dialog, setDialog] = useState<{ agent: PublicAgent | null } | null>(null);
  /** The agent whose session dialog is open. */
  const [sessionFor, setSessionFor] = useState<string | null>(null);
  /** Goes up each time the owner asks to search the open chat. */
  const [searchRequests, setSearchRequests] = useState(0);
  const [chatWidth, setChatWidth] = useState(() => savedWidth(WIDTH_KEY, 400));
  const [railWidth, setRailWidth] = useState(() => savedWidth(RAIL_KEY, 208));
  /** The line being dragged, if any. */
  const [dragging, setDragging] = useState<keyof typeof DRAGS | null>(null);
  /** On a narrow window only one of the two panes fits. */
  const [narrowView, setNarrowView] = useState<View>('chat');
  /** On a narrow window the agent list is a drawer over the panes. */
  const [railOpen, setRailOpen] = useState(false);
  /** A version to show in the history panel, set by clicking a "Workspace updated" chip in the chat. */
  const [focusCommit, setFocusCommit] = useState<{ hash: string; at: number } | null>(null);
  /** The Workspace's side panel and reload count: its controls are in the agent list, so both are kept here. */
  const [panel, setPanel] = useState<Panel>(null);
  const [reloads, setReloads] = useState(0);
  const shell = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  /** Hiding panes is for wide windows; a narrow one already shows one pane at a time. */
  const isNarrow = useMedia(NARROW);
  const [chatHidden, setChatHidden] = useSavedFlag('kansei.chatHidden');
  const [workspaceHidden, setWorkspaceHidden] = useSavedFlag('kansei.workspaceHidden');
  const panes: Panes = isNarrow ? 'both' : chatHidden ? 'workspace' : workspaceHidden ? 'chat' : 'both';
  /** Hides or brings back the agent list and chat. Hiding one side brings back the other. */
  const hideChat = (hidden: boolean) => { setChatHidden(hidden); if (hidden) setWorkspaceHidden(false); };
  const hideWorkspace = (hidden: boolean) => { setWorkspaceHidden(hidden); if (hidden) setChatHidden(false); };
  /** Brings the chat or the Workspace into view: the one showing on a narrow window, and out of hiding on a wide one. */
  const show = (view: View) => {
    setNarrowView(view);
    if (view === 'chat') setChatHidden(false);
    else if (panes === 'chat') setWorkspaceHidden(false);
  };

  const selected = state.agents.find((agent) => agent.id === state.selectedId) ?? null;

  /** Drags a line between panes: the pane on its left gets as wide as the pointer is from that pane's left edge. */
  const startDrag = useCallback((line: keyof typeof DRAGS, event: React.PointerEvent) => {
    event.preventDefault();
    setDragging(line);
    const { pane, min, max } = DRAGS[line];
    const left = shell.current?.querySelector(pane)?.getBoundingClientRect().left ?? 0;
    const setWidth = line === 'rail' ? setRailWidth : setChatWidth;
    const move = (moveEvent: PointerEvent) => setWidth(Math.max(min, Math.min(moveEvent.clientX - left, max)));
    const up = () => {
      setDragging(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }, []);
  useEffect(() => {
    if (!railOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setRailOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [railOpen]);
  useEffect(() => { try { localStorage.setItem(WIDTH_KEY, String(chatWidth)); } catch { /* private mode */ } }, [chatWidth]);
  useEffect(() => { try { localStorage.setItem(RAIL_KEY, String(railWidth)); } catch { /* private mode */ } }, [railWidth]);
  // The theme and appearance are stored by the server; this browser keeps a copy only to paint them before the server answers.
  const { theme, appearance, customTheme, customPalette, uiFont, fontSizes, wrapCode } = settings;
  const look = windowLook(settings);
  const fileEnv = useMemo(() => ({ local: state.local, previews: state.filePreviews === true, platform: state.platform }), [state.local, state.filePreviews, state.platform]);
  const loaded = state.status === 'ready';
  const customCss = useMemo(() => customThemeCss(customPalette), [customPalette]);
  useEffect(() => {
    if (!loaded) return;
    document.documentElement.dataset.theme = theme;
    void setFavicon(theme, customPalette);
    try { localStorage.setItem('kansei.theme', theme === 'custom' ? customTheme.base : theme); } catch { /* private mode */ }
  }, [theme, customTheme.base, customPalette, loaded]);
  useEffect(() => {
    if (!loaded) return;
    document.documentElement.dataset.appearance = appearance;
    try { localStorage.setItem('kansei.appearance', appearance); } catch { /* private mode */ }
  }, [appearance, loaded]);
  useEffect(() => {
    if (!loaded) return;
    document.documentElement.dataset.uiFont = uiFont;
    try { localStorage.setItem('kansei.uiFont', uiFont); } catch { /* private mode */ }
  }, [uiFont, loaded]);
  useEffect(() => {
    if (!loaded) return;
    document.documentElement.dataset.wrapCode = String(wrapCode);
  }, [wrapCode, loaded]);
  useEffect(() => {
    if (!loaded) return;
    for (const pane of ['agents', 'chat'] as const) {
      document.documentElement.style.setProperty(`--${pane}-font-scale`, String(fontSizes[pane] / 100));
    }
    try { localStorage.setItem('kansei.fontSizes', JSON.stringify(fontSizes)); } catch { /* private mode */ }
  }, [fontSizes.agents, fontSizes.chat, loaded]);

  const shortcuts = resolveShortcuts(settings.shortcuts);
  const openWorkspacePanel = (next: 'history' | 'logs') => { setPanel((current) => (current === next ? null : next)); show('workspace'); };
  const goToAgent = (agent: PublicAgent | undefined) => {
    if (!agent) return false;
    select(agent.id);
    show('chat');
    setRailOpen(false);
    if (!narrow()) focusMessage();
    return true;
  };
  /** Runs a shortcut's action. False when there is nothing to do, so the keys keep their usual meaning. */
  const runAction = (action: string): boolean => {
    const agents = state.agents;
    const index = agents.findIndex((agent) => agent.id === state.selectedId);
    const slot = action.match(/^agent(\d+)$/);
    if (slot) return goToAgent(agents[Number(slot[1]) - 1]);
    switch (action) {
      case 'palette': setPaletteOpen(true); return true;
      case 'settings': setRailOpen(false); setSettingsOpen('general'); return true;
      case 'connect': setRailOpen(false); setDialog({ agent: null }); return true;
      case 'usage': setRailOpen(false); setUsageOpen((open) => !open); return true;
      case 'focusMessage': if (!selected) return false; show('chat'); setRailOpen(false); focusMessage(); return true;
      case 'nextAgent': return agents.length > 1 && goToAgent(agents[(index + 1) % agents.length]);
      case 'previousAgent': return agents.length > 1 && goToAgent(agents[(index - 1 + agents.length) % agents.length]);
      case 'agentSettings': if (!selected) return false; setRailOpen(false); setDialog({ agent: selected }); return true;
      case 'stop': if (!selected?.busy) return false; void api.stop(selected.id).catch(() => {}); return true;
      case 'newSession': if (!selected) return false; setRailOpen(false); setSessionFor(selected.id); return true;
      case 'toggleView': if (!narrow()) return false; setNarrowView((view) => (view === 'chat' ? 'workspace' : 'chat')); return true;
      case 'history': openWorkspacePanel('history'); return true;
      case 'logs': openWorkspacePanel('logs'); return true;
      case 'reload': setReloads((count) => count + 1); show('workspace'); return true;
    }
    return false;
  };
  const keys = useShortcuts({ shortcuts, run: runAction, frame, workspaceUrl: state.workspace?.url ?? null });

  // A tab in the background still shows that an agent is waiting for a decision.
  const asking = state.agents.filter((agent) => agent.state === 'asking');
  useEffect(() => {
    document.title = asking.length ? `(${asking.length}) ${asking.length === 1 ? `${asking[0]!.name} is waiting for your decision` : 'Agents are waiting for your decision'} · Kansei` : 'Kansei';
  }, [asking.map((agent) => agent.name).join(',')]);

  // What an agent asked is settled once it waits no more, wherever it was answered.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const now = new Set(asking.map((agent) => agent.id));
    for (const id of asked.current) if (!now.has(id)) closeQuestions(id);
    asked.current = now;
  }, [asking.map((agent) => agent.id).join(',')]);

  // While this tab is open but not being looked at, what an agent wants shows as a notification from the browser.
  const notified = useRef({ agents: state.agents, selectedId: state.selectedId, goToAgent });
  notified.current = { agents: state.agents, selectedId: state.selectedId, goToAgent };
  useEffect(() => {
    const onNotice = (event: Event) => {
      const notice = (event as CustomEvent<Notice>).detail;
      showBrowserNotification(notice, notified.current.selectedId, () => {
        const { agents, goToAgent: go } = notified.current;
        go(agents.find((agent) => agent.id === notice.agentId));
      });
    };
    window.addEventListener(NOTIFY_EVENT, onNotice);
    return () => window.removeEventListener(NOTIFY_EVENT, onNotice);
  }, []);

  if (state.status === 'loading') return <div className="splash">Starting Kansei…</div>;
  if (!state.workspace) {
    return <div className="splash"><strong>Kansei is not running.</strong><span>Start it with <code>bun run start</code> in the app folder, then reload.</span></div>;
  }

  /** Leaving the field that has the keyboard up puts the keyboard away, so it does not cover what was asked for. */
  const dropKeyboard = () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); };
  const showView = (view: View) => { if (view !== narrowView) dropKeyboard(); show(view); };
  const openDialog = (agent: PublicAgent | null) => { setRailOpen(false); setDialog({ agent }); };

  const sessionAgent = state.agents.find((agent) => agent.id === sessionFor) ?? null;

  /** Everything the palette offers: agents, then actions, then the Workspace page's own shortcuts. */
  const commands = (): Command[] => {
    const list: Command[] = state.agents.map((agent, index) => {
      const lead = agent.id === state.leadAgentId;
      return {
        id: `go:${agent.id}`, group: 'Agents', label: agent.name, keywords: `agent chat ${lead ? 'lead' : ''}`,
        detail: paletteDetail(agent, dotState(agent, state.unread), lead, settings.showRunsOn),
        shortcut: index < 10 ? shortcuts[`agent${index + 1}`] : null, run: () => goToAgent(agent),
      };
    });
    const action = (id: string, label = actionLabel(id), extra: Partial<Command> = {}): Command => ({ id, group: 'Commands', label, shortcut: shortcuts[id], run: () => runAction(id), ...extra });
    if (selected) {
      list.push(action('focusMessage', `Message ${selected.name}`));
      if (selected.busy) list.push(action('stop', `Stop ${selected.name}’s reply`));
      list.push(action('agentSettings', `${selected.name} settings`, { keywords: 'agent model edit remove' }));
      list.push({ id: 'searchChat', group: 'Commands', label: `Search in ${selected.name}’s chat`, keywords: 'find look history', run: () => { show('chat'); setSearchRequests((count) => count + 1); } });
      list.push(action('newSession', `${selected.name}’s session`, { keywords: 'new session context memory handoff notes clear chat reset compact full', detail: sessionFull(selected) ?? undefined }));
      if (selected.id !== state.leadAgentId) {
        list.push({ id: 'lead', group: 'Commands', label: `Make ${selected.name} the lead`, run: () => void api.setLead(selected.id).catch(() => {}) });
      }
    }
    if (state.agents.length > 1) list.push(action('nextAgent'), action('previousAgent'));
    list.push(
      action('connect', 'Add an agent', { keywords: 'add new connect' }),
      action('settings', 'Settings', { keywords: 'preferences theme appearance secrets' }),
      action('usage', undefined, { keywords: 'limits quota plan subscription rate claude codex cursor antigravity' }),
      { id: 'keyboard', group: 'Commands', label: 'Keyboard shortcuts', keywords: 'keys hotkeys bindings customize', run: () => setSettingsOpen('shortcuts') },
      { id: 'storage', group: 'Commands', label: 'Storage', keywords: 'disk space files attachments size free remove old', run: () => setSettingsOpen('storage') },
      { id: 'licence', group: 'Commands', label: 'Licence', keywords: 'kansei pro upgrade key license activate deactivate', run: () => setSettingsOpen('licence') },
      {
        id: 'checkUpdates', group: 'Commands', label: 'Check for updates',
        detail: state.update?.available && state.update.latest ? `v${state.update.latest} available` : undefined,
        keywords: 'update upgrade version release', run: () => setSettingsOpen('updates'),
      },
    );
    if (narrow()) list.push(action('toggleView', narrowView === 'chat' ? 'Show the Workspace' : 'Show the chat'));
    else {
      const keywords = 'collapse expand pane sidebar full narrow';
      list.push({ id: 'chatHidden', group: 'Workspace', label: chatHidden ? 'Show the agents and chat' : 'Hide the agents and chat', keywords, run: () => hideChat(!chatHidden) });
      list.push({ id: 'workspaceHidden', group: 'Workspace', label: panes === 'chat' ? 'Show the Workspace' : 'Hide the Workspace', keywords, run: () => hideWorkspace(panes !== 'chat') });
    }
    list.push(
      action('history', panel === 'history' ? 'Close version history' : 'Version history', { group: 'Workspace', keywords: 'versions restore git' }),
      action('logs', panel === 'logs' ? 'Close logs' : 'Logs', { group: 'Workspace', keywords: 'backend errors' }),
      action('reload', undefined, { group: 'Workspace', keywords: 'refresh' }),
    );
    for (const item of keys.workspaceShortcuts) {
      list.push({ id: `ws:${item.shortcut}`, group: 'In the Workspace', label: item.label, shortcut: item.shortcut, run: () => keys.press(item.shortcut) });
    }
    return list;
  };

  return (
    <FileEnvContext.Provider value={fileEnv}>
    <div
      ref={shell} className={`shell${dragging ? ' dragging' : ''}`} data-view={narrowView} data-rail={railOpen ? 'open' : undefined}
      data-panes={panes === 'both' ? undefined : panes} data-drag={dragging ?? undefined}
      {...look.attributes}
      style={{ '--chat-width': `${chatWidth}px`, '--rail-width': `${railWidth}px`, ...look.style } as React.CSSProperties}
    >
      <style>{customCss}</style>
      <TopBar
        agent={selected} isLead={selected?.id === state.leadAgentId} unread={state.unread}
        othersUnread={state.agents.some((agent) => agent.id !== state.selectedId && state.unread[agent.id])}
        othersAsking={state.agents.some((agent) => agent.id !== state.selectedId && agent.state === 'asking')}
        agentsOpen={railOpen} view={narrowView} onOpenAgents={() => { dropKeyboard(); setRailOpen(true); }} onView={showView}
      />
      <AgentRail
        agents={state.agents} leadAgentId={state.leadAgentId} selectedId={state.selectedId} unread={state.unread} showRunsOn={settings.showRunsOn}
        onSelect={(id) => { select(id); show('chat'); setRailOpen(false); }} onConnect={() => openDialog(null)} onEdit={openDialog}
        onReorder={(ids) => { dispatch({ type: 'agents.order', ids }); void api.reorderAgents(ids).catch(() => void refresh()); }}
        onSettings={() => { setRailOpen(false); setSettingsOpen('general'); }} onUsage={() => { setRailOpen(false); setUsageOpen(true); }}
        onClose={() => setRailOpen(false)}
        workspace={state.workspace} panel={panel}
        onPanel={(next) => { setPanel(next); showView('workspace'); setRailOpen(false); }}
        onReload={() => { setReloads((count) => count + 1); showView('workspace'); setRailOpen(false); }}
        panes={isNarrow ? null : panes} onHideChat={hideChat}
        update={state.update} serverMachine={state.serverMachine} serverAddress={window.location.hostname} dismissedUpdate={dismissedUpdate}
        onOpenUpdates={() => { setRailOpen(false); setSettingsOpen('updates'); }} onDismissUpdate={dismissUpdate}
        onResize={(event) => startDrag('rail', event)}
      />
      <div className="scrim" onClick={() => setRailOpen(false)} />
      <Chat
        fontSize={fontSizes.chat}
        agent={selected} isLead={selected?.id === state.leadAgentId} leadAgent={state.agents.find((agent) => agent.id === state.leadAgentId) ?? null}
        agents={state.agents} messages={selected ? state.threads[selected.id] : undefined}
        more={selected ? state.more[selected.id] ?? false : false} onLoadEarlier={loadEarlier} onLoadSince={loadSince}
        searchRequests={searchRequests} onSession={(agent) => setSessionFor(agent.id)}
        onConnect={() => openDialog(null)}
        onShowCommit={(hash) => { setFocusCommit({ hash, at: Date.now() }); setPanel('history'); showView('workspace'); }}
      />
      <div className="divider" onPointerDown={(event) => startDrag('chat', event)} role="separator" aria-orientation="vertical" aria-label="Resize chat" />
      <WorkspacePane
        workspace={state.workspace} agents={state.agents} latestCommit={state.latestCommit} focusCommit={focusCommit}
        panel={panel} onPanel={setPanel} reloads={reloads} onReload={() => setReloads((count) => count + 1)}
        frame={frame} onFrameLoad={keys.onFrameLoad}
      />
      {/* A wide window's top right corner: hides the Workspace, giving the chat the room (centred in it), or brings it back. */}
      {!isNarrow && (
        <button
          type="button" className="round workspace-toggle" title={panes === 'chat' ? 'Show the Workspace' : 'Hide the Workspace'}
          aria-label={panes === 'chat' ? 'Show the Workspace' : 'Hide the Workspace'}
          onClick={() => hideWorkspace(panes !== 'chat')}
        >
          {panes === 'chat' ? <PanelRightOpen size={15} /> : <PanelRightClose size={15} />}
        </button>
      )}
      {state.status === 'offline' && <div className="offline" role="status">Lost the connection to Kansei. Reconnecting…</div>}
      {settingsOpen && (
        <SettingsDialog
          settings={settings} agents={state.agents} tab={settingsOpen} local={state.local}
          update={state.update} serverVersion={state.serverVersion} serverService={state.serverService}
          serverBuild={state.serverBuild} serverMachine={state.serverMachine} platform={state.platform}
          licence={state.licence} onLicence={(licence) => dispatch({ type: 'licence', licence })}
          onUpdate={(update) => dispatch({ type: 'update', update })}
          onChange={(settings) => dispatch({ type: 'settings', settings })} onClose={() => setSettingsOpen(false)}
          saver={settingsSaves.saver} saves={settingsSaves.state}
        />
      )}
      {usageOpen && <UsageDialog onClose={() => setUsageOpen(false)} />}
      {sessionAgent && <SessionDialog agent={sessionAgent} onClose={() => setSessionFor(null)} />}
      {paletteOpen && <Palette commands={commands()} toggle={shortcuts.palette ?? null} onClose={() => setPaletteOpen(false)} />}
      {dialog && (
        <AgentDialog
          agent={dialog.agent} installed={state.installed} isLead={dialog.agent?.id === state.leadAgentId}
          agentCount={state.agents.length} licence={state.licence} onLicence={() => { setDialog(null); setSettingsOpen('licence'); }}
          onClose={() => setDialog(null)} onSaved={(agent) => { select(agent.id); setDialog(null); }}
        />
      )}
    </div>
    </FileEnvContext.Provider>
  );
}
