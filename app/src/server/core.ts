import { appOrigin, workspaceOrigin, type Config } from './config.ts';
import { Attachments } from './attachments.ts';
import { Auth } from './auth.ts';
import { Backend } from './backend.ts';
import { parseCommand } from './command-line.ts';
import { Store } from './db.ts';
import { Bus } from './events.ts';
import { checkAgent, type CheckResult, type RuntimeDefaults } from './models.ts';
import { launchLocalPath, type FileLauncher } from './files.ts';
import { Health } from './health.ts';
import { Licence } from './licence.ts';
import { Looks, withLookAccess } from './looks.ts';
import { Network } from './network.ts';
import { Pairing } from './pairing.ts';
import { Push } from './push.ts';
import { Runs } from './runs.ts';
import { Secrets } from './secrets.ts';
import { forgetTranscript } from './sessions.ts';
import { AppSettings } from './settings.ts';
import { StorageMeter } from './storage.ts';
import type { Agent, AgentKind, AgentState, LicenceStatus, LookAccess, PublicAgent, RunsOn, Settings, StorageInfo } from './types.ts';
import { Updates } from './updates.ts';
import { Usage } from './usage.ts';
import { Runtimes } from './runtimes.ts';
import { Workspace } from './workspace.ts';
import { VERSION } from '../version.ts';

/** Everything the server shares: storage, events, the workspace and the agent runs. */
/** Programs Kansei knows by name. Others are shown by their program's own name. */
const ACP_HARNESS: Record<string, string> = {
  hermes: 'Hermes', agy: 'Antigravity', 'cursor-agent': 'Cursor', gemini: 'Gemini', goose: 'Goose', opencode: 'OpenCode', kiro: 'Kiro', 'kiro-cli': 'Kiro',
  'claude-code-acp': 'Claude', 'claude-agent-acp': 'Claude', 'codex-acp': 'Codex',
};

/** The runtime a command starts, as people call it: "hermes -p default acp" is Hermes. Package runners
 * (npx, bunx, uvx…) are looked past to the package they run. */
export function programHarness(command: string, fallback: string): string {
  const { words } = parseCommand(command);
  let index = 0;
  if (/^(npx|bunx|pnpx|uvx|pipx)$/.test(words[0]?.split('/').pop() ?? '')) {
    index = 1;
    while (words[index]?.startsWith('-')) index++;
  }
  const word = words[index] ?? '';
  // "@zed-industries/claude-code-acp@1.2" is claude-code-acp; "/opt/bin/hermes" is hermes.
  const program = word.replace(/@[^/@]*$/, '').split('/').pop() ?? '';
  if (!program) return fallback;
  return ACP_HARNESS[program] ?? program.charAt(0).toUpperCase() + program.slice(1);
}

export class Core {
  readonly store: Store;
  /** This Kansei's identity, its paired devices and their sessions (auth.ts). */
  readonly auth: Auth;
  /** Pairing a device, and its sign-ins (pairing.ts). */
  readonly pairing: Pairing;
  readonly bus = new Bus();
  readonly workspace: Workspace;
  readonly attachments: Attachments;
  /** Measures the data folder for Settings → Storage. */
  readonly storageMeter: StorageMeter;
  readonly settings: AppSettings;
  readonly backend: Backend;
  readonly secrets: Secrets;
  readonly network: Network;
  readonly health: Health;
  readonly push: Push;
  /** Kansei Pro: the free version's limits, and the licence key that lifts them. */
  readonly licence: Licence;
  readonly updates: Updates;
  readonly usage: Usage;
  /** Each agent's CLI version and its updates. */
  readonly runtimes = new Runtimes();
  /** Pictures of the Workspace for the agents the owner lets see it. */
  readonly looks: Looks;
  readonly runs: Runs;
  /** The state each agent was last announced with, so a change in state can be announced again. */
  #announced = new Map<string, AgentState>();
  /** Each CLI runtime's own default model and effort, learned from its last check. */
  #defaults = new Map<AgentKind, RuntimeDefaults>();

  /** True when Kansei was started in the background by the Mac app (`--service`), which may restart it after an update. */
  service = false;
  /** Opens or reveals local files on this machine; overridable in tests. */
  fileLauncher: FileLauncher = launchLocalPath;

  constructor(readonly config: Config) {
    this.store = new Store(config.home);
    this.auth = new Auth(this.store);
    this.pairing = new Pairing(this.auth, config);
    this.workspace = new Workspace(config.home, this.bus);
    this.attachments = new Attachments(config.home, this.store);
    this.storageMeter = new StorageMeter(config.home, this.store.db.filename);
    this.settings = new AppSettings(config.home, this.store, this.bus);
    this.workspace.updateMode = () => this.settings.value.workspaceUpdates;
    // An open Workspace page waiting to reload follows a new choice straight away (stamped in order with its other news).
    this.workspace.noteMode(this.settings.value.workspaceUpdates);
    this.bus.subscribe((event) => { if (event.type === 'settings') this.workspace.noteMode((event.data as Settings).workspaceUpdates); });
    this.secrets = new Secrets(config.home, this.store);
    this.network = new Network(config, this.store);
    this.health = new Health(this.store, this.bus);
    this.push = new Push(this.store, this.bus);
    this.licence = new Licence(this.store, this.bus);
    this.settings.devBuilds = () => this.licence.devBuilds;
    this.updates = new Updates(config.updateUrl, VERSION, this.bus, { channel: this.settings.value.updateChannel, devFeed: () => this.devFeed() });
    // Not "message.upsert": an old message losing a value is not news, and must not mark the chat unread.
    this.secrets.onScrubbed = (messages) => { for (const message of messages) this.bus.emit('message.changed', message); };
    this.backend = new Backend(this.workspace, this.bus, this.secrets);
    this.looks = new Looks(this.bus, (id) => this.store.agent(id) ?? null, () => this.workspaceUrl, () => this.settings.value, () => this.workspace.root);
    this.runs = new Runs(this);
    this.usage = new Usage(config.home, () => this.store.agents(), undefined, this.bus, this.settings.value.cursorUsage);
    this.bus.subscribe((event) => { if (event.type === 'settings') this.usage.allowCursor((event.data as Settings).cursorUsage); });
  }

  /** The dev builds' feed and the token that opens it, while this Kansei's licence may follow the dev channel. */
  devFeed(): { url: string; token: string } | null {
    const token = this.licence.devFeedToken();
    return token && this.config.devUpdateUrl ? { url: this.config.devUpdateUrl, token } : null;
  }

  async start(): Promise<void> {
    // First, before a message from the owner can arrive.
    this.runs.restoreHeld();
    await this.workspace.init();
    this.attachments.sweep();
    this.workspace.watch();
    await this.backend.sync();
    // A new or removed server.ts should start or stop the backend without waiting for an agent turn.
    this.bus.subscribe((event) => { if (event.type === 'workspace.files') void this.backend.sync(); });
    // Re-filter the update feed immediately when the release channel changes in Settings.
    this.bus.subscribe((event) => {
      if (event.type === 'settings') this.updates.setChannel((event.data as Settings).updateChannel);
    });
    // Losing or gaining a key that may follow the dev channel changes which channel the settings say.
    let devBuilds = this.licence.devBuilds;
    this.bus.subscribe((event) => {
      if (event.type !== 'licence' || (event.data as LicenceStatus).devBuilds === devBuilds) return;
      devBuilds = (event.data as LicenceStatus).devBuilds;
      if (this.store.setting('updateChannel') === 'dev') this.settings.announce();
    });
    // A new, collected or failed message can change what the agent list shows for that agent.
    this.bus.subscribe((event) => {
      if (event.type !== 'message.upsert') return;
      const agent = this.store.agent((event.data as { agentId: string }).agentId);
      if (agent && this.agentState(agent) !== this.#announced.get(agent.id)) this.announceAgent(agent.id);
    });
    // Learn each runtime's defaults in the background, so the agent list can name them. Nothing waits for this.
    void this.refreshDefaults();
    // Reconnect to the sessions of agents that can start replies of their own (ACP), so none is missed.
    this.runs.attachAll();
    this.updates.start();
    // Checks the licence key in the background, at most once a day. Nothing waits for this.
    this.licence.start();
  }

  /** Checks each CLI runtime that has an agent, which also reads its defaults. */
  async refreshDefaults(): Promise<void> {
    const kinds = new Set(this.store.agents().map((agent) => agent.kind).filter((kind) => kind === 'claude-code' || kind === 'codex'));
    await Promise.all([...kinds].map(async (kind) => this.learnDefaults(kind, await checkAgent(kind, {}, this.workspace.root))));
    // Each ACP agent is its own program, so its defaults are its own.
    await Promise.all(this.store.agents().filter((agent) => agent.kind === 'acp').map(async (agent) => this.learnAcpDefaults(agent, await checkAgent('acp', agent.config, this.workspace.root))));
  }

  /** Keeps the defaults a check found, and shows them on the agents they apply to. */
  learnDefaults(kind: AgentKind, check: CheckResult): void {
    // An ACP agent's defaults are its own, not its kind's: see learnAcpDefaults.
    if (!check.ok || !check.defaults || kind === 'acp') return;
    const before = JSON.stringify(this.#defaults.get(kind) ?? null);
    this.#defaults.set(kind, check.defaults);
    if (before === JSON.stringify(check.defaults)) return;
    for (const agent of this.store.agents()) if (agent.kind === kind) this.announceAgent(agent.id);
  }

  /** An ACP agent's own default model and effort, learned from a check. */
  #acpDefaults = new Map<string, RuntimeDefaults>();
  learnAcpDefaults(agent: Agent, check: CheckResult): void {
    if (!check.ok || !check.defaults) return;
    const before = JSON.stringify(this.#acpDefaults.get(agent.id) ?? null);
    this.#acpDefaults.set(agent.id, check.defaults);
    if (before !== JSON.stringify(check.defaults)) this.announceAgent(agent.id);
  }

  /** The app an external agent last connected with, as it introduced itself over MCP. */
  noteMcpClient(agent: Agent, info: unknown): void {
    const client = info && typeof info === 'object' ? info as { name?: unknown; title?: unknown; version?: unknown } : {};
    const name = [client.title, client.name].find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim().slice(0, 60);
    if (!name) return;
    const version = typeof client.version === 'string' && /^[\w.+-]{1,20}$/.test(client.version) ? ` ${client.version}` : '';
    const app = name + version;
    if (this.store.setting(`mcpClient:${agent.id}`) === app) return;
    this.store.setSetting(`mcpClient:${agent.id}`, app);
    this.announceAgent(agent.id);
  }

  /** What the agent list says the agent runs on. */
  runsOn(agent: Agent): RunsOn {
    const { config } = agent;
    if (agent.kind === 'claude-code' || agent.kind === 'codex') {
      const defaults = this.#defaults.get(agent.kind) ?? {};
      const model = config.model ? config.modelLabel ?? defaults.modelNames?.[config.model] ?? config.model : defaults.model;
      const effort = config.effort ?? defaults.effort ?? defaults.modelEfforts?.[config.model ?? ''];
      return { harness: agent.kind === 'codex' ? 'Codex' : 'Claude', ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    }
    if (agent.kind === 'openai') {
      let host: string | undefined;
      try { host = config.baseUrl ? new URL(config.baseUrl).host : undefined; } catch { /* shown without a host */ }
      const model = config.modelLabel ?? config.model;
      return { harness: 'API', ...(model ? { model } : {}), ...(host ? { detail: host } : {}) };
    }
    if (agent.kind === 'acp') {
      const defaults = this.#acpDefaults.get(agent.id) ?? {};
      const { program } = parseCommand(config.command ?? '');
      const model = config.model ? config.modelLabel ?? defaults.modelNames?.[config.model] ?? config.model : defaults.model;
      const effort = config.effort ?? defaults.effort;
      const name = program?.split('/').pop();
      return { harness: programHarness(config.command ?? '', 'ACP'), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(name ? { detail: name } : {}) };
    }
    if (agent.kind === 'command') {
      // The program, without its folder or any VAR=value prefix.
      const { program } = parseCommand(config.command ?? '');
      return { harness: programHarness(config.command ?? '', 'Command'), ...(program ? { detail: program.split('/').pop()! } : {}) };
    }
    const app = this.store.setting(`mcpClient:${agent.id}`);
    return { harness: 'MCP', ...(app ? { app } : {}) };
  }

  stop(): void {
    this.updates.stop();
    this.licence.stop();
    this.looks.stop();
    this.push.stop();
    this.runs.stopAll();
    this.backend.stop();
    this.workspace.close();
    this.store.close();
  }

  /** Lets an agent see the Workspace, or not. Call this only for the owner (admin.ts, or a paired device in api.ts). */
  setLook(agentId: string, access: LookAccess): Agent | null {
    const agent = this.store.agent(agentId);
    if (!agent) return null;
    const updated = this.store.updateAgent(agentId, { config: withLookAccess(agent.config, access) });
    this.announceAgent(agentId);
    return updated;
  }

  get appUrl(): string { return appOrigin(this.config); }

  get workspaceUrl(): string { return workspaceOrigin(this.config); }

  /** The Workspace address to give a browser, matching the address it reached Kansei on. */
  workspaceUrlFor(request: Request): string {
    const { publicUrl, workspacePublicUrl } = this.config;
    return publicUrl && workspacePublicUrl && request.headers.get('host') === new URL(publicUrl).host ? workspacePublicUrl : this.workspaceUrl;
  }

  /** The MCP address agents started by Kansei use. They run on this machine, so it is always local. */
  mcpUrl(agent: Agent): string { return `${this.appUrl}/mcp/${agent.token}`; }

  /**
   * The MCP address shown for an external app. It may run on another device or in the cloud, so the most
   * widely reachable address wins: internet-facing, then private (tailnet), then local.
   */
  externalMcpUrl(agent: Agent): string {
    return `${this.config.mcpPublicUrl ?? this.config.publicUrl ?? this.appUrl}/mcp/${agent.token}`;
  }

  isLead(agent: Agent): boolean { return this.store.leadAgentId() === agent.id; }

  /**
   * Ends the agent's session: the next turn starts a new one. What Kansei knew of the old one (its id, how full it
   * was, the instructions it had) is forgotten, and the transcript its runtime kept of it is deleted.
   */
  dropSession(agent: Agent): void {
    this.store.updateAgent(agent.id, { sessionId: null, context: null, systemHash: null });
    this.runs.release(agent);
    forgetTranscript(agent.kind, agent.sessionId);
  }

  /** What Kansei keeps on disk. `days` asks what removing chat files older than that would free. */
  async storage(days: number): Promise<StorageInfo> {
    const chats = this.store.chatSizes();
    const old = this.attachments.olderThan(days);
    const files = { count: chats.reduce((sum, chat) => sum + chat.files, 0), bytes: chats.reduce((sum, chat) => sum + chat.bytes, 0) };
    return {
      database: this.store.databaseBytes(),
      files,
      chats,
      removable: { count: old.length, bytes: old.reduce((sum, file) => sum + file.size, 0) },
      // Without the bar if the folder could not be measured: the chats and the clean-up still work.
      ...await this.storageMeter.breakdown(files.bytes).then((breakdown) => ({ breakdown }), (error: unknown) => {
        console.error('Could not measure the storage:', error instanceof Error ? error.message : error);
        return {};
      }),
    };
  }

  agentState(agent: Agent): AgentState {
    if (this.runs.isAsking(agent.id)) return 'asking';
    if (this.runs.isBusy(agent.id)) return 'working';
    // An external app's questions stay open between its visits, and over a restart: the chat is where they are kept.
    // The owner's answer comes before the app's next visit.
    if (agent.kind === 'mcp' && this.store.hasOpenPrompt(agent.id)) return 'asking';
    if (agent.kind === 'mcp' && this.store.waitingMessages(agent.id).length) return 'waiting';
    const last = this.store.messages(agent.id, 1).at(-1);
    return last?.role === 'agent' && last.status === 'error' ? 'error' : 'idle';
  }

  /**
   * Whether the agent's runtime takes the owner's messages into a running turn (steering): Claude Code, Codex, and
   * Hermes over ACP (its `/steer` command). Other runtimes only read a message in a turn of its own.
   */
  steers(agent: Agent): boolean {
    if (agent.kind === 'claude-code' || agent.kind === 'codex') return true;
    return agent.kind === 'acp' && programHarness(agent.config.command ?? '', '') === 'Hermes';
  }

  /**
   * An agent as any client may see it. Without its MCP address, which is a password: whoever has it can act as the agent.
   * `ownersAgent` has that.
   */
  publicAgent(agent: Agent): PublicAgent {
    const { apiKey, webhookKey, ...config } = agent.config;
    return {
      id: agent.id, name: agent.name, kind: agent.kind, color: agent.color,
      config: { ...config, apiKeySet: Boolean(apiKey), webhookKeySet: Boolean(webhookKey) },
      busy: this.runs.isBusy(agent.id), steers: this.steers(agent), sendNow: this.runs.sendNowFor(agent), state: this.agentState(agent), runsOn: this.runsOn(agent), context: agent.context, createdAt: agent.createdAt,
    };
  }

  /** An agent as the owner sees it (`isOwner` in api.ts): an external app's MCP address too. */
  ownersAgent(agent: Agent): PublicAgent {
    return this.withAddress(this.publicAgent(agent), agent);
  }

  /** `shown` with the agent's MCP address, if it is an external app. */
  withAddress(shown: PublicAgent, agent: Agent | null = this.store.agent(shown.id)): PublicAgent {
    return agent?.kind === 'mcp' ? { ...shown, mcpUrl: this.externalMcpUrl(agent) } : shown;
  }

  announceAgent(agentId: string): void {
    const agent = this.store.agent(agentId);
    if (!agent) return;
    const shown = this.publicAgent(agent);
    this.#announced.set(agent.id, shown.state);
    this.bus.emit('agent.upsert', shown);
  }
}
