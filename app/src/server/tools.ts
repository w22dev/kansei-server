import { statSync } from 'node:fs';
import type { ToolDefinition, ToolSet } from './adapters/types.ts';
import { LOOK_STEP } from './adapters/util.ts';
import { AttachmentError, formatSize, isImage, isText } from './attachments.ts';
import { attachmentNote, quoteNote } from './context.ts';
import type { Core } from './core.ts';
import { HealthError, healthTools } from './health.ts';
import { InteractError, interactTools } from './interact.ts';
import { LOOK_SIZE, LookError, LOOKS_PER_MINUTE } from './looks.ts';
import { describeOutcome } from './runs.ts';
import { SettingsError } from './settings.ts';
import { APPEARANCES, BACKGROUND_PANES, MAX_BACKGROUND_BLUR, THEMES, UI_FONTS, type Agent, type Message } from './types.ts';
import { WorkspaceError } from './workspace.ts';

export const KIND_LABEL: Record<Agent['kind'], string> = {
  'claude-code': 'Claude Code', codex: 'Codex', openai: 'API', command: 'Command line', acp: 'ACP', mcp: 'External app',
};

/** What a tool hands back: text, or text plus MCP content blocks when the result is an image or a file. */
type Output = string | { text: string; content: unknown[] };
type Handler = (args: Record<string, unknown>) => Promise<Output> | Output;

/** The largest attachment sent to an external app in one tool result. */
const MAX_SENT_ATTACHMENT = 10 * 1024 * 1024;
interface Tool extends ToolDefinition { handler: Handler }

class ToolError extends Error {}

/** Tools whose results are not searched for saved secrets. */
const RAW_RESULTS = new Set(['read_secret', 'workspace_read_file']);

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`"${name}" is required.`);
  return value;
};
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}… [truncated]` : value);
const when = (iso: string) => new Date(iso).toLocaleString('en-CA', { hour12: false }).slice(0, 17).replace(',', '');
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
/** How one pane covers the window background (see PaneEffects in types.ts). */
const PANE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    tint: { type: ['string', 'null'], description: 'Tint colour as #rrggbb, or null for the theme\'s colour for this pane. A tint shows even without a background image.' },
    opacity: { type: 'integer', minimum: 0, maximum: 100, description: 'How much the tint covers the background: 0 shows the image as it is, 100 hides it.' },
    blur: { type: 'integer', minimum: 0, maximum: MAX_BACKGROUND_BLUR, description: 'Blur of the background behind this pane, in px.' },
    glass: { type: 'boolean', description: 'Frosted glass: extra blur, more colour and a sheen.' },
  },
};

/** One chat message as a line of transcript for `reader`, naming who said it and listing any attached files. */
export function transcriptLine(core: Core, thread: Agent, message: Message, reader: Agent): string {
  if (message.role === 'session') {
    const notes = message.status === 'done' && message.text.trim() ? ` It began with these handoff notes from the session before:\n${clip(message.text, 4000)}` : ` ${thread.name} remembers nothing from before this point unless it is in the Workspace.`;
    return `[${when(message.createdAt)}] The owner started a new session for ${thread.name}.${message.status === 'done' ? notes : ''}`;
  }
  let speaker = 'Owner';
  if (message.role === 'agent') speaker = thread.name;
  if (message.role === 'peer') {
    const from = core.store.agent(message.fromAgentId ?? '');
    speaker = `${from?.name ?? 'Another agent'}${from && core.isLead(from) ? ' (lead)' : ''} to ${thread.name}`;
  }
  const state = message.status === 'error' ? ` [failed: ${message.error ?? 'error'}]` : message.status === 'streaming' ? ' [still writing]' : '';
  const files = attachmentNote(core, reader, message);
  const shown = partsNote(message);
  const quote = quoteNote(core, reader, message, 600);
  return `[${when(message.createdAt)}] ${speaker}: ${quote ? `${quote}\n` : ''}${clip(message.text, 4000)}${state}${shown ? `\n${shown}` : ''}${files ? `\n${files}` : ''}`;
}

/** What an agent showed or asked in a reply besides its text, in words. */
export function partsNote(message: Message): string {
  return message.parts.map((part) => {
    if (part.type === 'prompt') return describeOutcome(part);
    if (part.type === 'card') return `[Card: ${[part.title, part.body?.slice(0, 300)].filter(Boolean).join(' — ')}]`;
    if (part.type === 'code') return `[Code${part.title ? ` ${part.title}` : ''}:\n${part.code.slice(0, 1500)}]`;
    return `[Showed ${part.file.name}${part.caption ? `: ${part.caption}` : ''}]`;
  }).join('\n');
}

/**
 * Shows an agent the Workspace as the owner sees it. Every agent's set has the tool, but only an agent allowed to look
 * (`config.look`) is offered it, and each call reads the setting afresh: a turn may have begun before it was turned off.
 */
function lookTool(core: Core, self: Agent): Tool {
  return {
    name: 'look_at_workspace',
    description: `Shows you a picture of the Workspace as the owner sees it: their theme, light or dark, and the size of their Workspace pane. Use it to check how your changes look. It is drawn from a separate copy of the page that saves nothing, so it never touches what the owner is doing, and you cannot click or type in it. Up to ${LOOKS_PER_MINUTE} times a minute. The owner sees each time you look. It needs the Kansei Mac app open on the owner's Mac.`,
    inputSchema: object({
      space: { type: 'string', description: 'The id of a space on the Workspace canvas, for example "main". Default: the space the owner has open.' },
      path: { type: 'string', description: 'A page of the Workspace, for example "/classic.html". Default: the page the owner has open.' },
      width: { type: 'integer', minimum: LOOK_SIZE.minWidth, maximum: LOOK_SIZE.maxWidth, description: "Width in pixels. Default: the owner's Workspace pane, or 1280 if it is not open." },
      height: { type: 'integer', minimum: LOOK_SIZE.minHeight, maximum: LOOK_SIZE.maxHeight, description: "Height in pixels. Default: the owner's Workspace pane, or 800 if it is not open." },
    }),
    handler: async (args) => {
      if (core.runs.isHandingOff(self.id)) throw new ToolError('Not while you write your handoff notes.');
      try {
        const seen = await core.looks.look(self.id, args);
        core.runs.note(self.id, { label: LOOK_STEP, detail: `${seen.space ? `${seen.space} space` : seen.path}, ${seen.width}×${seen.height}` });
        return {
          text: seen.description,
          content: [{ type: 'text', text: seen.description }, { type: 'image', data: seen.png.toString('base64'), mimeType: 'image/png' }],
        };
      } catch (error) {
        // The owner sees a look that failed too.
        if (error instanceof LookError) core.runs.note(self.id, { label: 'Tried to look at the Workspace', detail: error.message.split('. ')[0]!.replace(/\.$/, '').slice(0, 120) });
        throw error;
      }
    },
  };
}

function workspaceTools(core: Core, fileTools: boolean): Tool[] {
  const { workspace, backend } = core;
  const tree = () => workspace.tree().map((file) => `${file.path} (${file.size} bytes)`).join('\n') || '(empty)';
  const tools: Tool[] = [
    {
      name: 'workspace_info',
      description: 'Describes the Workspace the owner sees in the main pane: its folder, URL, files, backend state and any script errors on the page.',
      inputSchema: object({}),
      handler: async () => {
        const status = await backend.status();
        const errors = workspace.pageErrors.slice(-5).map((error) => `- ${error.message}${error.source ? ` (${error.source})` : ''}${error.page ? ` [in frame ${error.page}]` : ''}`).join('\n');
        return [
          `Folder: ${workspace.root}`, `URL: ${core.workspaceUrl}`,
          `Backend: ${status.state === 'none' ? 'none (no server.ts)' : `${status.entry} is ${status.state}`}`,
          `Page script errors since the last change:\n${errors || 'none'}`, `Files:\n${tree()}`,
        ].join('\n');
      },
    },
    {
      name: 'workspace_history',
      description: 'Lists recent saved versions of the Workspace: who changed it, when, and which files.',
      inputSchema: object({ limit: { type: 'number', description: 'How many versions to list. Default 15.' } }),
      handler: async (args) => {
        const commits = await workspace.versions.log(Math.min(Number(args.limit) || 15, 50));
        return commits.map((commit) => `${commit.hash.slice(0, 7)} ${when(commit.date)} ${commit.author}: ${commit.subject} [${commit.files.map((file) => file.path).join(', ')}]`).join('\n') || 'No versions yet.';
      },
    },
    {
      name: 'workspace_logs',
      description: 'Shows recent output from the workspace backend (server.ts) and recent script errors on the page. Use it to debug.',
      inputSchema: object({}),
      handler: () => {
        const errors = workspace.pageErrors.map((error) => `${error.at} ${error.message}${error.source ? ` (${error.source})` : ''}${error.page ? ` [in frame ${error.page}]` : ''}`).join('\n');
        return `Backend output:\n${backend.logs.slice(-60).join('\n') || '(none)'}\n\nPage script errors:\n${errors || '(none)'}`;
      },
    },
  ];
  if (!fileTools) return tools;
  return [
    ...tools,
    {
      name: 'workspace_list_files', description: 'Lists every file in the Workspace with its size.', inputSchema: object({}), handler: tree,
    },
    {
      name: 'workspace_read_file', description: 'Reads a text file from the Workspace.',
      inputSchema: object({ path: { type: 'string', description: 'Path relative to the workspace folder, e.g. "index.html".' } }, ['path']),
      handler: (args) => workspace.read(text(args.path, 'path')),
    },
    {
      name: 'workspace_write_file', description: 'Creates a Workspace file or replaces its whole content. Folders are created as needed.',
      inputSchema: object({ path: { type: 'string' }, content: { type: 'string', description: 'The full new content of the file.' } }, ['path', 'content']),
      handler: (args) => {
        if (typeof args.content !== 'string') throw new ToolError('"content" is required.');
        workspace.write(text(args.path, 'path'), args.content);
        return `Wrote ${String(args.path)}.`;
      },
    },
    {
      name: 'workspace_edit_file',
      description: 'Changes part of a Workspace file by replacing an exact piece of text. Prefer this over rewriting a whole file for small changes.',
      inputSchema: object({
        path: { type: 'string' }, old_text: { type: 'string', description: 'Exact text to replace. Must match once.' },
        new_text: { type: 'string' }, replace_all: { type: 'boolean', description: 'Replace every match instead of requiring exactly one.' },
      }, ['path', 'old_text', 'new_text']),
      handler: (args) => {
        if (typeof args.new_text !== 'string') throw new ToolError('"new_text" is required.');
        const count = workspace.edit(text(args.path, 'path'), text(args.old_text, 'old_text'), args.new_text, args.replace_all === true);
        return `Edited ${String(args.path)} (${count} replacement${count === 1 ? '' : 's'}).`;
      },
    },
    {
      name: 'workspace_delete_file', description: 'Deletes a file or folder from the Workspace.',
      inputSchema: object({ path: { type: 'string' } }, ['path']),
      handler: (args) => { workspace.remove(text(args.path, 'path')); return `Deleted ${String(args.path)}.`; },
    },
  ];
}

/**
 * What the lead is told when the agent it messages is busy: how many turns are ahead, and who is idle. Empty when none
 * is ahead. `messageId` is a message already sent and still waiting.
 */
function busyNotice(core: Core, agent: Agent, self: Agent, messageId?: string): string {
  const ahead = core.runs.turnsAhead(agent.id, messageId);
  if (!ahead) return '';
  // Kansei does not know what an agent is for, so every idle one is named, with its type.
  const idle = core.store.agents()
    .filter((other) => other.id !== agent.id && other.id !== self.id && other.kind !== 'mcp' && !core.runs.isBusy(other.id))
    .map((other) => `${other.name} (${KIND_LABEL[other.kind]})`);
  return `${agent.name} is busy: this message is queued behind ${ahead} turn${ahead === 1 ? '' : 's'}, and will still run. ${idle.length ? `Idle now, for other work: ${idle.join(', ')}.` : 'No other agent is idle.'} `;
}

function agentTools(core: Core, self: Agent, messageAgentTimeoutMs = 240_000): Tool[] {
  const { store } = core;
  const lead = core.isLead(self);
  const target = (ref: unknown): Agent => {
    const agent = store.findAgent(text(ref, 'agent'));
    if (!agent) throw new ToolError(`No agent named "${String(ref)}". Use list_agents to see the names.`);
    if (agent.id === self.id) throw new ToolError('That is you. Pick another agent.');
    return agent;
  };
  const tools: Tool[] = [
    {
      name: 'list_agents',
      description: 'Lists the agents connected to Kansei: name, type, whether each is the lead, and whether it is working right now.',
      inputSchema: object({}),
      handler: () => store.agents().map((agent) => {
        const parts = [`${agent.name}${agent.id === self.id ? ' (you)' : ''}`, KIND_LABEL[agent.kind], core.isLead(agent) ? 'lead' : '', core.runs.isBusy(agent.id) ? 'working' : 'idle'];
        const last = lead && agent.id !== self.id ? store.messages(agent.id, 1)[0] : undefined;
        return `- ${parts.filter(Boolean).join(', ')}${last ? `. Last message ${when(last.createdAt)}` : ''}`;
      }).join('\n'),
    },
    {
      name: 'set_background',
      description: 'Set or remove the image behind the whole Kansei window (agent list, chat and Workspace) on every client. Each pane covers it with its own tint, blur and glass (set_appearance). Use this when the owner asks to change the background. The image is copied so it stays even if the source is deleted.',
      inputSchema: object({
        path: { type: 'string', description: 'Path to a PNG, JPEG, GIF or WebP image inside the Workspace, up to 10 MB.' },
        attachment_id: { type: 'string', description: 'Use an image already sent or shown in this chat, by attachment id, instead of a Workspace path.' },
        clear: { type: 'boolean', description: 'Remove the image if true.' },
      }),
      handler: async ({ path, attachment_id, clear }) => {
        if ([path !== undefined, attachment_id !== undefined, clear === true].filter(Boolean).length !== 1) {
          throw new ToolError('Give one Workspace path or attachment id, or use clear: true.');
        }
        let file: ReturnType<typeof Bun.file> | null = null;
        if (path !== undefined) {
          const absolute = core.workspace.resolve(text(path, 'path'));
          if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) throw new ToolError('That Workspace image does not exist.');
          file = Bun.file(absolute);
        }
        if (attachment_id !== undefined) {
          const attachment = store.attachment(text(attachment_id, 'attachment_id').trim());
          if (!attachment?.messageId || attachment.removed || (attachment.agentId !== self.id && !lead)) {
            throw new ToolError('That image attachment is not available.');
          }
          file = Bun.file(core.attachments.path(attachment));
          if (!(await file.exists())) throw new ToolError('That image is no longer stored.');
        }
        await core.settings.setBackground(file);
        return file ? 'Set the window background.' : 'Removed the window background.';
      },
    },
    {
      name: 'set_appearance',
      description: 'Shows or changes how Kansei looks on every client: the theme (a built-in one, or "custom" built from a base theme, accent and surface tint), light or dark, the UI font, whether code blocks wrap long lines, and how each pane (agent list, chat, Workspace) covers the window background image with its own tint, opacity, blur and frosted glass. Use it when the owner asks you to design or adjust the look. Give only what changes; call it with no arguments to read the current look first. The background image itself is set with set_background. The Workspace page follows the theme too.',
      inputSchema: object({
        theme: { type: 'string', enum: [...THEMES, 'custom'], description: 'The theme to use. "custom" uses custom_theme.' },
        appearance: { type: 'string', enum: APPEARANCES, description: 'Light or dark, or follow the system.' },
        ui_font: { type: 'string', enum: UI_FONTS },
        wrap_code: { type: 'boolean', description: 'Whether code blocks in the chat wrap long lines instead of scrolling sideways.' },
        custom_theme: {
          type: 'object', additionalProperties: false,
          description: 'The custom theme: a built-in base, plus an accent and a tint for surfaces (#rrggbb, or null for the base\'s). Kansei keeps text readable in light and dark by adjusting the accent. Set theme to "custom" to show it.',
          properties: {
            base: { type: 'string', enum: THEMES },
            accent: { type: ['string', 'null'] },
            tint: { type: ['string', 'null'] },
          },
        },
        panes: {
          type: 'object', additionalProperties: false,
          description: 'Per pane, only the fields to change.',
          properties: Object.fromEntries(BACKGROUND_PANES.map((pane) => [pane, PANE_SCHEMA])),
        },
      }),
      handler: ({ theme, appearance, ui_font, wrap_code, custom_theme, panes }) => {
        const patch = { theme, appearance, uiFont: ui_font, wrapCode: wrap_code, customTheme: custom_theme, panes };
        const settings = Object.values(patch).some((value) => value !== undefined) ? core.settings.update(patch) : core.settings.value;
        const { background, customTheme, panes: effects } = settings;
        return JSON.stringify({
          theme: settings.theme, appearance: settings.appearance, ui_font: settings.uiFont, wrap_code: settings.wrapCode, custom_theme: customTheme,
          background_image: background ? 'set' : 'none', panes: effects,
        }, null, 2);
      },
    },
  ];
  if (lead) {
    tools.push({
      name: 'read_agent_chat',
      description: "Reads another agent's chat with the owner (and any messages you sent that agent). Only the lead agent has this.",
      inputSchema: object({
        agent: { type: 'string', description: 'The agent\'s name.' }, limit: { type: 'number', description: 'How many recent messages. Default 20, at most 100.' },
      }, ['agent']),
      handler: (args) => {
        const agent = target(args.agent);
        const messages = store.messages(agent.id, Math.max(1, Math.min(Number(args.limit) || 20, 100)));
        return clip(messages.map((message) => transcriptLine(core, agent, message, self)).join('\n\n'), 40_000) || `${agent.name}'s chat is empty.`;
      },
    }, {
      name: 'message_agent',
      description: "Sends a message into another agent's chat. By default, it returns immediately and the reply arrives in your chat. Use the default for anything that may take more than a minute. Use wait: true only for quick answers from an idle agent. After sending, end your turn when you have nothing else to do: the reply starts your next turn, so never sleep or poll for it. If the agent is busy, the result says so and who is idle; a sent message cannot be taken back. The owner can see the exchange in that agent's chat. Only the lead agent has this. Give the other agent everything it needs: it cannot see your chat.",
      inputSchema: object({
        agent: { type: 'string', description: 'The agent\'s name.' }, message: { type: 'string', description: 'What you want the agent to do or answer.' },
        wait: { type: 'boolean', default: false, description: 'Wait for a quick reply in the tool result. After 240 seconds, the reply goes to your chat. External apps always reply in your chat.' },
      }, ['agent', 'message']),
      handler: async ({ agent: name, message, wait = false }) => {
        const agent = target(name);
        if (typeof wait !== 'boolean') throw new ToolError('"wait" must be a boolean.');
        const busy = busyNotice(core, agent, self);
        const { message: sent, reply } = core.runs.send(agent.id, text(message, 'message'), self);
        if (agent.kind === 'mcp') return `Delivered. ${agent.name} is an external app and will see the message the next time it checks in, so there is no reply yet. Its reply will arrive in your chat as a message from ${agent.name}.`;
        const formatReply = (result: Message | null, inChat: boolean): string => {
          if (!result && !store.message(sent.id)) return `The owner took the message back before ${agent.name} read it.`;
          if (result?.status === 'error') return `${agent.name} failed: ${result.error ?? 'unknown error'}`;
          if (result?.status === 'stopped') return `${agent.name}'s reply was stopped by the owner.${result.text ? ` Partial reply:\n\n${result.text}` : ''}`;
          if (!result?.text.trim()) return `${agent.name} did not reply.`;
          return inChat ? result.text : `${agent.name} replied:\n\n${clip(result.text, 20_000)}`;
        };
        const relayReply = () => {
          void reply.then((result) => formatReply(result, true), (error) => `${agent.name} failed: ${error instanceof Error ? error.message : 'unknown error'}`)
            .then((answer) => core.runs.replyTo(self.id, agent, answer))
            .catch(() => { /* this agent was removed meanwhile: there is no chat left to reply in */ });
        };
        const later = `Its reply will arrive in your chat as a message from ${agent.name} when it is done.`;
        if (!wait) {
          relayReply();
          return `Delivered to ${agent.name}. ${busy}${later}`;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), messageAgentTimeoutMs).unref();
        });
        const result = await Promise.race([reply, timeout]).finally(() => clearTimeout(timer));
        if (result !== 'timeout') return formatReply(result, false);
        relayReply();
        if (core.store.message(sent.id)?.status === 'queued') return `No reply after ${messageAgentTimeoutMs / 1000} seconds. ${busyNotice(core, agent, self, sent.id)}${later}`;
        return `${agent.name} is still working after ${messageAgentTimeoutMs / 1000} seconds. ${later}`;
      },
    });
  }
  const leadId = store.leadAgentId();
  const leadName = leadId ? store.agent(leadId)?.name : undefined;
  if (!lead && leadName) {
    tools.push({
      name: 'message_lead',
      description: `Sends a message to ${leadName}, the lead agent, in its own chat, and starts its turn. Use it to report back on work the lead handed you earlier, ask the lead something, or tell it what it should know. It does not wait for an answer: if the lead needs you, it will message you. When you are answering a message from the lead, just write your answer instead, because it already goes back to the lead.`,
      inputSchema: object({ message: { type: 'string', description: 'What you want the lead to know or do. It cannot see your chat, so include what it needs.' } }, ['message']),
      handler: (args) => {
        const message = text(args.message, 'message');
        const answering = core.runs.answering(self.id);
        if (answering?.role === 'peer' && answering.fromAgentId === leadId) {
          throw new ToolError(`You are answering ${leadName}'s message right now, and your reply already goes back to it. Write your answer as your reply instead.`);
        }
        // Whether the lead was already working before this message started its turn.
        const wasBusy = Boolean(leadId && core.runs.isBusy(leadId));
        let to: Agent;
        try { to = core.runs.toLead(self, message); } catch (error) { throw new ToolError(error instanceof Error ? error.message : 'Could not deliver the message.'); }
        const busy = wasBusy ? ` ${to.name} is working, so it will read it when it finishes.` : '';
        return `Delivered to ${to.name}.${busy} Do not wait for an answer.`;
      },
    });
  }
  if (self.kind === 'mcp') {
    tools.push({
      name: 'read_inbox',
      description: 'Returns the messages waiting for you in your Kansei chat (from the owner or the lead agent) and marks them as read.',
      inputSchema: object({}),
      handler: () => {
        const waiting = store.waitingMessages(self.id);
        for (const message of waiting) {
          const updated = store.updateMessage(message.id, { status: 'done' });
          if (updated) core.bus.emit('message.upsert', updated);
        }
        return waiting.map((message) => transcriptLine(core, self, message, self)).join('\n\n') || 'No new messages.';
      },
    }, {
      name: 'read_attachment',
      description: 'Opens a file the owner attached to a message. Give the attachment id shown with the message. Images come back as images, text files as text, and other files as an embedded file.',
      inputSchema: object({ id: { type: 'string', description: 'The attachment id, as listed with the message.' } }, ['id']),
      handler: async (args) => {
        const attachment = store.attachment(text(args.id, 'id').trim());
        // An agent may open files from its own chat. The lead may open any chat's, as it can read them all.
        if (!attachment || !attachment.messageId || (attachment.agentId !== self.id && !lead)) throw new ToolError('No attachment with that id. Use the id listed with the message.');
        const file = Bun.file(core.attachments.path(attachment));
        if (attachment.removed || !(await file.exists())) throw new ToolError('That file is no longer stored.');
        const label = `${attachment.name} (${attachment.type}, ${formatSize(attachment.size)})`;
        if (isText(attachment)) return clip(await file.text(), 400_000);
        if (attachment.size > MAX_SENT_ATTACHMENT) throw new ToolError(`${label} is too large to send over this connection. The limit is ${formatSize(MAX_SENT_ATTACHMENT)}.`);
        const data = Buffer.from(await file.arrayBuffer()).toString('base64');
        const block = isImage(attachment)
          ? { type: 'image', data, mimeType: attachment.type }
          : { type: 'resource', resource: { uri: `kansei://attachments/${attachment.id}/${encodeURIComponent(attachment.name)}`, mimeType: attachment.type, blob: data } };
        return { text: label, content: [{ type: 'text', text: label }, block] };
      },
    }, {
      name: 'post_reply',
      description: 'Posts your reply into your Kansei chat, where the owner (and the lead agent) will read it. When you are answering a message from the lead agent, the reply is also sent back to the lead. Markdown is supported.',
      inputSchema: object({ text: { type: 'string' } }, ['text']),
      handler: async (args) => {
        // A saved secret's value never stays in the chat, even if the app wrote it out.
        const reply = core.secrets.redact(text(args.text, 'text'));
        // What this reply answers: the newest message in the chat that is not the app's own.
        const answering = store.messages(self.id, 80).filter((message) => message.role === 'user' || message.role === 'peer').at(-1);
        const message = store.addMessage({ agentId: self.id, role: 'agent', text: reply });
        const commit = await core.workspace.commit(self.name, 'Update workspace').catch(() => null);
        const saved = commit ? store.updateMessage(message.id, { commit: commit.hash }) ?? message : message;
        core.bus.emit('message.upsert', saved);
        if (lead || answering?.role !== 'peer') core.push.replied(self, saved);
        if (lead || answering?.role !== 'peer' || !leadId || answering.fromAgentId !== leadId) return 'Posted.';
        try {
          const { asker, held } = core.runs.replyTo(leadId, self, reply);
          return held ? `Posted. ${asker.name} gets it once the owner lets the agents go on.` : `Posted, and sent back to ${asker.name}, who asked.`;
        } catch (error) {
          return `Posted, but it was not sent to the lead: ${error instanceof Error ? error.message : 'unknown error'}`;
        }
      },
    });
  }
  return tools;
}

/** The tools one agent may use. CLI agents edit files directly, so they do not need the file tools. */
export function toolsFor(core: Core, agent: Agent, options: { fileTools: boolean; messageAgentTimeoutMs?: number }): ToolSet {
  const tools: Tool[] = [
    ...workspaceTools(core, options.fileTools), lookTool(core, agent), ...agentTools(core, agent, options.messageAgentTimeoutMs), ...interactTools(core, agent),
    // The owner's health data only reaches agents they allowed, one by one.
    ...(agent.config.health ? healthTools(core.health) : []),
  ];
  return {
    definitions: tools.filter((tool) => tool.name !== 'look_at_workspace' || agent.config.look).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    call: async (name, args) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) return { text: `Unknown tool: ${name}`, isError: true };
      try {
        const output = await tool.handler(args ?? {});
        // A tool's result goes to the agent's model. Only read_secret is meant to carry a value; a Workspace file is
        // returned as it is, so the agent can still edit the exact text.
        const safe = (result: string) => (RAW_RESULTS.has(name) ? result : core.secrets.redact(result));
        return typeof output === 'string' ? { text: safe(output), isError: false } : { ...output, text: safe(output.text), isError: false };
      } catch (error) {
        if (error instanceof ToolError || error instanceof WorkspaceError || error instanceof InteractError || error instanceof AttachmentError || error instanceof SettingsError || error instanceof HealthError || error instanceof LookError) return { text: error.message, isError: true };
        return { text: `The tool failed: ${error instanceof Error ? error.message : 'unknown error'}`, isError: true };
      }
    },
  };
}
