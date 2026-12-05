import { useCallback, useEffect, useReducer, useRef } from 'react';
import { resolveCustomPalette } from '../server/themes.ts';
import { DEFAULT_CUSTOM_THEME, DEFAULT_FONT_SIZES, DEFAULT_PANE_EFFECTS } from '../server/types.ts';
import { api, VERSION, type Activity, type AppInfo, type LicenceStatus, type BackendStatus, type Commit, type Message, type PlacedPart, type PublicAgent, type Settings, type UpdateInfo } from './api.ts';

export interface AppState {
  /** "offline" means the server cannot be reached right now. */
  status: 'loading' | 'ready' | 'offline';
  agents: PublicAgent[];
  leadAgentId: string | null;
  settings: Settings;
  serverVersion: string;
  serverService: boolean;
  /** What the server was built from, or null when it runs from source. */
  serverBuild: string | null;
  /** The name of the computer the server runs on ("laptop"), or empty from an older server. */
  serverMachine: string;
  update: UpdateInfo | null;
  /** Kansei Pro or the free version, and the free version's limits. Null until the server says (an older server never does). */
  licence: LicenceStatus | null;
  local: boolean;
  /** Whether picture files a message links to can be previewed here; otherwise they are links. Unset until known. */
  filePreviews?: boolean;
  platform: string;
  workspace: AppInfo['workspace'] | null;
  installed: AppInfo['installed'];
  selectedId: string | null;
  /** Chats that have been opened, by agent id: the newest messages, back to as far as has been loaded. */
  threads: Record<string, Message[]>;
  /** Whether a chat has older messages that are not loaded yet. */
  more: Record<string, boolean>;
  unread: Record<string, boolean>;
  /** Changes whenever a new workspace version is saved, so the history list refreshes. */
  latestCommit: Commit | null;
}

export type Action =
  | { type: 'loaded'; info: AppInfo }
  | { type: 'offline' }
  | { type: 'select'; id: string }
  | { type: 'thread'; agentId: string; messages: Message[]; more: boolean }
  | { type: 'thread.earlier'; agentId: string; messages: Message[]; more: boolean }
  | { type: 'agent.upsert'; agent: PublicAgent }
  | { type: 'agent.remove'; id: string }
  | { type: 'agents.order'; ids: string[] }
  | { type: 'lead'; leadAgentId: string | null }
  | { type: 'settings'; settings: Settings }
  | { type: 'message.upsert'; message: Message }
  | { type: 'message.changed'; message: Message }
  | { type: 'message.delta'; id: string; agentId: string; delta: string }
  | { type: 'message.activity'; id: string; agentId: string; activity: Activity }
  | { type: 'message.part'; id: string; agentId: string; part: PlacedPart }
  | { type: 'message.remove'; id: string; agentId: string }
  | { type: 'chat.cleared'; agentId: string }
  | { type: 'workspace.commit'; commit: Commit }
  | { type: 'backend.status'; status: BackendStatus }
  | { type: 'update'; update: UpdateInfo }
  | { type: 'licence'; licence: LicenceStatus };

const SELECTED_KEY = 'kansei.selectedAgent';
const remembered = () => { try { return localStorage.getItem(SELECTED_KEY); } catch { return null; } };
const remember = (id: string | null) => { try { if (id) localStorage.setItem(SELECTED_KEY, id); } catch { /* private mode */ } };

const DEFAULT_SETTINGS: Settings = {
  theme: 'mono', appearance: 'system', shortcuts: {}, uiFont: 'system', fontSizes: DEFAULT_FONT_SIZES, wrapCode: true, showRunsOn: true,
  customTheme: DEFAULT_CUSTOM_THEME, customPalette: resolveCustomPalette(DEFAULT_CUSTOM_THEME),
  background: null,
  panes: { agents: DEFAULT_PANE_EFFECTS, chat: DEFAULT_PANE_EFFECTS, workspace: DEFAULT_PANE_EFFECTS },
  updateChannel: 'stable', workspaceUpdates: 'auto', cursorUsage: false,
};
/** The UI can be newer than the server it talks to (the page reloads before the server restarts), so fill missing settings from defaults. */
const withDefaults = (settings: Partial<Settings>): Settings => ({
  ...DEFAULT_SETTINGS, ...settings, panes: { ...DEFAULT_SETTINGS.panes, ...settings.panes },
  fontSizes: { ...DEFAULT_FONT_SIZES, ...settings.fontSizes },
});

export const initial: AppState = {
  status: 'loading', agents: [], leadAgentId: null, settings: DEFAULT_SETTINGS, serverVersion: VERSION, serverService: false, serverBuild: null, serverMachine: '', update: null, licence: null, local: false, platform: '', workspace: null, installed: { claude: false, codex: false, antigravity: false, hermes: false },
  selectedId: null, threads: {}, more: {}, unread: {}, latestCommit: null,
};

function patchMessage(state: AppState, agentId: string, id: string, change: (message: Message) => Message): AppState {
  const thread = state.threads[agentId];
  if (!thread) return state;
  return { ...state, threads: { ...state.threads, [agentId]: thread.map((message) => (message.id === id ? change(message) : message)) } };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'loaded': {
      const ids = new Set(action.info.agents.map((agent) => agent.id));
      const wanted = state.selectedId ?? remembered();
      const selectedId = wanted && ids.has(wanted) ? wanted : action.info.leadAgentId ?? action.info.agents[0]?.id ?? null;
      return {
        ...state, status: 'ready', ...action.info,
        serverVersion: action.info.version ?? VERSION,
        serverService: Boolean(action.info.service),
        serverBuild: action.info.build ?? null,
        serverMachine: action.info.machine ?? '',
        update: action.info.update ?? null,
        licence: action.info.licence ?? null,
        local: action.info.local ?? false, filePreviews: action.info.filePreviews ?? false, platform: action.info.platform ?? '',
        settings: withDefaults(action.info.settings), selectedId,
      };
    }
    case 'offline': return { ...state, status: 'offline' };
    case 'select': {
      remember(action.id);
      const { [action.id]: _seen, ...unread } = state.unread;
      return { ...state, selectedId: action.id, unread };
    }
    case 'thread': return { ...state, threads: { ...state.threads, [action.agentId]: action.messages }, more: { ...state.more, [action.agentId]: action.more } };
    case 'thread.earlier': {
      const thread = state.threads[action.agentId] ?? [];
      const first = thread[0]?.seq ?? Infinity;
      const earlier = action.messages.filter((message) => message.seq < first);
      return { ...state, threads: { ...state.threads, [action.agentId]: [...earlier, ...thread] }, more: { ...state.more, [action.agentId]: action.more } };
    }
    case 'agent.upsert': {
      const exists = state.agents.some((agent) => agent.id === action.agent.id);
      const agents = exists ? state.agents.map((agent) => (agent.id === action.agent.id ? action.agent : agent)) : [...state.agents, action.agent];
      return { ...state, agents, selectedId: state.selectedId ?? action.agent.id };
    }
    case 'agent.remove': {
      const agents = state.agents.filter((agent) => agent.id !== action.id);
      const { [action.id]: _removed, ...threads } = state.threads;
      const selectedId = state.selectedId === action.id ? agents[0]?.id ?? null : state.selectedId;
      return { ...state, agents, threads, selectedId };
    }
    case 'agents.order': {
      // Agents the list does not mention (one added meanwhile) keep their place at the end.
      const rank = new Map(action.ids.map((id, index) => [id, index]));
      const agents = [...state.agents].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
      return { ...state, agents };
    }
    case 'lead': return { ...state, leadAgentId: action.leadAgentId };
    case 'settings': return { ...state, settings: withDefaults(action.settings) };
    case 'message.upsert': {
      const { message } = action;
      const finishedReply = (message.role === 'agent' || message.role === 'peer') && message.status !== 'streaming';
      const unread = finishedReply && state.selectedId !== message.agentId ? { ...state.unread, [message.agentId]: true } : state.unread;
      const thread = state.threads[message.agentId];
      if (!thread) return { ...state, unread };
      const exists = thread.some((existing) => existing.id === message.id);
      const next = exists ? thread.map((existing) => (existing.id === message.id ? message : existing)) : [...thread, message];
      // A queued message moves below the reply that starts ahead of it.
      if (next.some((each, index) => index > 0 && each.seq < next[index - 1]!.seq)) next.sort((a, b) => a.seq - b.seq);
      return { ...state, unread, threads: { ...state.threads, [message.agentId]: next } };
    }
    // An earlier message was changed in place (a value that became a secret was taken out of it). Not a new reply.
    case 'message.changed': return patchMessage(state, action.message.agentId, action.message.id, () => action.message);
    case 'message.delta': return patchMessage(state, action.agentId, action.id, (message) => ({ ...message, text: message.text + action.delta }));
    case 'message.activity': return patchMessage(state, action.agentId, action.id, (message) => ({ ...message, activity: [...message.activity, action.activity] }));
    case 'message.part': return patchMessage(state, action.agentId, action.id, (message) => {
      const exists = message.parts.some((part) => part.id === action.part.id);
      return { ...message, parts: exists ? message.parts.map((part) => (part.id === action.part.id ? action.part : part)) : [...message.parts, action.part] };
    });
    // The owner took back a message the agent had not picked up.
    case 'message.remove': {
      const thread = state.threads[action.agentId];
      return thread ? { ...state, threads: { ...state.threads, [action.agentId]: thread.filter((message) => message.id !== action.id) } } : state;
    }
    case 'chat.cleared': return state.threads[action.agentId] ? { ...state, threads: { ...state.threads, [action.agentId]: [] }, more: { ...state.more, [action.agentId]: false } } : state;
    case 'workspace.commit': return { ...state, latestCommit: action.commit };
    case 'backend.status': return state.workspace ? { ...state, workspace: { ...state.workspace, backend: action.status } } : state;
    case 'update': return { ...state, update: action.update };
    case 'licence': return { ...state, licence: action.licence };
  }
}

/** A window event carrying the server's new HealthStatus. */
/** The action for a server event about a message. Tests replay the server's events through it and the reducer. */
export function messageAction(name: 'message.upsert' | 'message.changed' | 'message.delta' | 'message.activity' | 'message.part' | 'message.remove', data: any): Action {
  switch (name) {
    case 'message.upsert': case 'message.changed': return { type: name, message: data };
    case 'message.delta': case 'message.activity': case 'message.part': return { type: name, ...data };
    case 'message.remove': return { type: name, id: data.id, agentId: data.agentId };
  }
}

export const HEALTH_EVENT = 'kansei:health';
/** A window event carrying the server's new PushStatus. */
export const PUSH_EVENT = 'kansei:push';
/** A window event carrying something the server thinks is worth telling the owner (a `Notice`, see push.ts). */
export const NOTIFY_EVENT = 'kansei:notify';
/** A window event carrying the server's newest UsageReport. */
export const USAGE_EVENT = 'kansei:usage';

const EVENTS = ['agent.upsert', 'agent.remove', 'agents.order', 'lead', 'settings', 'message.upsert', 'message.changed', 'message.delta', 'message.activity', 'message.part', 'message.remove', 'chat.cleared', 'workspace.commit', 'backend.status', 'update', 'licence', 'health', 'push', 'notify', 'usage'] as const;

/**
 * The agents a read of the state found, with what the event stream said of them while the read was on its way
 * (null: removed). The read may be older than that. It is never newer for good: an event older than the read is
 * followed on the stream by whatever changed since.
 */
export function withHeard(agents: PublicAgent[], heard: ReadonlyMap<string, PublicAgent | null>): PublicAgent[] {
  const known = new Set(agents.map((agent) => agent.id));
  const added = [...heard.values()].filter((agent): agent is PublicAgent => agent !== null && !known.has(agent.id));
  return [...agents.filter((agent) => heard.get(agent.id) !== null).map((agent) => heard.get(agent.id) ?? agent), ...added];
}

/** App state kept in step with the server through its event stream. */
export function useKansei() {
  const [state, dispatch] = useReducer(reducer, initial);

  const loadThread = useCallback(async (agentId: string) => {
    try {
      const { messages, more } = await api.messages(agentId);
      dispatch({ type: 'thread', agentId, messages, more });
    } catch { /* the agent was removed, or the server is restarting; the event stream will catch up */ }
  }, []);

  /** Loads the page of messages before the oldest one shown. */
  const loadEarlier = useCallback(async (agentId: string, before: number) => {
    const { messages, more } = await api.messages(agentId, { before });
    dispatch({ type: 'thread.earlier', agentId, messages, more });
  }, []);

  /** Loads the chat from an old message on (a search match, say), so it can be scrolled to with nothing missing after it. */
  const loadSince = useCallback(async (agentId: string, since: number) => {
    const { messages, more } = await api.messages(agentId, { since });
    dispatch({ type: 'thread.earlier', agentId, messages, more });
  }, []);

  /** The newest read of the state under way, and what the stream said of the agents since it began (`withHeard`). */
  const reading = useRef(new Map<string, PublicAgent | null>());
  const refresh = useCallback(async () => {
    const heard = new Map<string, PublicAgent | null>();
    reading.current = heard;
    try {
      const info = await api.state();
      // A read begun later has newer news, so it is the one to use.
      if (reading.current === heard) dispatch({ type: 'loaded', info: { ...info, agents: withHeard(info.agents, heard) } });
    } catch { if (reading.current === heard) dispatch({ type: 'offline' }); }
  }, []);

  useEffect(() => {
    void refresh();
    const source = new EventSource('/api/events');
    source.onerror = () => dispatch({ type: 'offline' });
    // On every connect, the first one too, load everything: events sent before it are gone, such as an agent that
    // began to wait for a decision after the read above.
    source.onopen = () => { void refresh(); };
    for (const name of EVENTS) {
      source.addEventListener(name, (event) => {
        const data = JSON.parse((event as MessageEvent<string>).data);
        switch (name) {
          case 'agent.upsert': reading.current.set(data.id, data); dispatch({ type: name, agent: data }); break;
          case 'agent.remove': reading.current.set(data.id, null); dispatch({ type: name, id: data.id }); break;
          case 'agents.order': dispatch({ type: name, ids: data.ids }); break;
          case 'lead': dispatch({ type: name, leadAgentId: data.leadAgentId }); break;
          case 'settings': dispatch({ type: name, settings: data }); break;
          case 'message.upsert': case 'message.changed': case 'message.delta': case 'message.activity': case 'message.part': case 'message.remove':
            dispatch(messageAction(name, data)); break;
          case 'chat.cleared': dispatch({ type: name, agentId: data.agentId }); break;
          case 'workspace.commit': dispatch({ type: name, commit: data }); break;
          case 'backend.status': dispatch({ type: name, status: data }); break;
          case 'update': dispatch({ type: name, update: data }); break;
          case 'licence': dispatch({ type: name, licence: data }); break;
          // Only Settings → Apple Health shows it, while it is open.
          case 'health': window.dispatchEvent(new CustomEvent(HEALTH_EVENT, { detail: data })); break;
          // Only Settings → Notifications shows it, while it is open.
          case 'push': window.dispatchEvent(new CustomEvent(PUSH_EVENT, { detail: data })); break;
          case 'notify': window.dispatchEvent(new CustomEvent(NOTIFY_EVENT, { detail: data })); break;
          // Only the usage dialog shows it, while it is open.
          case 'usage': window.dispatchEvent(new CustomEvent(USAGE_EVENT, { detail: data })); break;
        }
      });
    }
    return () => source.close();
  }, [refresh]);

  // Load a chat the first time it is opened, and again after a reconnect.
  const { selectedId, status } = state;
  useEffect(() => { if (selectedId && status === 'ready') void loadThread(selectedId); }, [selectedId, status, loadThread]);

  const select = useCallback((id: string) => dispatch({ type: 'select', id }), []);
  return { state, dispatch, select, refresh, loadEarlier, loadSince };
}
