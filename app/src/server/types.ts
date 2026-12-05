export type AgentKind = 'claude-code' | 'codex' | 'openai' | 'command' | 'acp' | 'mcp';

/** What an agent may see of the Workspace (`config.look`, `config.lookHealth`). Mirrored by `LookAccess` in Models.swift. */
export type LookAccess = 'off' | 'workspace' | 'health';

export interface AgentConfig {
  /** Model name. Optional for CLI agents, which then use their own default. */
  model?: string;
  /** How the chosen model is shown, as the runtime named it (for example "Opus 5.5"). */
  modelLabel?: string;
  /** claude-code / codex / acp: reasoning effort, as the runtime names it (for example "high"). Unset uses the runtime's own default. */
  effort?: string;
  /** openai: API base URL ending in /v1. */
  baseUrl?: string;
  /** openai: API key. Never sent to the browser. */
  apiKey?: string;
  /** openai: offer Kansei's workspace tools through function calling. */
  tools?: boolean;
  /**
   * command: shell command. The prompt arrives on stdin and in $KANSEI_PROMPT.
   * acp: the command that starts the agent's Agent Client Protocol server, e.g. "hermes acp".
   */
  command?: string;
  /** claude-code / codex: let the agent run shell commands and act outside the workspace without asking the owner first. */
  shell?: boolean;
  /** mcp: a URL Kansei calls (POST) when a message is waiting, so the external app can wake up and collect it. */
  webhookUrl?: string;
  /** mcp: the key sent with that call, as `Authorization: Bearer <key>`. Write-only, like apiKey. */
  webhookKey?: string;
  /** Any kind: the agent may read the Apple Health data the owner's iPhone or iPad sends (health_overview, health_data). */
  health?: boolean;
  /** Any kind: the agent may look at the Workspace as the owner sees it (look_at_workspace). */
  look?: boolean;
  /** With `look`: what it sees includes Health. Without it, Health is hidden in the picture. */
  lookHealth?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  kind: AgentKind;
  config: AgentConfig;
  color: string;
  /** Secret that scopes this agent's MCP endpoint. */
  token: string;
  /** CLI session to resume, when the runtime keeps one. */
  sessionId: string | null;
  /** How full the session's context was after its last turn, when the runtime reports it. */
  context: ContextUse | null;
  /** A fingerprint of the standing instructions the session last received, so a resumed session is told when they change. */
  systemHash: string | null;
  position: number;
  createdAt: string;
}

/**
 * How much of its context window a session uses. `window` is null when the runtime reports the tokens in use
 * but not the model's limit.
 */
export interface ContextUse {
  /** Tokens the session's last request to the model carried. */
  used: number;
  window: number | null;
  /** When it was measured. */
  at: string;
}

/** A session this full is worth replacing: the runtime starts dropping early details soon after. */
export const CONTEXT_FULL = 0.8;
/** How full a session is, from 0 to 1, or null when the limit is unknown. */
export const contextFill = (context: ContextUse | null | undefined): number | null =>
  (context && context.window ? Math.min(1, context.used / context.window) : null);

/**
 * "session" is not something anyone said: it marks where the agent's session was replaced by a new one. Its text is
 * the handoff notes the old session wrote for the new one (empty when the owner chose to start blank). The agent
 * remembers the chat from the newest such mark on: the notes, then the messages after it.
 */
export type MessageRole = 'user' | 'agent' | 'peer' | 'session';
/**
 * On a message to an agent, "waiting" is one an external app has not collected yet, "queued" is one Kansei is
 * holding until the agent's turns before it end, and "unread" is one handed to the agent's running turn (steering it)
 * that its model has not taken in yet. All three become "done" when the agent picks the message up.
 * On a message of the owner's, "error" means it was not delivered: the turn it was handed to ended, or Kansei
 * stopped, before the runtime said its model had read it, or before the agent picked it up. `error` says which, and
 * the owner can send it again (`canResend`, POST /messages/:id/resend).
 */
export type MessageStatus = 'streaming' | 'done' | 'error' | 'stopped' | 'waiting' | 'queued' | 'unread';

export interface Activity {
  /** Short verb phrase, e.g. "Edited" or "Ran". */
  label: string;
  /** What it acted on, e.g. a file path. */
  detail?: string;
}

/** A file attached to a chat message: by the owner, or shown by an agent. Its content is stored on disk, not here. */
export interface Attachment {
  id: string;
  /** The file's name, cleaned so it is safe as a file name on disk. */
  name: string;
  /** MIME type, e.g. "image/png". */
  type: string;
  /** Size in bytes. */
  size: number;
  /** The file itself was deleted to save space (Settings → Storage). Its name stays in the chat. */
  removed?: boolean;
}

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Image types every browser and vision model shows. Only these are displayed inline; other files are downloads. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const isImage = (file: { type: string }) => IMAGE_TYPES.has(file.type);
/** Video and audio the chat plays inline. Like images, nothing in them can run as a page. */
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const AUDIO_TYPES = new Set(['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/webm', 'audio/flac']);
export const isVideo = (file: { type: string }) => VIDEO_TYPES.has(file.type);
export const isAudio = (file: { type: string }) => AUDIO_TYPES.has(file.type);
/** Whether the chat shows the file itself (picture, video, sound) rather than offering it as a download. */
export const isPlayable = (file: { type: string }) => isImage(file) || isVideo(file) || isAudio(file);
export const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
    : bytes < 1024 ** 4 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 4).toFixed(1)} TB`;

/** One choice in a prompt. */
export interface PromptOption {
  id: string;
  label: string;
  description?: string;
  /** "primary" for the expected answer (Allow), "danger" for one that refuses or destroys (Deny). */
  tone?: 'primary' | 'danger';
}

/** One question in a prompt. */
export interface PromptQuestion {
  id: string;
  question: string;
  /** Choices to pick from. Without any, the answer is typed. */
  options: PromptOption[];
  /** Several options may be picked. */
  multiple?: boolean;
  /**
   * The answer may hold the owner's own words. Read it through `takesText` (prompt-rules.ts): an agent's own question
   * always takes them, a runtime's only where its answer has a place for them.
   */
  text?: boolean;
  /** What a typed answer, or a number of choices, must be for the runtime that asked to take it. The server checks it. */
  rule?: AnswerRule;
  placeholder?: string;
  /** The owner may leave this question unanswered. */
  optional?: boolean;
  /**
   * The answer is a secret (a password, an API key): typed into a masked box, never kept in the chat or shown again.
   * Only whoever asked receives it.
   */
  secret?: boolean;
}

/** For "string", `min` and `max` are lengths; for "choices", how many are picked; for a number, the number itself. */
export interface AnswerRule {
  type: 'string' | 'number' | 'integer' | 'choices';
  min?: number;
  max?: number;
  /** A number must be greater than this, or less than `below`. */
  above?: number;
  below?: number;
  pattern?: string;
  format?: string;
}

export interface PromptAnswer {
  /** Ids of the options picked. */
  options: string[];
  text?: string;
  /** Stored in place of a secret question's answer: the owner gave one, and its value is not kept. */
  secret?: boolean;
}

/**
 * Something an agent needs from the owner before it can go on: permission for an action, or answers to questions.
 * It is open while the agent waits, and is answered, dismissed, or expires when the turn ends without an answer.
 */
export interface PromptPart {
  type: 'prompt';
  id: string;
  /** "secret": the agent asked for a secret to save (request_secret); `secret` names it. */
  kind: 'approval' | 'question' | 'secret';
  /** Who is asking: the agent itself (a Kansei tool) or its runtime (Claude Code, Hermes) asking to use a tool. */
  source: 'agent' | 'runtime';
  title: string;
  /** More about it, as Markdown. */
  detail?: string;
  /** A command, file content or diff to show as code. */
  code?: string;
  questions: PromptQuestion[];
  state: 'open' | 'answered' | 'dismissed' | 'expired';
  /** For kind "secret": the name it is saved under, e.g. "OPENAI_API_KEY". */
  secret?: string;
  /** By question id. */
  answers?: Record<string, PromptAnswer>;
  answeredAt?: string;
}

/** A saved secret, without its value. */
export interface SecretInfo {
  name: string;
  /** What it is for, as the agent that asked for it or shared it put it. */
  description: string | null;
  /** The agent that asked the owner for it or shared it, or null when the owner added it. */
  savedBy: string | null;
  /** The value came from the agent itself (share_secret), to hand to other agents. The owner did not type it. */
  shared: boolean;
  updatedAt: string;
}

/** A card: a titled box with Markdown, an optional picture, facts and a link. */
export interface CardPart {
  type: 'card';
  id: string;
  title?: string;
  /** Markdown. */
  body?: string;
  image?: Attachment;
  /** Label and value pairs, shown as a small table. */
  fields?: { label: string; value: string }[];
  /** A web address the card links to. */
  url?: string;
  tone?: 'info' | 'success' | 'warning' | 'danger';
}

export interface CodePart {
  type: 'code';
  id: string;
  code: string;
  /** For highlighting and the label, e.g. "ts". */
  language?: string;
  /** A file name or caption. */
  title?: string;
}

/** A picture, video, sound or file an agent shows. Stored like an attachment. */
export interface MediaPart {
  type: 'media';
  id: string;
  file: Attachment;
  caption?: string;
}

/** What an agent shows in its reply besides text. */
export type Part = PromptPart | CardPart | CodePart | MediaPart;
/** A part with where it goes in the reply: after this many characters of the text. */
export type PlacedPart = Part & { at: number };

/** An earlier message of the same chat that a message replies to: a copy of its words (or the part the owner picked) as they were then. */
export interface Quote {
  id: string;
  role: MessageRole;
  fromAgentId: string | null;
  text: string;
  /** True when `text` is a passage the owner selected rather than the whole message. */
  excerpt: boolean;
}

export interface Message {
  id: string;
  seq: number;
  /** The thread this message belongs to (one thread per agent). */
  agentId: string;
  role: MessageRole;
  /** For role "peer": the agent that sent it (the lead handing over work, or another agent writing to the lead). */
  fromAgentId: string | null;
  text: string;
  attachments: Attachment[];
  /** The earlier message this one replies to, if the owner picked one. */
  quote: Quote | null;
  activity: Activity[];
  /** Agent replies: prompts, cards, code and media, in the order they were added. */
  parts: PlacedPart[];
  status: MessageStatus;
  error: string | null;
  /** Workspace version this turn produced, if it changed anything. */
  commit: string | null;
  createdAt: string;
}

/**
 * Whether the agent's running turn can take a queued message of the owner's right now ("Send now"): "all" takes any,
 * "text" only one without files (Hermes' `/steer` takes text), and "none" none: the agent is not working, its runtime
 * cannot steer, its turn has not reached a point where the runtime takes input, or the runtime already refused a
 * message this turn. It changes during a turn, and each change is sent with the agent.
 */
export type SendNow = 'all' | 'text' | 'none';

/** Whether "Send now" can send this queued message into the agent's running turn now. The server checks the same. */
export const canSendNow = (agent: { sendNow?: SendNow }, message: Pick<Message, 'role' | 'status' | 'attachments'>): boolean =>
  message.role === 'user' && message.status === 'queued' && (agent.sendNow === 'all' || (agent.sendNow === 'text' && !message.attachments.length));

/**
 * The error on the line that stands in for a reply the agent started itself and Kansei could not show. It answers no
 * message, so it cannot be retried. As `Message.followUpFailed` in apple/Kansei/Model/Models.swift.
 */
export const FOLLOW_UP_FAILED = "Couldn't show the agent's follow-up.";

/** Whether this is a message of the owner's that was not delivered, which the owner can send again. */
export const canResend = (message: Pick<Message, 'role' | 'status'>): boolean => message.role === 'user' && message.status === 'error';

/** Whether a message the agent has not picked up can be taken back into the message box to change: only the owner's own. */
export const canEditQueued = (message: Pick<Message, 'role'>): boolean => message.role === 'user';

/**
 * "asking": a prompt in the agent's chat is open and waits for the owner ("Waiting for decision"). It says nothing of
 * whether a turn is running: that is `busy`, which stays true while a turn waits for the answer.
 */
export type AgentState = 'idle' | 'working' | 'asking' | 'waiting' | 'error';

/** Agent as the browser sees it: no secrets. */
export interface PublicAgent {
  id: string;
  name: string;
  kind: AgentKind;
  config: Omit<AgentConfig, 'apiKey' | 'webhookKey'> & { apiKeySet: boolean; webhookKeySet: boolean };
  color: string;
  busy: boolean;
  /** Whether a message sent while the agent works goes into its running turn (steering it), not a turn of its own. */
  steers: boolean;
  /** Which queued messages of the owner's the agent's running turn can take right now ("Send now"). See `SendNow`. */
  sendNow: SendNow;
  /** What the agent list shows: working on a turn, waiting for the owner's answer, a message waiting for an external app, a failed last reply, or idle. */
  state: AgentState;
  /** Only for kind "mcp", and only told to the owner (`isOwner` in api.ts): the URL the external app connects to. */
  mcpUrl?: string;
  /**
   * What the agent runs on, for the agent list: the model and effort it uses even where it leaves them to the
   * runtime's default, or for an external app, the app that last connected. Missing parts are unknown.
   */
  runsOn: RunsOn;
  /** How full the agent's session is, when its runtime reports it. Null for a new session and for runtimes that do not say. */
  context: ContextUse | null;
  createdAt: string;
}

export interface RunsOn {
  /** What the agent is, in a word, for the tag beside its name: the runtime ("Claude", "Codex", "Hermes", "Antigravity",
   * "Cursor"), the program a command runs, "API" or "MCP". */
  harness?: string;
  /** The model's display name, e.g. "Opus 5.5". */
  model?: string;
  /** Reasoning effort, e.g. "high". */
  effort?: string;
  /** kind "mcp": the app that last connected, as it introduced itself (e.g. "Grokbot 1.2"). */
  app?: string;
  /** kind "command" and "acp": the program it runs. "openai": the API's host. */
  detail?: string;
}

/** One page of a chat. `more` says there are older messages before the first one here. */
/**
 * `event` is the number of the newest event (the `id:` of the event stream) the page already shows: a client that
 * kept events while the page was on its way uses only the ones numbered after it. Older servers leave it out.
 */
export interface MessagePage { messages: Message[]; more: boolean; event?: number }

/** What Kansei keeps on disk, for Settings → Storage. Sizes are in bytes. */
export interface StorageInfo {
  /** The database: every chat's messages, the agents and the settings. */
  database: number;
  /** Chat files (attachments, and pictures and files agents showed) still on disk. */
  files: { count: number; bytes: number };
  /** The same, per chat, largest first. */
  chats: { agentId: string; messages: number; files: number; bytes: number }[];
  /** What removing files older than the asked age would free. */
  removable: { count: number; bytes: number };
  /** Everything in the data folder, by category, for the bar at the top of Settings → Storage. Missing when the folder
   * could not be measured. */
  breakdown?: StorageBreakdown;
}

/**
 * The parts of Kansei's data folder, in the order the storage bar shows them. Mirrored by `StorageCategory` in
 * Models.swift, and their colours (`--storage-*` in styles.css) by `StorageCategory.color` in Theme.swift.
 */
export const STORAGE_CATEGORIES = ['chats', 'attachments', 'health', 'workspace', 'history', 'other'] as const;
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];
export const STORAGE_NAMES: Record<StorageCategory, string> = {
  chats: 'Chats', attachments: 'Attachments', health: 'Apple Health', workspace: 'Workspace files', history: 'Version history', other: 'Other',
};

/** What Kansei's data folder holds, in bytes. */
export interface StorageBreakdown {
  /**
   * chats: the messages and their indexes. attachments: chat files on disk. health: the Apple Health tables and their
   * indexes. workspace: the Workspace's files. history: its version history (git). other: the rest of the database,
   * its write-ahead log, logs, secrets and the rest of the folder.
   */
  bytes: Record<StorageCategory, number>;
  /** The categories added up. */
  total: number;
  /** The space left on the server's disk, when the system says. */
  free: number | null;
  /** How the database's share was found: measured page by page (SQLite's dbstat), or estimated from column lengths. */
  database: 'dbstat' | 'estimate';
}

export interface Commit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  files: { status: string; path: string }[];
}

/** Colour themes for the Kansei UI. The first is the default. */
export const THEMES = ['mono', 'forest', 'ocean', 'ember', 'plum'] as const;
export type BuiltInTheme = (typeof THEMES)[number];
export type Theme = BuiltInTheme | 'custom';
export interface CustomTheme { base: BuiltInTheme; accent: string | null; tint: string | null }
export const DEFAULT_CUSTOM_THEME: CustomTheme = { base: 'mono', accent: null, tint: null };

export const UI_FONTS = ['system', 'rounded', 'serif', 'monospaced'] as const;
export type UIFont = (typeof UI_FONTS)[number];
/** Text size as a percentage of each pane's usual typography. */
export interface FontSizes { agents: number; chat: number }
export const DEFAULT_FONT_SIZES: FontSizes = { agents: 100, chat: 100 };
export const MIN_FONT_SIZE = 80;
export const MAX_FONT_SIZE = 160;
export const FONT_SIZE_STEP = 10;
/** The panes over the window background. Each has its own effects; the image is one, behind them all. */
export const BACKGROUND_PANES = ['agents', 'chat', 'workspace'] as const;
export type BackgroundPane = (typeof BACKGROUND_PANES)[number];
/**
 * How a pane covers the window background: `tint` (null: the theme's colour for that pane) at `opacity` percent,
 * the image under it blurred by `blur` px, and frosted glass on top.
 */
export interface PaneEffects { opacity: number; blur: number; glass: boolean; tint: string | null }
export const DEFAULT_PANE_EFFECTS: PaneEffects = { opacity: 82, blur: 12, glass: false, tint: null };
/** Whether a pane shows its effects: always over a background image; without one, only when it has its own tint. */
export const paneShowsEffects = (settings: Pick<Settings, 'background' | 'panes'>, pane: BackgroundPane): boolean =>
  settings.background !== null || settings.panes[pane].tint !== null;
export const MAX_BACKGROUND_BYTES = 10 * 1024 * 1024;
export const MAX_BACKGROUND_BLUR = 32;
/** Light or dark: follow the system, or keep one. The first is the default. */
export const APPEARANCES = ['system', 'light', 'dark'] as const;
export type Appearance = (typeof APPEARANCES)[number];
/** Release channels for app updates. The first is the default. */
export const UPDATE_CHANNELS = ['stable', 'beta', 'dev'] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];
/**
 * Preferences that apply on every device that opens this Kansei. `shortcuts` holds only the owner's changes to the
 * default keyboard shortcuts (see src/shortcuts.ts); null removes a default.
 */
export interface Settings {
  theme: Theme;
  appearance: Appearance;
  uiFont: UIFont;
  fontSizes: FontSizes;
  /** Code blocks in the chat wrap long lines instead of scrolling sideways. */
  wrapCode: boolean;
  /** The agent list (and the palette's agents) shows what each agent runs on: its provider's tag and its model. */
  showRunsOn: boolean;
  customTheme: CustomTheme;
  customPalette: { light: Record<string, string>; dark: Record<string, string> };
  /** The image behind every pane, or null. */
  background: string | null;
  panes: Record<BackgroundPane, PaneEffects>;
  shortcuts: Record<string, string | null>;
  updateChannel: UpdateChannel;
  /** When the Workspace page reloads for files an agent or the owner changed. */
  workspaceUpdates: WorkspaceUpdates;
  /** Read Cursor's usage limits off its `/usage` screen. Off unless the owner turns it on: Cursor's terms ban automated reading. */
  cursorUsage: boolean;
}

/**
 * `auto`: once a turn ends (or the owner's own edits settle), the page reloads by itself when the owner is not using it,
 * and otherwise offers a reload until they stop. `manual`: it only offers one. Mirrors `WorkspaceUpdates` in Models.swift.
 */
export const WORKSPACE_UPDATES = ['auto', 'manual'] as const;
export type WorkspaceUpdates = (typeof WORKSPACE_UPDATES)[number];

export type SettingsPatch = Partial<Pick<Settings, 'theme' | 'appearance' | 'uiFont' | 'wrapCode' | 'showRunsOn' | 'shortcuts' | 'updateChannel' | 'workspaceUpdates' | 'cursorUsage'>> & {
  fontSizes?: Partial<FontSizes>;
  customTheme?: Partial<CustomTheme>;
  panes?: Partial<Record<BackgroundPane, Partial<PaneEffects>>>;
};

/** Latest release found in the update feed, compared against this server's version. */
export interface UpdateInfo {
  /** This server's version. */
  current: string;
  /** Release channel currently tracked. */
  channel: UpdateChannel;
  /** Newest version published in the feed, or null if none could be read. */
  latest: string | null;
  /** Release channel of `latest`, or null when `latest` is null. */
  latestChannel: UpdateChannel | null;
  /** True when `latest` is strictly newer than `current`. */
  available: boolean;
  /** When that release was published (ISO 8601), if the feed gave a date. */
  publishedAt: string | null;
  /** Link to release notes or release page, if safe (https). */
  notesUrl: string | null;
  /** Direct download URL from the enclosure, if safe (https). */
  downloadUrl: string | null;
  /** When the server last checked the feed (ISO 8601), or null before the first check. */
  checkedAt: string | null;
}

/**
 * The CLI an agent runs on, the version installed, and whether a newer one is out (runtimes.ts).
 * Mirrored by `RuntimeVersion` in the Apple app's Models.swift.
 */
export interface RuntimeVersion {
  /** "Claude Code", "Codex", "Cursor", "Antigravity", "Hermes", or what an ACP agent calls itself. */
  name: string;
  /** The program it starts, such as "claude". */
  program: string;
  /** Installed version, or null when it could not be read. */
  installed: string | null;
  /** Newest version published, or null when Kansei cannot tell. */
  latest: string | null;
  /** True when a newer version than `installed` is out. */
  available: boolean;
  /** The runtime's own update command, such as "claude update", or null when Kansei knows none. */
  updateCommand: string | null;
  /** When this was read (ISO 8601). */
  checkedAt: string;
  /** Why the newest version is unknown, or which channel it is from. */
  detail?: string;
}

/** What `POST /api/agents/:id/runtime/update` answers. */
export interface RuntimeUpdate { ok: boolean; output: string; runtime: RuntimeVersion | null }

/**
 * Apple Health data the iPhone or iPad app sends (see health.ts). Cumulative and discrete types arrive as hourly
 * buckets that HealthKit has already deduplicated across sources; sleep and workouts as their samples.
 */
export const HEALTH_CUMULATIVE = ['steps', 'distance', 'active_energy', 'exercise_minutes', 'flights'] as const;
export const HEALTH_DISCRETE = ['heart_rate', 'resting_heart_rate', 'hrv', 'respiratory_rate', 'oxygen', 'weight', 'body_fat', 'vo2_max', 'wrist_temperature'] as const;
export const HEALTH_TYPES = [...HEALTH_CUMULATIVE, ...HEALTH_DISCRETE, 'sleep', 'workouts'] as const;
export type HealthType = (typeof HEALTH_TYPES)[number];
/** What each type is called, in Settings and in what agents read. */
export const HEALTH_NAMES: Record<HealthType, string> = {
  steps: 'Steps', distance: 'Walking and running distance', active_energy: 'Active energy', exercise_minutes: 'Exercise', flights: 'Flights climbed',
  heart_rate: 'Heart rate', resting_heart_rate: 'Resting heart rate', hrv: 'Heart rate variability', respiratory_rate: 'Respiratory rate',
  oxygen: 'Blood oxygen', weight: 'Weight', body_fat: 'Body fat', vo2_max: 'VO₂ max', wrist_temperature: 'Wrist temperature', sleep: 'Sleep', workouts: 'Workouts',
};
export const SLEEP_STAGES = ['in_bed', 'asleep', 'awake', 'core', 'deep', 'rem'] as const;
export type SleepStage = (typeof SLEEP_STAGES)[number];

/** A device that sends health data, and when it last did. */
export interface HealthDevice { id: string; name: string; lastSync: string }
/** What Kansei holds of one type: the first and last time it covers, and how many buckets or samples. */
export interface HealthTypeInfo { type: HealthType; first: string; last: string; count: number }
export interface HealthStatus { devices: HealthDevice[]; types: HealthTypeInfo[] }

/** A device that gets push notifications (an iPhone or iPad with the Kansei app), and when it last registered. */
export interface PushDevice { id: string; name: string; lastSeen: string }
/** How one device took a notification. */
export interface PushResult { device: string; ok: boolean; detail: string }
/** Push notifications as Settings shows them (see push.ts). The APNs key itself is never sent back. */
export interface PushStatus {
  /** The APNs key Kansei signs notifications with, or null while it has none and so sends nothing. */
  key: { keyId: string; teamId: string } | null;
  /** Whether notifications carry the words of a reply. They never carry those of a question. */
  previews: boolean;
  devices: PushDevice[];
  /** Why the last notification did not arrive, or null. */
  lastError: string | null;
}

/**
 * Something worth telling the owner (the `notify` event, and what a push notification carries): who (`title`, the
 * agent's name), what (`body`), and where to go when they tap it.
 */
export interface Notice {
  title: string;
  body: string;
  kind: 'question' | 'reply' | 'error' | 'test';
  agentId?: string;
  messageId?: string;
  /** kind "question": the prompt it is about. Each prompt is told of once. */
  promptId?: string;
}

/**
 * The subscriptions behind agents whose usage limits Kansei can show; each runtime reports its own (usage.ts).
 * One per account, not per agent: two Claude agents share one Claude plan.
 * Mirrored by `UsageRuntime` in the Apple app's Models.swift.
 */
export const USAGE_RUNTIMES = ['claude', 'codex', 'cursor', 'antigravity'] as const;
export type UsageRuntime = (typeof USAGE_RUNTIMES)[number];

/** One limit, such as Claude's weekly one. */
export interface UsageWindow {
  id: string;
  /** Short, as the runtime names it: "Session", "Weekly", "Fable only", "Gemini weekly". */
  label: string;
  /** How much of it is used, 0 to 100. */
  usedPercent: number;
  /** When it starts over, when the runtime says. */
  resetsAt: string | null;
  /** Only the day of `resetsAt` is known (Cursor names a date, not a time). */
  resetsDay?: boolean;
  /** How long the window lasts, in minutes, when known. Clients mark where usage would be if it were spread evenly. */
  minutes: number | null;
}

export interface RuntimeUsage {
  runtime: UsageRuntime;
  /** "Claude", "Codex", "Cursor", "Antigravity". */
  name: string;
  /** The plan, as the runtime names it: "Max", "Pro Lite", "Premium". */
  plan: string | null;
  /** Free limit resets the account can still use, when the runtime reports them. */
  freeResets: number | null;
  windows: UsageWindow[];
  /** Why the limits could not be read: not signed in, not installed, no answer. */
  error: string | null;
  /** Kansei does not read this runtime until the owner turns it on; says so, and how. Nothing else is known then. */
  off?: string;
  /** When these limits were read: not the last try, if that failed. */
  checkedAt: string;
}

/**
 * The usage limits of every subscription a connected agent runs on, in the order of the agent list. Sent again as a
 * `usage` event whenever a reading starts or ends.
 */
export interface UsageReport {
  /** Which start of the server this is from: a random id, so no clock has a say in which report is newer. */
  boot: string;
  /** Counts the reports of one `boot` from 1: a client never puts an older one over a newer one (`usage-feed.ts`). */
  seq: number;
  runtimes: RuntimeUsage[];
  /** Kansei is reading some of them anew in the background. */
  refreshing: boolean;
}

/** What the free version allows. Kansei Pro has no limits. */
export const FREE_LIMITS = { agents: 2, environments: 1 } as const;

/**
 * Kansei's licence as clients show it (licence.ts): in `/api/state`, `GET /api/licence`, and the `licence` event.
 * Mirrored by `LicenceStatus` in the Apple app's Models.swift.
 */
export interface LicenceStatus {
  plan: 'free' | 'pro';
  /** How many agents this Kansei may have, and how many environments the native app may keep. Null: no limit. */
  limits: { agents: number | null; environments: number | null };
  /** Who the key was sold to, as Polar has it. */
  email: string | null;
  /** The key's last six characters. The whole key never leaves the server. */
  keyEnding: string | null;
  /** The last time Polar said the key is good. */
  checkedAt: string | null;
  /** Pro keeps working without another check until then. */
  graceUntil: string | null;
  /** Why a saved key does not give Pro right now (revoked, or not checked for 30 days). */
  problem: string | null;
  /** Where to buy Kansei Pro. */
  upgradeUrl: string;
  /** This key may follow the dev release channel (licence.ts). Without it, clients offer only Stable and Beta. */
  devBuilds: boolean;
}

// ─── Paired devices (auth.ts, pairing.ts). Mirrored by `PairedDevice` and `PairingStatus` in Models.swift. ────────────

/** A paired device as Settings lists it on the hosting Mac. No key material. */
export interface DeviceRecord {
  id: string;
  label: string;
  platform: string;
  /** The RFC 7638 thumbprint of its public key. */
  keyId: string;
  enrolledAt: string;
  lastUsedAt: string | null;
  generation: number;
  revokedAt: string | null;
}

export type PairingState = 'none' | 'open' | 'claimed' | 'approved' | 'expired' | 'closed';
/** What the Mac's Settings shows while it pairs a device. */
export interface PairingStatus {
  state: PairingState;
  id?: string;
  expiresAt?: string;
  claim?: { id: string; label: string; platform: string; code: string };
}
