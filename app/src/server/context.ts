import type { ChatTurn } from './adapters/types.ts';
import { formatSize } from './attachments.ts';
import type { Core } from './core.ts';
import { WORKSPACE_GUIDE } from './template.ts';
import { KIND_LABEL, partsNote } from './tools.ts';
import type { Agent, Message } from './types.ts';

/** CLI agents run inside the workspace folder and edit files with their own tools. */
export const editsFilesDirectly = (agent: Agent) => agent.kind === 'claude-code' || agent.kind === 'codex' || agent.kind === 'command' || agent.kind === 'acp';

const snippet = (text: string, max = 160) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Standing instructions for an agent: who it is, how the Workspace works, and who else is connected. */
export function systemPrompt(core: Core, agent: Agent): string {
  const lead = core.store.leadAgentId();
  const leadAgent = lead ? core.store.agent(lead) : null;
  const others = core.store.agents().filter((other) => other.id !== agent.id);
  const roster = others.length
    ? others.map((other) => `- ${other.name} (${KIND_LABEL[other.kind]})${other.id === lead ? ', the lead agent' : ''}`).join('\n')
    : 'No other agents are connected yet.';

  const access = editsFilesDirectly(agent)
    ? `Your working directory is the Workspace folder (${core.workspace.root}). Read and edit its files directly.`
    : agent.kind === 'openai' && agent.config.tools === false
      ? `The Workspace folder is ${core.workspace.root} on this machine. Use your own file tools to read and edit it.`
      : `Use the workspace_* tools to read and edit its files. On this machine the folder is ${core.workspace.root}.`;

  const role = agent.id === lead
    ? [
        'You are the lead agent. You can read every other agent\'s chat with read_agent_chat and send another agent a message with message_agent. By default, the tool returns immediately and the reply comes into your chat. Use the default for anything that may take more than a minute. Use wait: true only for quick answers from an idle agent. After sending, do what else you can and end your turn: do not sleep or check for the reply, because it starts your next turn. The owner sees the exchange in the other agent\'s chat.',
        'Use this when the owner asks what another agent has been doing, or when part of a task suits another agent better: hand it over with a complete brief, then tell the owner the outcome. Do the work yourself when you can.',
        'The other agents can also write to you. A message that starts with "[From …]" comes from that agent. It may be a reply to message_agent, a report on work you handed it, or a question. Act on it, answer the agent with message_agent only if it needs an answer, and tell the owner the outcome when it matters to them.',
      ].join(' ')
    : [
        `${leadAgent ? `${leadAgent.name} is the lead agent and` : 'The lead agent'} may send you messages. A message that starts with "[From …, the lead agent]" comes from that agent, not from the owner. Answer it directly and completely, because your reply goes back to the lead and it sees nothing else.`,
        leadAgent ? `To reach ${leadAgent.name} at other times (to report back on work it handed you earlier, ask it something, or tell it something it should know), use message_lead. It does not wait for an answer.` : '',
      ].filter(Boolean).join(' ');

  return [
    `You are ${agent.name}, one of the agents connected to Kansei, a personal hub where the owner works with several AI agents side by side. The owner talks to you in your own chat inside Kansei. Your reply is shown there as Markdown. Keep replies short and direct.`,
    editsFilesDirectly(agent)
      ? 'When you refer to a file or folder on this machine, make it a Markdown link using its full path (for example [demo.mp4](/Users/.../demo.mp4) or [index.html](index.html) for a Workspace file), so the owner can open it or reveal it in Finder from the chat.'
      : 'When you refer to a Workspace file, make it a Markdown link using its path (for example [index.html](index.html)), so the owner can open it or reveal it in Finder from the chat.',
    '## The Workspace',
    `Next to the chat the owner sees the Workspace: a live web app that the agents build and reshape for them. ${access}`,
    'When the owner asks for something that belongs on screen (a widget, a tracker, a dashboard, a small tool), build it into the Workspace instead of only describing it. For ordinary questions, just answer. After you change the Workspace, say in a sentence or two what changed.',
    WORKSPACE_GUIDE.replace(/^# .*\n+/, '').replace(/^This folder[^\n]*\n[^\n]*\n+/, ''),
    'Kansei\'s own look is yours to design too when the owner asks: the theme (a built-in one, or a custom one from a base, an accent and a surface tint), light or dark, the UI font, one background image behind the whole window, and how each pane (agent list, chat, Workspace) covers it with its own tint, opacity, blur and frosted glass. Read the current look with set_appearance and no arguments, change it with set_appearance, and set the image with set_background. Tell the owner what you changed.',
    '## Asking and showing',
    agent.kind === 'command'
      ? 'Nobody can answer a prompt from your command line while you run here. If you need a decision, say so in your reply.'
      : [
          'The owner reads your chat in Kansei, which can show more than text. When you need a decision or a detail from the owner, ask with the ask_user tool (offer options when there are a few choices) instead of guessing or ending your turn on a question. Before anything hard to undo (deleting or overwriting their work, spending money, sending something on their behalf), ask with request_approval and act only if approved.',
          'To show a result as a card, a file or picture you made, or longer code, use the show tool; it appears in your reply where you call it.',
          'Never ask the owner to paste a password, API key or token into the chat, and never write one into Workspace files: ask for it with request_secret, which keeps it out of the chat.',
        ].join(' '),
    agent.config.health && agent.kind !== 'command'
      ? '## Apple Health\nThe owner lets you read the Apple Health data their iPhone or iPad sends to Kansei (steps, activity, heart rate, sleep, weight, workouts and more) with health_overview and health_data. It is private: read it when it helps with what the owner asks, and do not copy it into the Workspace, other chats or messages to other agents unless they ask you to.'
      : '',
    agent.config.look
      ? `## Seeing the Workspace\nThe owner lets you see the Workspace as they do, with look_at_workspace. Use it to check your own visual work after you change the page. It is a picture only, drawn from a separate copy of the page. Parts of the Workspace are private: look only where your task needs it, and do not repeat what you see in other chats or messages unless the owner asks.${agent.config.lookHealth ? '' : ' Health is hidden in it.'}`
      : '',
    '## Other agents',
    roster,
    role,
    agent.kind === 'command' ? '' : [
      'Chats are kept in plain text, and the owner and the lead agent read them. Never write a password, key, token, redemption code or other sensitive value in a message to another agent or in a reply.',
      'Save it with share_secret and give the other agent its name instead; that agent gets the value from Kansei, not from the chat. Ask an agent that holds a value you need to do the same.',
      editsFilesDirectly(agent)
        ? 'What you read, print or write out goes to your model provider. Keep sensitive values out of it where the work allows: use a secret or a private file by its path inside a command, send a command\'s sensitive output to a file instead of the screen, and share a file by its path (share_secret takes one) without opening it. To hand over a private file that is too big for a secret, give its path, not its contents.'
        : 'What you read goes to your model provider, so read a secret only when you must use its value yourself.',
    ].filter(Boolean).join(' '),
  ].filter(Boolean).join('\n\n');
}

/** What changed since the agent last looked, placed in front of each message. */
export async function turnContext(core: Core, agent: Agent): Promise<string> {
  const lines = [`Time: ${new Date().toLocaleString('en-CA', { hour12: false })}`];
  const lead = core.store.leadAgentId();
  if (agent.id === lead) {
    const others = core.store.agents().filter((other) => other.id !== agent.id);
    const digest = others.map((other) => {
      const last = core.store.messages(other.id, 1)[0];
      const state = core.runs.isBusy(other.id) ? 'working' : 'idle';
      if (!last) return `- ${other.name} (${state}): no messages yet`;
      if (last.role === 'session') return `- ${other.name} (${state}): started a new session at ${clock(last.createdAt)}`;
      const speaker = last.role === 'agent' ? other.name
        : last.role === 'peer' ? (last.fromAgentId === agent.id ? 'you' : core.store.agent(last.fromAgentId ?? '')?.name ?? 'another agent') : 'owner';
      return `- ${other.name} (${state}): last message ${clock(last.createdAt)} from ${speaker}: "${snippet(last.text) || `${last.attachments.length} attached file${last.attachments.length === 1 ? '' : 's'}`}"`;
    });
    lines.push('You are the lead agent.', digest.length ? `Other agents' chats:\n${digest.join('\n')}` : 'No other agents are connected.');
  }
  if (!editsFilesDirectly(agent)) {
    const files = core.workspace.tree().slice(0, 80).map((file) => file.path).join(', ');
    lines.push(`Workspace files: ${files || '(empty)'}`);
  }
  const secrets = core.secrets.list();
  if (secrets.length) {
    const where = editsFilesDirectly(agent) ? ` Each is a file in ${core.secrets.folder}/ (use it inside a command; do not print it or open it just to look)` : ' Read one with read_secret only when you must use its value yourself';
    const names = secrets.map((secret) => (secret.shared && secret.savedBy ? `${secret.name} (shared by ${secret.savedBy})` : secret.name));
    lines.push(`Saved secrets (values hidden): ${names.join(', ')}.${where}; the Workspace backend has them as environment variables.`);
  }
  const held = core.runs.heldFor(agent.id);
  if (held) lines.push(`${held} ${held === 1 ? 'message from other agents is' : 'messages from other agents are'} waiting for the owner to let ${held === 1 ? 'it' : 'them'} through, because agents have messaged you many times since the owner last wrote.`);
  const backend = await core.backend.status();
  if (backend.state !== 'none') lines.push(`Workspace backend: ${backend.entry} is ${backend.state}`);
  const errors = core.workspace.pageErrors.slice(-3);
  if (errors.length) lines.push(`Script errors on the Workspace page:\n${errors.map((error) => `- ${error.message}${error.source ? ` (${error.source})` : ''}${error.page ? ` [in frame ${error.page}]` : ''}`).join('\n')}`);
  return `<kansei-context>\n${lines.join('\n')}\n</kansei-context>`;
}

/**
 * The files attached to a message, as the agent reading it can reach them: by path for agents on this machine,
 * by id (for the read_attachment tool) for external apps, which cannot see this machine's disk.
 */
export function attachmentNote(core: Core, reader: Agent, message: Message): string {
  if (!message.attachments.length) return '';
  const external = reader.kind === 'mcp';
  const lines = message.attachments.map((attachment) => {
    const stored = core.store.attachment(attachment.id);
    const where = attachment.removed ? 'no longer stored (the owner removed old files to save space)' : external || !stored ? `id ${attachment.id}` : core.attachments.path(stored);
    return `- ${attachment.name} (${attachment.type}, ${formatSize(attachment.size)}): ${where}`;
  });
  const how = external ? 'Open one with the read_attachment tool, giving its id.' : 'They are saved on this machine at these paths.';
  return `[Attached files. ${how}\n${lines.join('\n')}]`;
}

/**
 * The earlier message a message replies to, as a labelled block quote. `reader` is the agent reading it, which is
 * the chat's own agent except when the lead reads another chat.
 */
export function quoteNote(core: Core, reader: Agent, message: Message, max = 4000): string {
  const { quote } = message;
  if (!quote) return '';
  let whose = "the owner's earlier message";
  if (quote.role === 'agent') whose = reader.id === message.agentId ? 'your earlier reply' : `${core.store.agent(message.agentId)?.name ?? 'the agent'}'s earlier reply`;
  if (quote.role === 'peer') whose = `${core.store.agent(quote.fromAgentId ?? '')?.name ?? 'another agent'}'s earlier message`;
  const text = quote.text.length > max ? `${quote.text.slice(0, max)}…` : quote.text;
  return `[Replying to ${quote.excerpt ? `this part of ${whose}` : whose}:]\n${text.split('\n').map((line) => `> ${line}`).join('\n')}`;
}

/** How an incoming message reads to the agent: the message it replies to, the owner's words or a labelled message from another agent, then any attached files. */
export function incomingText(core: Core, reader: Agent, message: Message): string {
  const from = message.role === 'peer' ? core.store.agent(message.fromAgentId ?? '') : null;
  const label = !from ? 'another agent' : core.isLead(from) ? `${from.name}, the lead agent` : from.name;
  const text = message.role === 'peer' ? `[From ${label}] ${message.text}` : message.text;
  return [quoteNote(core, reader, message), text, attachmentNote(core, reader, message)].filter(Boolean).join('\n\n');
}

/** How many earlier messages are read back for a session that has none of its own. */
const RECALLED_MESSAGES = 80;

/**
 * What an agent is told of its chat before the message at `before` (a `seq`), when its runtime keeps no session or
 * the session is new: the handoff notes its previous session left, and the turns since that session ended.
 * A new session whose notes could not be written is given the turns from before it instead, so it does not start with nothing.
 */
export function sessionMemory(core: Core, reader: Agent, before: number): { notes: string; history: ChatTurn[] } {
  const start = core.store.sessionStart(reader.id, before);
  const handedOver = start?.status === 'done';
  const earlier = core.store.messages(reader.id, RECALLED_MESSAGES, before)
    .filter((message) => message.status !== 'streaming' && (!handedOver || message.seq > start.seq));
  return { notes: handedOver ? start.text : '', history: historyTurns(core, reader, earlier) };
}

/** Earlier messages of a chat as alternating turns, for runtimes without their own session memory. */
export function historyTurns(core: Core, reader: Agent, messages: Message[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const message of messages) {
    // Where a session began is not something anyone said.
    if (message.role === 'session') continue;
    if (!message.text.trim() && !message.attachments.length && !message.parts.length) continue;
    const role = message.role === 'agent' ? 'assistant' : 'user';
    const shown = message.role === 'agent' ? partsNote(message) : '';
    const content = [incomingText(core, reader, message), shown].filter(Boolean).join('\n\n').slice(0, 8000);
    const previous = turns[turns.length - 1];
    // Chat APIs expect roles to alternate, so merge neighbours from the same side.
    if (previous && previous.role === role) previous.content += `\n\n${content}`;
    else turns.push({ role, content });
  }
  return turns.slice(-30);
}
