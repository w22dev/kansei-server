import type { AgentKind, Attachment, Commit, HealthStatus, LicenceStatus, Message, MessagePage, PromptAnswer, PromptPart, PublicAgent, PushResult, PushStatus, RuntimeUpdate, RuntimeVersion, SecretInfo, Settings, SettingsPatch, StorageInfo, UpdateChannel, UpdateInfo, UsageReport } from '../server/types.ts';

export type { Activity, AgentKind, Appearance, AgentState, Attachment, BackgroundPane, CardPart, CodePart, Commit, ContextUse, CustomTheme, HealthStatus, HealthType, LicenceStatus, MediaPart, Message, MessagePage, PaneEffects, PlacedPart, PromptAnswer, PromptPart, PromptQuestion, PublicAgent, PushDevice, PushResult, PushStatus, RuntimeUpdate, RuntimeVersion, SecretInfo, Quote, RunsOn, SendNow, Settings, SettingsPatch, StorageBreakdown, StorageCategory, StorageInfo, Theme, UIFont, UpdateChannel, UpdateInfo, UsageReport, UsageRuntime, UsageWindow, RuntimeUsage } from '../server/types.ts';
export { APPEARANCES, BACKGROUND_PANES, CONTEXT_FULL, DEFAULT_CUSTOM_THEME, DEFAULT_PANE_EFFECTS, FREE_LIMITS, HEALTH_NAMES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_BACKGROUND_BLUR, MAX_BACKGROUND_BYTES, STORAGE_CATEGORIES, STORAGE_NAMES, THEMES, UI_FONTS, UPDATE_CHANNELS, canEditQueued, canResend, FOLLOW_UP_FAILED, canSendNow, contextFill, paneShowsEffects, formatSize, isAudio, isImage, isVideo } from '../server/types.ts';
export { VERSION } from '../version.ts';

export interface ModelOption { id: string; label: string; description?: string; efforts?: string[] }
export interface CheckResult { ok: boolean; detail: string; models: ModelOption[] }
export interface BackendStatus { state: 'none' | 'starting' | 'running' | 'down'; entry: string | null }
/** A file on the Mac Kansei runs on, named as the chat names it: the server does not say where it is. */
export interface ResolvedFile { path: string; kind: 'file' | 'directory' }
export interface AppInfo {
  agents: PublicAgent[];
  leadAgentId: string | null;
  settings: Settings;
  version?: string;
  build?: string | null;
  /** The name of the computer the server runs on. */
  machine?: string;
  service?: boolean;
  update?: UpdateInfo | null;
  licence?: LicenceStatus;
  local?: boolean;
  /** Whether this client may preview picture files a message links to (only on the Mac, with Kansei on loopback). */
  filePreviews?: boolean;
  platform?: string;
  workspace: { url: string; folder: string; backend: BackendStatus };
  installed: { claude: boolean; codex: boolean; antigravity?: boolean; hermes: boolean; cursor?: boolean };
}
/** Agent settings as the form edits them. The API key is write-only. */
export interface AgentDraft {
  name: string;
  kind: AgentKind;
  config: { model?: string; modelLabel?: string; effort?: string; baseUrl?: string; apiKey?: string; tools?: boolean; command?: string; shell?: boolean; webhookUrl?: string; webhookKey?: string; health?: boolean };
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  return result<T>(response);
}

/** What the server refused, with its reason. `code` is "licence-limit" for the free version's limit, with where to upgrade. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly upgradeUrl?: string) { super(message); }
}

async function result<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as T & { error?: string; code?: string; upgradeUrl?: string };
  if (!response.ok) throw new ApiError(data.error ?? `Request failed (${response.status}).`, response.status, data.code, data.upgradeUrl);
  return data;
}

/** The free version's limit, as the server refused it: its words and where to upgrade. */
export const licenceLimit = (cause: unknown): { message: string; upgradeUrl: string } | null =>
  cause instanceof ApiError && cause.code === 'licence-limit' && cause.upgradeUrl ? { message: cause.message, upgradeUrl: cause.upgradeUrl } : null;

export const api = {
  state: () => call<AppInfo>('GET', '/state'),
  /** The newest page of a chat; with `before`, the page older than that message; with `since`, everything from that message on. */
  messages: (agentId: string, from: { before?: number; since?: number } = {}) =>
    call<MessagePage>('GET', `/agents/${agentId}/messages${from.since ? `?since=${from.since}` : from.before ? `?before=${from.before}` : ''}`),
  /** The messages of a chat that contain these words, oldest first, across its whole history. */
  search: (agentId: string, query: string) => call<{ matches: { id: string; seq: number }[] }>('GET', `/agents/${agentId}/search?q=${encodeURIComponent(query)}`),
  /** Starts a new session and keeps the chat. With notes, the agent first writes what the new session should know. */
  newSession: (agentId: string, notes: boolean) => call<{ message: Message }>('POST', `/agents/${agentId}/session`, { notes }),
  /** Deletes every message and file of a chat, and starts a new session. */
  clearChat: (agentId: string) => call<{ ok: true }>('POST', `/agents/${agentId}/clear`, {}),
  /** Usage limits of the subscriptions agents run on, for the usage dialog only: `open` as it opens, `refresh` to ask each runtime anew. */
  usage: (ask: 'open' | 'refresh') => call<UsageReport>('GET', `/usage?${ask}=1`),
  storage: (days: number) => call<StorageInfo>('GET', `/storage?days=${days}`),
  /** The Apple Health data the iPhone or iPad app sent: from which devices, and what is there. */
  health: () => call<HealthStatus>('GET', '/health'),
  deleteHealth: () => call<HealthStatus>('DELETE', '/health'),
  /** Push notifications to the iPhone and iPad app: the server's APNs key (never the key itself) and the devices. */
  push: () => call<PushStatus>('GET', '/push'),
  setPushPreviews: (previews: boolean) => call<PushStatus>('PATCH', '/push', { previews }),
  /** Only works on the Mac Kansei runs on. `key` is the text of the AuthKey_….p8 file. */
  setPushKey: (keyId: string, teamId: string, key: string) => call<PushStatus>('PUT', '/push/key', { keyId, teamId, key }),
  removePushKey: () => call<PushStatus>('DELETE', '/push/key'),
  removePushDevice: (id: string) => call<PushStatus>('DELETE', `/push/devices/${encodeURIComponent(id)}`),
  testPush: () => call<{ results: PushResult[]; status: PushStatus }>('POST', '/push/test', {}),
  /** Deletes the files of messages older than this many days. */
  pruneFiles: (days: number) => call<{ removed: { count: number; bytes: number }; storage: StorageInfo }>('POST', '/storage/prune', { days }),
  /** `quote` is an earlier message of this chat to reply to, with the passage the owner selected in it, if any. */
  send: (agentId: string, text: string, attachments: string[] = [], quote?: { id: string; text?: string }, queue = false) =>
    call<{ message: Message }>('POST', `/agents/${agentId}/messages`, { text, attachments, quote, queue }),
  /** Uploads a file to a chat. It is sent later, by id, with a message. */
  upload: async (agentId: string, file: File): Promise<Attachment> => {
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await fetch(`/api/agents/${agentId}/attachments`, { method: 'POST', body: form });
    const data = await response.json().catch(() => ({})) as { attachment?: Attachment; error?: string };
    if (!response.ok || !data.attachment) throw new Error(data.error ?? `The upload failed (${response.status}).`);
    return data.attachment;
  },
  removeAttachment: (id: string) => call<{ ok: true }>('DELETE', `/attachments/${id}`),
  attachmentUrl: (id: string) => `/api/attachments/${id}`,
  /** A picture on the machine Kansei runs on that a message links to, for the chat's preview. Only that message's. */
  localImageUrl: (path: string, messageId: string) => `/api/files/image?message=${encodeURIComponent(messageId)}&path=${encodeURIComponent(path)}`,
  /** Runs a failed reply again, or calls an external app's webhook again. */
  retry: (messageId: string) => call<{ message: Message }>('POST', `/messages/${messageId}/retry`, {}),
  resend: (messageId: string) => call<{ message: Message }>('POST', `/messages/${messageId}/resend`, {}),
  /** Takes back a message the agent has not picked up yet. */
  cancelMessage: (messageId: string, edit = false) => call<{ message: Message }>('POST', `/messages/${messageId}/cancel`, { edit }),
  /** Sends a queued message into the agent's running turn now, instead of after it. */
  sendNow: (messageId: string) => call<{ message: Message }>('POST', `/messages/${messageId}/send-now`, {}),
  /** Answers an agent's prompt, or dismisses it with null. */
  answerPrompt: (messageId: string, partId: string, answers: Record<string, PromptAnswer> | null) =>
    call<{ part: PromptPart }>('POST', `/messages/${messageId}/prompts/${partId}`, answers ? { answers } : { dismiss: true }),
  secrets: () => call<{ secrets: SecretInfo[] }>('GET', '/secrets'),
  saveSecret: (name: string, value: string, description?: string) => call<{ secret: SecretInfo }>('PUT', `/secrets/${encodeURIComponent(name)}`, { value, description }),
  removeSecret: (name: string) => call<{ ok: true }>('DELETE', `/secrets/${encodeURIComponent(name)}`),
  stop: (agentId: string) => call<{ stopped: boolean }>('POST', `/agents/${agentId}/stop`, {}),
  createAgent: (draft: AgentDraft) => call<{ agent: PublicAgent; check: CheckResult }>('POST', '/agents', draft),
  updateAgent: (id: string, draft: Pick<AgentDraft, 'name' | 'config'>) => call<PublicAgent>('PATCH', `/agents/${id}`, draft),
  removeAgent: (id: string) => call<{ ok: true }>('DELETE', `/agents/${id}`),
  testAgent: (draft: Pick<AgentDraft, 'kind' | 'config'> & { id?: string }) => call<CheckResult>('POST', '/agents/test', draft),
  models: (id: string) => call<CheckResult>('GET', `/agents/${id}/models`),
  /** The CLI the agent runs on, its version and whether a newer one is out. `refresh` skips the cached newest version. */
  runtime: (id: string, refresh = false) => call<{ runtime: RuntimeVersion | null }>('GET', `/agents/${id}/runtime${refresh ? '?refresh=1' : ''}`),
  updateRuntime: (id: string) => call<RuntimeUpdate>('POST', `/agents/${id}/runtime/update`, {}),
  updateSettings: (patch: SettingsPatch) => call<Settings>('PATCH', '/settings', patch),
  uploadBackground: async (file: File) => result<Settings>(await fetch('/api/settings/background', {
    method: 'PUT', headers: { 'content-type': file.type.startsWith('image/') ? file.type : 'image/*' }, body: file,
  })),
  removeBackground: () => call<Settings>('DELETE', '/settings/background'),
  backgroundUrl: (image: string) => `/api/settings/background/${encodeURIComponent(image)}`,
  reorderAgents: (ids: string[]) => call<{ ids: string[] }>('POST', '/agents/order', { ids }),
  setLead: (agentId: string) => call<{ leadAgentId: string }>('POST', '/lead', { agentId }),
  history: () => call<{ commits: Commit[] }>('GET', '/workspace/history'),
  diff: (hash: string) => call<{ diff: string }>('GET', `/workspace/versions/${hash}`),
  restore: (hash: string) => call<{ commit: Commit | null }>('POST', '/workspace/restore', { hash }),
  logs: () => call<{ backend: BackendStatus; logs: string[]; pageErrors: { at: string; message: string; source?: string; page?: string }[] }>('GET', '/workspace/logs'),
  checkFiles: (paths: string[]) => call<{ files: Record<string, ResolvedFile> }>('POST', '/files/check', { paths }),
  /** Which picture files a message links to the preview would serve here (the same checks as the preview). */
  previewable: (messageId: string, paths: string[], signal?: AbortSignal) =>
    call<{ checked?: string[]; previewable: string[] }>('POST', '/files/previewable', { message: messageId, paths }, signal),
  openFile: (path: string) => call<{ ok: true; path: string; kind: 'file' | 'directory' }>('POST', '/files/open', { path }),
  revealFile: (path: string) => call<{ ok: true; path: string; kind: 'file' | 'directory' }>('POST', '/files/reveal', { path }),
  checkUpdates: () => call<UpdateInfo>('POST', '/updates/check', {}),
  /** Kansei Pro: activating a key uses one of its Macs (the one Kansei runs on); deactivating frees it. */
  licence: () => call<LicenceStatus>('GET', '/licence'),
  activateLicence: (key: string) => call<LicenceStatus>('POST', '/licence', { key }),
  deactivateLicence: () => call<LicenceStatus>('DELETE', '/licence'),
};

export const KIND_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', openai: 'API', command: 'Command line', acp: 'ACP', mcp: 'External app',
};

/** A number of tokens in a few characters: "950", "84k", "1.2M". */
export const tokenCount = (tokens: number) => (tokens < 1000 ? String(tokens) : tokens < 999_500 ? `${Math.round(tokens / 1000)}k` : `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`);

const EFFORT_LABEL: Record<string, string> = { xhigh: 'Extra high' };
/** A reasoning effort as people say it: "high" is "High", "xhigh" is "Extra high". */
export const effortLabel = (effort: string) => EFFORT_LABEL[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);

/** "2 min ago", "Yesterday 14:05", or a date. */
export function timeAgo(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const seconds = Math.round((now - date.getTime()) / 1000);
  if (seconds < 45) return 'Just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/**
 * When a message was sent, as the chat outline's preview says it: "Today 11:31 PM", "Yesterday 9:05 AM",
 * "Nov 26, 4:12 PM", with the year when it isn't this one. In the browser's language and 12- or 24-hour clock;
 * `locale` and `hour12` are there for tests. Mirrored by `sentLabel` in the Apple app's `Models.swift`.
 */
export function sentLabel(iso: string, now = Date.now(), locale?: string, hour12?: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', hour12 }).format(date);
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  // The day and the time apart, joined by a comma: some engines would join them with "at".
  const year = date.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric';
  return `${new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year }).format(date)}, ${time}`;
}
