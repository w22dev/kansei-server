import { AttachmentError, MAX_ATTACHMENT_BYTES, isPlayable } from './attachments.ts';
import type { Core } from './core.ts';
import { localOriginsFor } from './config.ts';
import { checkLocalPaths, extValue, FileActionError, linkedImage, openLocalPath, previewableImage } from './files.ts';
import type { BusEvent } from './events.ts';
import { HealthError, MAX_HEALTH_BODY } from './health.ts';
import { LicenceError, machineName } from './licence.ts';
import { MAX_LOOK_BODY } from './looks.ts';
import { checkAgent } from './models.ts';
import { NetworkError } from './network.ts';
import { handlePairing } from './pairing.ts';
import { PushError } from './push.ts';
import { AnswerError, CancelError, RetryError, SessionError } from './runs.ts';
import { searchChat } from './search.ts';
import { SecretError } from './secrets.ts';
import { SettingsError } from './settings.ts';
import { MAX_BACKGROUND_BYTES, type Agent, type AgentConfig, type AgentKind, type DeviceRecord, type MessagePage, type PromptAnswer, type PublicAgent, type Quote } from './types.ts';
import { UpdateError } from './updates.ts';
import { WorkspaceError } from './workspace.ts';
import { BUILD, VERSION } from '../version.ts';

const KINDS: AgentKind[] = ['claude-code', 'codex', 'openai', 'command', 'acp', 'mcp'];

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const bad = (message: string) => new HttpError(400, message);
/** How many paths one /files/previewable request answers. */
const MAX_PREVIEW_CHECK = 100;
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

const optionalText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

/** How many messages a chat loads at a time. */
const PAGE = 100;
/** The ages Settings → Storage offers for removing old chat files, in days. */
const PRUNE_DAYS = [30, 90, 180, 365];
const pruneDays = (value: unknown): number => {
  const days = Number(value);
  if (!PRUNE_DAYS.includes(days)) throw bad(`Choose one of ${PRUNE_DAYS.join(', ')} days.`);
  return days;
};

/** Longest quote kept with a message. A longer reply is cut here; the agent still has the whole one in its chat. */
const MAX_QUOTE = 4000;

/**
 * The earlier message a new one replies to, given as `{ id, text? }`: `text` is a passage the owner selected in it,
 * otherwise the whole message is quoted. Only a message of the same chat can be quoted.
 */
function quoteOf(core: Core, agentId: string, raw: unknown): Quote | null {
  if (raw == null) return null;
  const input = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const quoted = typeof input.id === 'string' ? core.store.message(input.id) : null;
  if (!quoted || quoted.agentId !== agentId) throw bad('The message you replied to is not in this chat.');
  const whole = quoted.text.trim();
  const picked = optionalText(input.text, MAX_QUOTE);
  const excerpt = !!picked && picked !== whole;
  const text = excerpt ? picked : whole.length > MAX_QUOTE ? `${whole.slice(0, MAX_QUOTE)}…` : whole;
  if (!text) throw bad('That message has no text to reply to.');
  return { id: quoted.id, role: quoted.role, fromAgentId: quoted.fromAgentId, text, excerpt };
}

const LOOK_OWNER_ONLY = 'Only you can change what an agent may see: in the Kansei app on the Mac Kansei runs on, or on a paired device.';

/** Keeps only the settings that apply to this kind of agent. */
function cleanConfig(kind: AgentKind, raw: unknown, previous?: AgentConfig): AgentConfig {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const config: AgentConfig = {};
  if (input.health === true) config.health = true;
  // Only the owner changes what an agent may see (`Core.setLook`). Here it stays as it is, and a request to change it
  // is refused, so no one takes it to have worked.
  for (const field of ['look', 'lookHealth'] as const) {
    if (input[field] !== undefined && input[field] !== (previous?.[field] === true)) throw new HttpError(403, LOOK_OWNER_ONLY);
    if (previous?.[field]) config[field] = true;
  }
  if (kind !== 'command' && kind !== 'mcp') {
    const model = optionalText(input.model, 120);
    if (model) config.model = model;
    const modelLabel = optionalText(input.modelLabel, 80);
    if (model && modelLabel) config.modelLabel = modelLabel;
  }
  if (kind === 'claude-code' || kind === 'codex' || kind === 'acp') {
    config.shell = input.shell === true;
    // Passed to the CLI as one argument, so a plain word is all it may be.
    const effort = optionalText(input.effort, 20);
    if (effort) {
      if (!/^[a-z]+$/.test(effort)) throw bad('Choose an effort from the list.');
      config.effort = effort;
    }
  }
  if (kind === 'openai') {
    const baseUrl = optionalText(input.baseUrl, 300);
    if (!baseUrl || !/^https?:\/\//.test(baseUrl)) throw bad('Enter the API base URL, starting with http:// or https://.');
    config.baseUrl = baseUrl.replace(/\/+$/, '');
    // An empty key on edit means "keep the one already saved".
    const apiKey = optionalText(input.apiKey, 500) ?? previous?.apiKey;
    if (apiKey) config.apiKey = apiKey;
    config.tools = input.tools !== false;
  }
  if (kind === 'mcp') {
    const webhookUrl = optionalText(input.webhookUrl, 1000);
    if (webhookUrl) {
      let url: URL;
      try { url = new URL(webhookUrl); } catch { throw bad('The webhook URL is not a valid address.'); }
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw bad('The webhook URL must start with https:// so the key is sent encrypted.');
      config.webhookUrl = url.href;
      // An empty key on edit means "keep the one already saved".
      const webhookKey = optionalText(input.webhookKey, 1000) ?? previous?.webhookKey;
      if (webhookKey) config.webhookKey = webhookKey;
    }
  }
  if (kind === 'command' || kind === 'acp') {
    const command = optionalText(input.command, 1000);
    if (!command) throw bad(kind === 'acp' ? 'Enter the command that starts the agent, e.g. "hermes acp".' : 'Enter the command to run.');
    config.command = command;
  }
  return config;
}

function cleanName(core: Core, value: unknown, selfId?: string): string {
  const name = optionalText(value, 40);
  if (!name) throw bad('Give the agent a name.');
  const taken = core.store.agents().some((agent) => agent.id !== selfId && agent.name.toLowerCase() === name.toLowerCase());
  if (taken) throw bad(`You already have an agent named ${name}.`);
  return name;
}

function isLocalRequest(core: Core, request: Request): boolean {
  const local = localOriginsFor(core.config, 'app').map((origin) => new URL(origin).host);
  return local.includes(request.headers.get('host') ?? '');
}

/** A request a proxy (Tailscale Serve, Caddy, Cloudflare) passed on, which its headers tell: it came from elsewhere, whatever its Host says. */
const passedOn = (request: Request) => [...request.headers.keys()].some((name) => /^(forwarded|via|x-forwarded-.*|x-real-ip|tailscale-.*|cf-.*)$/.test(name));

/** A request from a program on this machine, not from a page in a browser (which says where its requests come from). */
const isLocalApp = (core: Core, request: Request) => isLocalRequest(core, request) && !passedOn(request) && !request.headers.has('sec-fetch-site') && !request.headers.has('origin');

/**
 * Whether a request can only come from this Mac: Kansei listens on loopback alone, the request came in under a loopback
 * address, and no proxy passed it on. A server bound to another interface, or a request under the public address
 * (Tailscale Serve keeps that Host), does not count.
 */
function fromThisMac(core: Core, request: Request): boolean {
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(core.config.host)) return false;
  const port = core.config.port;
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(request.headers.get('host') ?? '')) return false;
  return !passedOn(request);
}

/**
 * Whether a request may read the contents of files on this Mac (the chat's picture preview, /files/image), since Kansei
 * has no login to tell the owner's devices from anyone who can reach it.
 * TODO(t-uk92vh): once native device pairing lands, allow paired devices here too.
 */
const mayReadFiles = fromThisMac;

/**
 * Whether a request is the owner's, and so is told the external apps' MCP addresses: a paired device's, or one from this
 * Mac (the Mac app, which is not a paired device to its own Kansei, and the web UI opened there).
 */
const isOwner = (core: Core, request: Request, device: DeviceRecord | null) => device !== null || fromThisMac(core, request);

async function state(core: Core, request: Request, shown: (agent: Agent) => PublicAgent) {
  return {
    agents: core.store.agents().map(shown),
    leadAgentId: core.store.leadAgentId(),
    settings: core.settings.value,
    version: VERSION,
    build: BUILD,
    machine: machineName(),
    service: core.service,
    update: core.updates.info,
    licence: core.licence.status(),
    local: isLocalRequest(core, request),
    // Whether this client may preview picture files a message links to (mayReadFiles); otherwise it shows them as links.
    filePreviews: mayReadFiles(core, request),
    platform: process.platform,
    // Never the folder: no HTTP request proves it comes from the Mac Kansei runs on. The Mac app is told over the
    // administration channel (`workspace.location` in admin.ts). Empty rather than left out: installed apps need the field.
    workspace: { url: core.workspaceUrlFor(request), folder: '', backend: await core.backend.status() },
    installed: {
      claude: Boolean(Bun.which('claude')),
      codex: Boolean(Bun.which('codex')),
      antigravity: Boolean(Bun.which('agy')),
      hermes: Boolean(Bun.which('hermes')),
      cursor: Boolean(Bun.which('cursor-agent')),
    },
  };
}

/** A paired device's stream ends when the device is removed or its sessions end, as well as when it hangs up. */
function untilRemoved(core: Core, signal: AbortSignal, device: DeviceRecord): AbortSignal {
  const ended = new AbortController();
  const end = () => { stop(); ended.abort(); };
  const stop = core.auth.onSessionsEnded((id) => { if (id === device.id) end(); });
  if (signal.aborted) end(); else signal.addEventListener('abort', end, { once: true });
  return ended.signal;
}

function requireAgent(core: Core, id: string): Agent {
  const agent = core.store.agent(id);
  if (!agent) throw new HttpError(404, 'That agent no longer exists.');
  return agent;
}

async function route(request: Request, core: Core, path: string, device: DeviceRecord | null): Promise<Response> {
  const { store, bus } = core;
  const method = request.method;
  const body = async (): Promise<Record<string, unknown>> => {
    if (!request.headers.get('content-type')?.includes('application/json')) throw new HttpError(415, 'Send JSON.');
    const value = await request.json().catch(() => null);
    if (!value || typeof value !== 'object') throw bad('Send a JSON object.');
    return value as Record<string, unknown>;
  };
  let match: RegExpMatchArray | null;

  const owner = isOwner(core, request, device);
  const shown = (agent: Agent) => owner ? core.ownersAgent(agent) : core.publicAgent(agent);
  if (method === 'GET' && path === '/state') return json(await state(core, request, shown));
  if (method === 'GET' && path === '/events') {
    const signal = device ? untilRemoved(core, request.signal, device) : request.signal;
    // `?looks=1` is the Mac app on this Mac, which draws the Workspace for agents that look at it (looks.ts). Only its
    // own stream hears of those.
    const renderer = new URL(request.url).searchParams.get('looks') === '1' && isLocalApp(core, request) ? core.looks.connect() : null;
    const mine = (event: BusEvent) => !event.type.startsWith('workspace.look') || (renderer !== null && (event.data as { renderer: string }).renderer === renderer.id);
    const told = (event: BusEvent) => owner && event.type === 'agent.upsert' ? core.withAddress(event.data as PublicAgent) : event.data;
    return bus.sse(signal, mine, true, () => renderer?.close(), told);
  }
  if (method === 'GET' && path === '/updates') return json(core.updates.info);
  if (method === 'POST' && path === '/updates/check') return json(await core.updates.check({ manual: true }));
  // Usage limits of the subscriptions agents run on (usage.ts). `?open=1` is the usage dialog opening and `?refresh=1`
  // its Refresh button; without either, Antigravity is never asked. Nor is it for a page elsewhere (a Workspace page's
  // picture with this address, say): a browser says where a request comes from, and the native app sends no such header.
  if (method === 'GET' && path === '/usage') {
    const query = new URL(request.url).searchParams;
    const ours = (request.headers.get('sec-fetch-site') ?? 'same-origin') === 'same-origin';
    return json(await core.usage.report(!ours ? 'look' : query.get('refresh') === '1' ? 'refresh' : query.get('open') === '1' ? 'open' : 'look'));
  }

  if (method === 'POST' && path === '/agents') {
    const input = await body();
    const kind = input.kind as AgentKind;
    if (!KINDS.includes(kind)) throw bad('Choose what kind of agent this is.');
    // The free version's limit, before the check below spends time on an agent that cannot be added.
    core.licence.ensureRoomForAgent(store.agents().length);
    const name = cleanName(core, input.name);
    const config = cleanConfig(kind, input.config);
    // Connect only what works: the same check lists the models to choose from next.
    const check = await checkAgent(kind, config, core.workspace.root);
    if (!check.ok) throw bad(check.detail);
    core.learnDefaults(kind, check);
    // Again, in case another agent was added while this one was checked. Agents already there are never touched.
    core.licence.ensureRoomForAgent(store.agents().length);
    const agent = store.createAgent({ name, kind, config });
    if (kind === 'acp') core.learnAcpDefaults(agent, check);
    // The first agent becomes the lead, so there is always someone to coordinate.
    if (!store.leadAgentId()) { store.setSetting('leadAgentId', agent.id); bus.emit('lead', { leadAgentId: agent.id }); }
    core.announceAgent(agent.id);
    return json({ agent: shown(agent), check }, 201);
  }
  if (method === 'POST' && path === '/agents/test') {
    const input = await body();
    const kind = input.kind as AgentKind;
    if (!KINDS.includes(kind)) throw bad('Choose what kind of agent this is.');
    const saved = typeof input.id === 'string' ? store.agent(input.id) : undefined;
    const check = await checkAgent(kind, cleanConfig(kind, input.config, saved?.config), core.workspace.root);
    core.learnDefaults(kind, check);
    return json(check);
  }
  if (method === 'PATCH' && path === '/settings') {
    return json(core.settings.update(await body()));
  }
  if ((match = path.match(/^\/settings\/background(?:\/([^/]+))?$/))) {
    const [, image] = match;
    if (method === 'GET' && image) {
      const file = core.settings.background(image);
      if (!file || !(await file.exists())) throw new HttpError(404, 'That background is no longer available.');
      return new Response(file, { headers: {
        'content-type': file.type, 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'cache-control': 'private, max-age=31536000, immutable',
      } });
    }
    if (method === 'PUT' && !image) {
      if (!request.headers.get('content-type')?.startsWith('image/')) throw new HttpError(415, 'Send an image.');
      if (Number(request.headers.get('content-length')) > MAX_BACKGROUND_BYTES) throw new HttpError(413, 'Choose an image up to 10 MB.');
      return json(await core.settings.setBackground(await request.blob()));
    }
    if (method === 'DELETE' && !image) return json(await core.settings.setBackground(null));
  }
  if (path === '/network') {
    if (method === 'GET') return json(await core.network.info());
    if (method === 'PUT') {
      // Only from this machine: these addresses decide which other devices Kansei answers.
      if (!isLocalRequest(core, request)) throw new HttpError(403, 'Change these addresses on the Mac Kansei runs on.');
      core.network.set(await body());
      // The address an external app connects to follows these.
      for (const agent of store.agents()) if (agent.kind === 'mcp') core.announceAgent(agent.id);
      return json(await core.network.info());
    }
  }
  // Apple Health: the iPhone or iPad app sends it (see health.ts); every client shows what is there and can delete it.
  if (path === '/health') {
    if (method === 'GET') return json(core.health.status());
    if (method === 'POST') {
      if (Number(request.headers.get('content-length') ?? 0) > MAX_HEALTH_BODY) throw new HttpError(413, 'Send health data in smaller pieces.');
      return json(core.health.ingest(await body()));
    }
    if (method === 'DELETE') {
      const status = core.health.clear();
      core.storageMeter.invalidate();
      return json(status);
    }
  }
  // Push notifications to the iPhone and iPad app (see push.ts).
  if (path === '/push') {
    if (method === 'GET') return json(core.push.status());
    if (method === 'PATCH') return json(core.push.update(await body()));
  }
  if (path === '/push/key') {
    // Only from this machine: whoever holds the key can send notifications in Kansei's name.
    if (!isLocalRequest(core, request)) throw new HttpError(403, 'Set the APNs key on the Mac Kansei runs on.');
    if (method === 'PUT') return json(await core.push.setKey(await body()));
    if (method === 'DELETE') return json(core.push.removeKey());
  }
  if (method === 'POST' && path === '/push/devices') return json(core.push.register(await body()));
  if (method === 'DELETE' && (match = path.match(/^\/push\/devices\/([^/]+)$/))) return json(core.push.unregister(decodeURIComponent(match[1]!)));
  if (method === 'POST' && path === '/push/test') return json(await core.push.test(optionalText((await body()).device, 100)));
  // A client says the owner is using Kansei on it right now, so nothing needs to be pushed to their other devices.
  if (method === 'POST' && path === '/presence') {
    core.push.seen();
    // So the usage limits are ready, not read only once someone asks for them (Antigravity's are: see usage.ts).
    core.usage.warm();
    return json({ ok: true });
  }
  // Kansei Pro (licence.ts): the state, activating a key for this Mac, and freeing this Mac's activation.
  if (path === '/licence') {
    if (method === 'GET') return json(core.licence.status());
    if (method === 'POST') return json(await core.licence.activate(await body()));
    if (method === 'DELETE') return json(await core.licence.deactivate());
  }
  // The dev builds' feed and its token, for the Mac app's own updater (Sparkle). Only on this Mac, and only for a dev key.
  if (method === 'GET' && path === '/licence/dev-feed') {
    if (!isLocalRequest(core, request)) throw new HttpError(403, 'Only the Mac Kansei runs on can follow dev builds.');
    const feed = core.devFeed();
    if (!feed) throw new HttpError(404, 'This licence does not follow dev builds.');
    return json(feed);
  }
  if (method === 'POST' && path === '/lead') {
    const input = await body();
    const agent = requireAgent(core, String(input.agentId ?? ''));
    store.setSetting('leadAgentId', agent.id);
    bus.emit('lead', { leadAgentId: agent.id });
    return json({ leadAgentId: agent.id });
  }

  // The order of the agent list, as the owner dragged it.
  if (method === 'POST' && path === '/agents/order') {
    const input = await body();
    if (!Array.isArray(input.ids)) throw bad('Send the agents\' ids in their new order.');
    store.reorderAgents(input.ids.map(String));
    const ids = store.agents().map((agent) => agent.id);
    bus.emit('agents.order', { ids });
    return json({ ids });
  }

  if ((match = path.match(/^\/agents\/([^/]+)$/))) {
    const agent = requireAgent(core, match[1]!);
    if (method === 'PATCH') {
      const input = await body();
      // Read again: the owner may have changed what it may see while the body was on its way.
      const { config } = requireAgent(core, agent.id);
      const updated = store.updateAgent(agent.id, {
        ...(input.name !== undefined ? { name: cleanName(core, input.name, agent.id) } : {}),
        ...(input.config !== undefined ? { config: cleanConfig(agent.kind, input.config, config) } : {}),
      });
      core.announceAgent(agent.id);
      return json(shown(updated!));
    }
    if (method === 'DELETE') {
      core.runs.stop(agent.id);
      const wasLead = core.isLead(agent);
      core.dropSession(agent);
      core.runs.forgetHeld(agent.id);
      core.runs.closePrompts(agent.id);
      store.deleteAgent(agent.id);
      core.attachments.removeChat(agent.id);
      core.storageMeter.invalidate();
      bus.emit('agent.remove', { id: agent.id });
      if (wasLead) {
        // Hand the lead role to the next agent so cross-chat tools keep working.
        const next = store.agents()[0];
        if (next) store.setSetting('leadAgentId', next.id);
        bus.emit('lead', { leadAgentId: next?.id ?? null });
      }
      return json({ ok: true });
    }
  }
  // What an agent may see of the Workspace. The owner's own: a paired device asks here, and the Mac app through its
  // broker (admin.ts). Kansei cannot tell the owner's browser from any other local program, so the web UI cannot.
  if (method === 'PUT' && (match = path.match(/^\/agents\/([^/]+)\/look$/))) {
    if (!device) throw new HttpError(403, LOOK_OWNER_ONLY);
    const { access } = await body();
    // The device may have been removed while the body was on its way.
    const now = core.auth.device(device.id);
    if (!now || now.revokedAt || now.generation !== device.generation) throw new HttpError(403, LOOK_OWNER_ONLY);
    if (access !== 'off' && access !== 'workspace' && access !== 'health') throw bad('Send what the agent may see.');
    if (!core.setLook(match[1]!, access)) throw new HttpError(404, 'That agent no longer exists.');
    return json(shown(requireAgent(core, match[1]!)));
  }
  if (method === 'GET' && (match = path.match(/^\/agents\/([^/]+)\/models$/))) {
    const agent = requireAgent(core, match[1]!);
    const check = await checkAgent(agent.kind, agent.config, core.workspace.root);
    core.learnDefaults(agent.kind, check);
    if (agent.kind === 'acp') core.learnAcpDefaults(agent, check);
    return json(check);
  }
  // The CLI the agent runs on: its version and whether a newer one is out (runtimes.ts). `?refresh=1` looks again.
  if (method === 'GET' && (match = path.match(/^\/agents\/([^/]+)\/runtime$/))) {
    const agent = requireAgent(core, match[1]!);
    return json({ runtime: await core.runtimes.version(agent, new URL(request.url).searchParams.get('refresh') === '1') });
  }
  if (method === 'POST' && (match = path.match(/^\/agents\/([^/]+)\/runtime\/update$/))) {
    const agent = requireAgent(core, match[1]!);
    try { return json(await core.runtimes.update(agent)); } catch (error) { throw bad(error instanceof Error ? error.message : 'Could not update.'); }
  }
  if ((match = path.match(/^\/agents\/([^/]+)\/messages$/))) {
    const agent = requireAgent(core, match[1]!);
    // The newest page of the chat; `before=<seq>` pages back from that message; `since=<seq>` is everything from
    // that message on, for jumping to an old message without leaving a gap in the chat.
    if (method === 'GET') {
      const query = new URL(request.url).searchParams;
      const seq = (name: string) => { const value = Number(query.get(name)); return query.has(name) && Number.isSafeInteger(value) && value > 0 ? value : undefined; };
      const since = seq('since');
      // Read in one go, with nothing awaited, so the page shows exactly the events up to `event` (`Bus.last`): a
      // reply streaming now has every delta, step and part sent so far, and none after.
      const event = bus.last;
      const found = since !== undefined ? store.messagesSince(agent.id, since) : store.messages(agent.id, PAGE, seq('before'));
      const live = core.runs.liveMessage(agent.id);
      const messages = found.map((message) => (live && message.id === live.id ? { ...message, text: live.text, activity: live.activity, parts: live.parts } : message));
      const first = messages[0];
      return json({ messages, more: first ? store.hasEarlier(agent.id, first.seq) : false, event } satisfies MessagePage);
    }
    if (method === 'POST') {
      const input = await body();
      const text = optionalText(input.text, 100_000) ?? '';
      const quote = quoteOf(core, agent.id, input.quote);
      const attachments = core.attachments.claim(agent.id, input.attachments);
      if (!text && !attachments.length) throw bad('Write a message first.');
      const { message } = core.runs.send(agent.id, text, undefined, attachments, quote, input.queue === true ? 'queue' : 'steer');
      return json({ message }, 201);
    }
  }
  // Files are uploaded to a chat first, then sent with a message by id.
  if (method === 'POST' && (match = path.match(/^\/agents\/([^/]+)\/attachments$/))) {
    const agent = requireAgent(core, match[1]!);
    if (Number(request.headers.get('content-length') ?? 0) > MAX_ATTACHMENT_BYTES + 64 * 1024) throw new HttpError(413, 'That file is too large. The limit is 25 MB.');
    const form = await request.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File)) throw bad('Send the file as form data, in a field named "file".');
    const { id, name, type, size } = await core.attachments.save(agent.id, file);
    return json({ attachment: { id, name, type, size } }, 201);
  }
  // Finds a chat's messages by their words, across its whole history: { matches: [{ id, seq }] }, oldest first.
  if (method === 'GET' && (match = path.match(/^\/agents\/([^/]+)\/search$/))) {
    const agent = requireAgent(core, match[1]!);
    return json({ matches: searchChat(store.searchRows(agent.id), new URL(request.url).searchParams.get('q') ?? '') });
  }
  if ((match = path.match(/^\/attachments\/([0-9a-f-]{36})$/))) {
    const attachment = store.attachment(match[1]!);
    if (!attachment) throw new HttpError(404, 'That attachment no longer exists.');
    if (method === 'GET') {
      if (attachment.removed) throw new HttpError(410, 'That file was removed to save space.');
      const file = Bun.file(core.attachments.path(attachment));
      if (!(await file.exists())) throw new HttpError(404, 'That attachment no longer exists.');
      // Only plain images, video and sound are shown in the page. Anything else (HTML, SVG, PDF…) is a download, so a
      // file can never run as a page on Kansei's own address.
      const inline = isPlayable(attachment);
      const headers: Record<string, string> = {
        'content-type': inline ? attachment.type : 'application/octet-stream',
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, max-age=31536000, immutable',
        'accept-ranges': 'bytes',
      };
      // Video and sound are fetched in pieces, which is how a player seeks.
      const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
      if (range && (range[1] || range[2])) {
        const size = file.size;
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
        return new Response(file.slice(start, end + 1), { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
      }
      return new Response(file, { headers });
    }
    if (method === 'DELETE') {
      // Only an upload that has not been sent yet can be taken back.
      if (attachment.messageId) throw new HttpError(409, 'That file was already sent.');
      core.attachments.remove(attachment);
      return json({ ok: true });
    }
  }
  // The owner answers an agent's prompt: { answers: { [questionId]: { options, text } } }, or { dismiss: true }.
  if (method === 'POST' && (match = path.match(/^\/messages\/([^/]+)\/prompts\/([^/]+)$/))) {
    const input = await body();
    if (input.dismiss === true) return json({ part: core.runs.answer(match[1]!, match[2]!, null) });
    const raw = input.answers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Send the answers.');
    const answers: Record<string, PromptAnswer> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const answer = (value && typeof value === 'object' ? value : {}) as { options?: unknown; text?: unknown };
      const { options = [], text: typed } = answer;
      // Refused rather than cut or dropped: the owner must be told when their answer does not reach the agent as given.
      if (!Array.isArray(options) || !options.every((option): option is string => typeof option === 'string')) throw bad('The choices must be a list of ids.');
      if (typed !== undefined && typed !== null && typeof typed !== 'string') throw bad('A typed answer must be text.');
      if (typeof typed === 'string' && typed.length > 20_000) throw bad('That answer is too long. The limit is 20,000 characters.');
      // As typed: a form's text field gets it with its spaces. `answer` drops them anywhere else.
      answers[id] = { options, ...(typed ? { text: typed } : {}) };
    }
    return json({ part: core.runs.answer(match[1]!, match[2]!, answers) });
  }
  if (method === 'POST' && (match = path.match(/^\/messages\/([^/]+)\/retry$/))) {
    return json({ message: core.runs.retry(match[1]!).message });
  }
  // Takes back a message the agent has not picked up yet (queued, or not collected by an external app).
  // With { edit: true } its files are kept, unsent, for the message box to send again with the edited message.
  if (method === 'POST' && (match = path.match(/^\/messages\/([^/]+)\/cancel$/))) {
    const input = await body();
    return json({ message: core.runs.cancel(match[1]!, input.edit === true) });
  }
  // Sends again a message of the owner's that was not delivered (a turn ended or Kansei stopped before the agent read it).
  if (method === 'POST' && (match = path.match(/^\/messages\/([^/]+)\/resend$/))) {
    return json({ message: core.runs.resend(match[1]!).message });
  }
  // Sends a queued message into the agent's running turn now, instead of after it.
  if (method === 'POST' && (match = path.match(/^\/messages\/([^/]+)\/send-now$/))) {
    return json({ message: await core.runs.sendNow(match[1]!) });
  }
  if (method === 'POST' && (match = path.match(/^\/agents\/([^/]+)\/stop$/))) {
    return json({ stopped: core.runs.stop(requireAgent(core, match[1]!).id) });
  }
  // Starts a new session and keeps the chat: { notes: false } starts it blank instead of from handoff notes.
  if (method === 'POST' && (match = path.match(/^\/agents\/([^/]+)\/session$/))) {
    const agent = requireAgent(core, match[1]!);
    const input = await body();
    return json({ message: core.runs.newSession(agent.id, input.notes !== false) }, 201);
  }
  if (method === 'POST' && (match = path.match(/^\/agents\/([^/]+)\/clear$/))) {
    const agent = requireAgent(core, match[1]!);
    if (core.runs.isBusy(agent.id)) throw new HttpError(409, `${agent.name} is working. Stop it first.`);
    core.runs.forgetHeld(agent.id);
    core.runs.closePrompts(agent.id);
    store.clearMessages(agent.id);
    core.storageMeter.invalidate();
    core.attachments.removeChat(agent.id);
    core.dropSession(agent);
    core.announceAgent(agent.id);
    bus.emit('chat.cleared', { agentId: agent.id });
    return json({ ok: true });
  }

  // What Kansei keeps on disk, and what removing chat files older than `days` would free.
  if (method === 'GET' && path === '/storage') return json(await core.storage(pruneDays(new URL(request.url).searchParams.get('days') ?? PRUNE_DAYS[1])));
  if (method === 'POST' && path === '/storage/prune') {
    const days = pruneDays((await body()).days);
    const { count, bytes, changed } = core.attachments.prune(days);
    core.storageMeter.invalidate();
    // Not "message.upsert": an old message losing a file is not news, and must not mark the chat unread.
    for (const message of changed) bus.emit('message.changed', message);
    return json({ removed: { count, bytes }, storage: await core.storage(days) });
  }

  // Saved secrets: names only. The owner can add one here as well as through an agent's request.
  if (method === 'GET' && path === '/secrets') return json({ secrets: core.secrets.list() });
  if ((match = path.match(/^\/secrets\/([^/]+)$/))) {
    const name = decodeURIComponent(match[1]!);
    if (method === 'PUT') {
      const input = await body();
      const value = typeof input.value === 'string' ? input.value.trim() : '';
      if (!value) throw bad('Enter the secret\'s value.');
      const secret = core.secrets.set(name, value, { ...(optionalText(input.description, 500) ? { description: optionalText(input.description, 500)! } : {}) });
      bus.emit('secrets', core.secrets.list());
      void core.backend.restart();
      return json({ secret });
    }
    if (method === 'DELETE') {
      if (!core.secrets.remove(name)) throw new HttpError(404, 'There is no secret with that name.');
      bus.emit('secrets', core.secrets.list());
      void core.backend.restart();
      return json({ ok: true });
    }
  }
  if (method === 'GET' && path === '/workspace/history') return json({ commits: await core.workspace.versions.log(200) });
  if (method === 'GET' && (match = path.match(/^\/workspace\/versions\/([0-9a-f]{7,40})$/))) {
    return json({ diff: await core.workspace.versions.diff(match[1]!) });
  }
  if (method === 'POST' && path === '/workspace/restore') {
    const hash = String((await body()).hash ?? '');
    const commit = await core.workspace.restore(hash);
    await core.backend.sync();
    return json({ commit });
  }
  if (method === 'GET' && path === '/workspace/files') return json({ files: core.workspace.tree() });
  if (method === 'GET' && path === '/workspace/file') {
    const file = new URL(request.url).searchParams.get('path') ?? '';
    return json({ path: file, content: core.workspace.read(file) });
  }
  if (method === 'GET' && path === '/workspace/logs') {
    return json({ backend: await core.backend.status(), logs: core.backend.logs.slice(-200), pageErrors: core.workspace.pageErrors });
  }
  // The Mac app's picture for an agent that looks at the Workspace, or why there is none (looks.ts).
  if (method === 'POST' && (match = path.match(/^\/workspace\/looks\/([0-9a-f-]{36})$/))) {
    if (!isLocalApp(core, request)) throw new HttpError(403, 'Only the Kansei app on this Mac draws the Workspace.');
    if (Number(request.headers.get('content-length') ?? 0) > MAX_LOOK_BODY) throw new HttpError(413, 'That picture is too large.');
    if (!core.looks.answer(match[1]!, await body())) throw new HttpError(404, 'Nothing is waiting for this picture any more.');
    return json({ ok: true });
  }
  // Files a chat names. These answers name a file as the request did and never say where it is (NamedFile in files.ts).
  if (method === 'POST' && path === '/files/check') {
    if (!isLocalRequest(core, request)) throw new HttpError(403, 'Files can only be checked on the machine Kansei runs on.');
    const input = await body();
    return json({ files: checkLocalPaths(input.paths, core.workspace.root) });
  }
  // A picture on this machine that a message links to, for the chat's preview. Only for a page on this Mac with Kansei
  // on loopback (mayReadFiles, see t-uk92vh), and only a file that message names (see linkedImage).
  if (method === 'GET' && path === '/files/image') {
    if (!mayReadFiles(core, request)) throw new HttpError(403, 'Files can only be previewed on the Mac Kansei runs on.');
    const site = request.headers.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site requests are not allowed');
    const query = new URL(request.url).searchParams;
    const messageId = query.get('message');
    const image = linkedImage(query.get('path'), messageId ? store.message(messageId) : null, core.workspace.root);
    return new Response(image.bytes, {
      headers: {
        'content-type': image.type,
        'content-disposition': `inline; filename*=${extValue(image.name)}`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'no-store',
      },
    });
  }
  // Which of the picture files a message links to /files/image would serve (previewableImage, the same checks): the chat
  // shows only those as pictures. Same rule as /files/image for who may ask.
  if (method === 'POST' && path === '/files/previewable') {
    if (!mayReadFiles(core, request)) throw new HttpError(403, 'Files can only be previewed on the Mac Kansei runs on.');
    const input = await body();
    if (!Array.isArray(input.paths)) throw bad('Send an array of file paths.');
    const message = typeof input.message === 'string' ? store.message(input.message) : null;
    // At most 100 a request. `checked` says which were answered: a client asks again about the rest, and never takes
    // a path it was not answered about as refused.
    const checked = [...new Set(input.paths.filter((each): each is string => typeof each === 'string'))].slice(0, MAX_PREVIEW_CHECK);
    return json({ checked, previewable: checked.filter((each) => previewableImage(each, message, core.workspace.root)) });
  }
  if (method === 'POST' && path === '/files/open') {
    if (!isLocalRequest(core, request)) throw new HttpError(403, 'Files can only be opened on the machine Kansei runs on.');
    const input = await body();
    return json({ ok: true, ...await openLocalPath(input.path, 'open', core.workspace.root, core.fileLauncher) });
  }
  if (method === 'POST' && path === '/files/reveal') {
    if (!isLocalRequest(core, request)) throw new HttpError(403, 'Files can only be revealed on the machine Kansei runs on.');
    const input = await body();
    return json({ ok: true, ...await openLocalPath(input.path, 'reveal', core.workspace.root, core.fileLauncher) });
  }
  throw new HttpError(404, 'Not found.');
}

/** The JSON API the Kansei UI talks to. */
export async function handleApi(request: Request, core: Core, path: string): Promise<Response> {
  try {
    const pairing = await handlePairing(request, core, path);
    if (pairing) return pairing;
    // A paired device names itself with its session, and is refused when that has ended or the device was removed.
    // A request without one is answered as it always was: devices that are not paired yet keep working.
    const session = /^Bearer (kss_.*)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    const device = session === undefined ? null : core.auth.verify(session, 'app')?.device ?? null;
    if (session !== undefined && !device) return json({ error: 'This device’s session has ended.', code: 'session' }, 401);
    return await route(request, core, path, device);
  } catch (error) {
    // The free version's limit says where to upgrade, so clients can offer it.
    if (error instanceof LicenceError) return json({ error: error.message, ...(error.code ? { code: error.code, upgradeUrl: core.licence.polar.checkoutUrl } : {}) }, error.status);
    if (error instanceof HttpError || error instanceof UpdateError || error instanceof RetryError || error instanceof CancelError || error instanceof AnswerError || error instanceof SessionError || error instanceof FileActionError || error instanceof PushError) return json({ error: error.message }, error.status);
    if (error instanceof WorkspaceError || error instanceof AttachmentError || error instanceof SecretError || error instanceof SettingsError || error instanceof NetworkError || error instanceof HealthError) return json({ error: error.message }, 400);
    console.error(error);
    return json({ error: error instanceof Error ? error.message : 'Something went wrong.' }, 500);
  }
}
