import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ToolDefinition } from './adapters/types.ts';
import { describeTool } from './adapters/util.ts';
import { editsFilesDirectly } from './context.ts';
import type { Core } from './core.ts';
import { describeOutcome, PROMPT_TIMEOUT_MS, type PromptOutcome, type PromptRequest } from './runs.ts';
import { MAX_SECRET_LENGTH, SecretError, Secrets } from './secrets.ts';
import { MAX_ATTACHMENT_BYTES, formatSize, type Agent, type Attachment, type CardPart, type Part, type PromptPart, type PromptQuestion } from './types.ts';

/**
 * The tools that let an agent put more than text in front of the owner: questions with choices, requests for approval,
 * and cards, code and media in its reply. Every agent has them; Claude Code also routes its own permission prompts here.
 */

export class InteractError extends Error {}

type Handler = (args: Record<string, unknown>) => Promise<string> | string;
export interface InteractTool extends ToolDefinition { handler: Handler }

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};
/** Read when a tool runs: runs.ts may not have loaded yet when this module does. */
const minutes = () => Math.round(PROMPT_TIMEOUT_MS / 60_000);

/** The owner's answers as the agent reads them. */
function outcomeText(part: Pick<PromptPart, 'title' | 'questions'>, outcome: PromptOutcome, dismissed: string): string {
  if (!outcome) return dismissed;
  const answered = describeOutcome({ ...part, type: 'prompt', id: '', kind: 'question', source: 'agent', state: 'answered', answers: outcome });
  return answered.replace(/^\[|\]$/g, '');
}

/** The questions an agent asked, checked and given ids. */
function questionsFrom(raw: unknown): PromptQuestion[] {
  if (!Array.isArray(raw) || !raw.length) throw new InteractError('"questions" needs at least one question.');
  if (raw.length > 10) throw new InteractError('Ask at most 10 questions at once.');
  return raw.map((entry, index) => {
    const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const question = str(item.question, 500);
    if (!question) throw new InteractError(`Question ${index + 1} has no "question" text.`);
    const labels = Array.isArray(item.options) ? item.options.map((option) => str(option, 200)).filter((label): label is string => Boolean(label)) : [];
    if (labels.length > 20) throw new InteractError('Offer at most 20 options per question.');
    const options = [...new Set(labels)].map((label, position) => ({ id: `o${position + 1}`, label }));
    return {
      id: `q${index + 1}`, question, options,
      ...(item.multiple === true && options.length ? { multiple: true } : {}),
      // The owner can always answer in their own words, or add to what they picked.
      text: true,
      ...(str(item.placeholder, 120) ? { placeholder: str(item.placeholder, 120) } : {}),
      ...(item.optional === true ? { optional: true } : {}),
    };
  });
}

/** Where a file an agent shows comes from: a path it can reach, or the content itself. */
async function fileFrom(core: Core, agent: Agent, item: Record<string, unknown>, messageId: string, named = true): Promise<Attachment> {
  const path = str(item.path, 2000);
  // A media item's title names the file; a card's title is the card's.
  const title = named ? str(item.title, 120) : undefined;
  const data = typeof item.data === 'string' ? item.data : undefined;
  const mime = str(item.mime_type, 100)?.toLowerCase();
  let file: File;
  if (path) {
    // Agents on this machine that edit files themselves can show any file they can reach; the others only workspace files.
    const absolute = isAbsolute(path) && editsFilesDirectly(agent) ? path : core.workspace.resolve(path.startsWith(core.workspace.root) ? path.slice(core.workspace.root.length) : path);
    const source = Bun.file(absolute);
    if (!(await source.exists())) throw new InteractError(`There is no file at ${path}.`);
    if (source.size > MAX_ATTACHMENT_BYTES) throw new InteractError(`${path} is ${formatSize(source.size)}. The limit is ${formatSize(MAX_ATTACHMENT_BYTES)}.`);
    file = new File([await source.arrayBuffer()], title ?? absolute.split('/').pop() ?? 'file', { type: mime ?? source.type.split(';')[0] });
  } else if (data) {
    const bytes = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64');
    if (!bytes.length) throw new InteractError('"data" must be the file content in base64.');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new InteractError(`That file is ${formatSize(bytes.length)}. The limit is ${formatSize(MAX_ATTACHMENT_BYTES)}.`);
    const type = mime ?? data.match(/^data:([^;,]+)/)?.[1] ?? 'application/octet-stream';
    file = new File([bytes], title ?? `file.${type.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'bin'}`, { type });
  } else {
    throw new InteractError('Give the file as "path" or as base64 "data".');
  }
  const { id, name, type, size } = await core.attachments.save(agent.id, file, messageId);
  return { id, name, type, size };
}

const TONES = new Set(['info', 'success', 'warning', 'danger']);

/** One item of `show`, checked. Files are saved only once every item has passed, so a bad item leaves nothing behind. */
function checkItem(raw: unknown, index: number): Record<string, unknown> & { type: 'card' | 'code' | 'media' } {
  const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const given = String(item.type ?? '');
  const type = given === 'card' || given === 'code' ? given : ['media', 'image', 'video', 'audio', 'file'].includes(given) ? 'media' : null;
  if (!type) throw new InteractError(`Item ${index + 1}: "type" must be card, code, image, video, audio or file.`);
  if (type === 'code' && typeof item.code !== 'string') throw new InteractError(`Item ${index + 1}: a code item needs "code".`);
  if (type === 'card' && !str(item.title, 200) && !str(item.body, 20_000) && !item.path && !item.data) throw new InteractError(`Item ${index + 1}: a card needs a title, a body or a picture.`);
  if (type === 'media' && !item.path && !item.data) throw new InteractError(`Item ${index + 1}: give the file as "path" or "data".`);
  if (item.url !== undefined && !/^https?:\/\//.test(String(item.url))) throw new InteractError(`Item ${index + 1}: "url" must start with http:// or https://.`);
  return { ...item, type };
}

async function partFrom(core: Core, agent: Agent, item: ReturnType<typeof checkItem>, messageId: string): Promise<Part> {
  const id = randomUUID();
  if (item.type === 'code') {
    return { type: 'code', id, code: String(item.code).slice(0, 200_000), ...(str(item.language, 30) ? { language: str(item.language, 30) } : {}), ...(str(item.title, 200) ? { title: str(item.title, 200) } : {}) };
  }
  if (item.type === 'media') {
    return { type: 'media', id, file: await fileFrom(core, agent, item, messageId), ...(str(item.body, 2000) ? { caption: str(item.body, 2000) } : {}) };
  }
  const fields = Array.isArray(item.fields)
    ? item.fields.slice(0, 30).flatMap((field) => {
        const entry = (field && typeof field === 'object' ? field : {}) as Record<string, unknown>;
        const label = str(entry.label, 100);
        return label ? [{ label, value: String(entry.value ?? '').slice(0, 1000) }] : [];
      })
    : [];
  const card: CardPart = {
    type: 'card', id,
    ...(str(item.title, 200) ? { title: str(item.title, 200) } : {}),
    ...(str(item.body, 20_000) ? { body: str(item.body, 20_000) } : {}),
    ...(fields.length ? { fields } : {}),
    ...(typeof item.url === 'string' ? { url: item.url } : {}),
    ...(TONES.has(String(item.tone)) ? { tone: item.tone as CardPart['tone'] } : {}),
  };
  if (item.path || item.data) card.image = await fileFrom(core, agent, item, messageId, false);
  return card;
}

/** What Claude Code is asking permission for, as a prompt the owner can read. */
function permissionPrompt(agent: Agent, toolName: string, input: Record<string, unknown>, cwd: string): PromptRequest {
  const step = describeTool(toolName, input, cwd);
  const clip = (value: unknown, max = 4000) => { const text = String(value ?? ''); return text.length > max ? `${text.slice(0, max)}\n…` : text; };
  let code: string | undefined;
  if (typeof input.command === 'string') code = input.command;
  else if (typeof input.content === 'string') code = clip(input.content);
  else if (typeof input.old_string === 'string' && typeof input.new_string === 'string') code = clip(`- ${input.old_string.split('\n').join('\n- ')}\n+ ${input.new_string.split('\n').join('\n+ ')}`);
  else if (Object.keys(input).length) code = clip(JSON.stringify(input, null, 2));
  const target = step.detail && step.detail !== code ? ` ${step.detail}` : '';
  const VERBS: Record<string, string> = {
    Ran: 'run a command', Wrote: `write${target || ' a file'}`, Edited: `edit${target || ' a file'}`, Read: `read${target || ' a file'}`,
    Deleted: `delete${target}`, Fetched: `fetch${target || ' a web page'}`, 'Searched the web': 'search the web', 'Searched files': 'search files',
  };
  const what = VERBS[step.label] ?? `use ${toolName}`;
  return {
    kind: 'approval', source: 'runtime', title: `${agent.name} wants to ${what}`,
    ...(typeof input.description === 'string' ? { detail: input.description } : {}),
    ...(code ? { code } : {}),
    questions: [{
      id: 'decision', question: 'Allow this?',
      options: [{ id: 'allow', label: 'Allow', tone: 'primary' }, { id: 'deny', label: 'Deny', tone: 'danger' }],
      text: true, placeholder: 'Add a note for the agent (optional)',
    }],
  };
}

export function interactTools(core: Core, self: Agent): InteractTool[] {
  const { runs, store, bus } = core;
  const external = self.kind === 'mcp';
  const tools: InteractTool[] = [
    {
      name: 'ask_user',
      description: [
        'Asks the owner one or more questions in your Kansei chat and waits for the answers. Use it when you need a decision or a detail you cannot work out yourself, instead of guessing or ending your turn with a question.',
        'Offer options when the answer is one of a few choices: the owner picks, and "multiple" lets them pick several. Every question also has a text box, so the owner can answer in their own words or add to what they picked; do not add an "Other" option for it.',
        external
          ? 'You are an external app, so this does not wait: the answers arrive later as a message in your inbox (read_inbox).'
          : `It waits up to ${minutes()} minutes. If the owner dismisses it or does not answer, carry on with your best judgment or say what you need.`,
      ].join(' '),
      inputSchema: object({
        title: { type: 'string', description: 'A short heading, e.g. "Which layout?". Defaults to the question when there is one.' },
        details: { type: 'string', description: 'Context the owner needs to answer, as Markdown. Optional.' },
        questions: {
          type: 'array', description: 'The questions, in order. Usually one.',
          items: object({
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' }, description: 'Choices to pick from. Leave out for a typed answer.' },
            multiple: { type: 'boolean', description: 'Several options may be picked.' },
            placeholder: { type: 'string', description: 'Hint shown in the text box.' },
            optional: { type: 'boolean', description: 'The owner may skip this question.' },
          }, ['question']),
        },
      }, ['questions']),
      handler: async (args) => {
        const questions = questionsFrom(args.questions);
        const title = str(args.title, 200) ?? (questions.length === 1 ? questions[0]!.question : 'A few questions');
        const request: PromptRequest = { kind: 'question', source: 'agent', title, ...(str(args.details, 20_000) ? { detail: str(args.details, 20_000) } : {}), questions };
        if (external) {
          runs.askLater(self.id, request);
          return 'Asked. The owner\'s answer will arrive as a new message in your inbox; collect it with read_inbox.';
        }
        const outcome = await runs.ask(self.id, request);
        return outcomeText(request, outcome, `The owner did not answer "${title}" (dismissed, or no answer within ${minutes()} minutes). Carry on with your best judgment, or say what you need.`);
      },
    },
    {
      name: 'request_approval',
      description: [
        'Asks the owner to approve something before you do it, such as deleting or overwriting their work, spending money, sending something on their behalf, or any step that is hard to undo. Shows Allow and Deny buttons in your Kansei chat, with an optional note from the owner.',
        external
          ? 'You are an external app, so this does not wait: the decision arrives later as a message in your inbox (read_inbox). Do not act until it does.'
          : `It waits up to ${minutes()} minutes for the decision. Act only if it comes back approved.`,
      ].join(' '),
      inputSchema: object({
        action: { type: 'string', description: 'What you want to do, in a short sentence, e.g. "Delete the 3 unused widgets".' },
        details: { type: 'string', description: 'Why, and what will change, as Markdown. Optional.' },
        code: { type: 'string', description: 'A command, file content or diff to show the owner. Optional.' },
      }, ['action']),
      handler: async (args) => {
        const action = str(args.action, 300);
        if (!action) throw new InteractError('"action" is required.');
        const request: PromptRequest = {
          kind: 'approval', source: 'agent', title: action,
          ...(str(args.details, 20_000) ? { detail: str(args.details, 20_000) } : {}),
          ...(typeof args.code === 'string' && args.code.trim() ? { code: args.code.slice(0, 20_000) } : {}),
          questions: [{
            id: 'decision', question: action,
            options: [{ id: 'allow', label: 'Approve', tone: 'primary' }, { id: 'deny', label: 'Deny', tone: 'danger' }],
            text: true, placeholder: 'Add a note (optional)',
          }],
        };
        if (external) {
          runs.askLater(self.id, request);
          return 'Asked. The owner\'s decision will arrive as a new message in your inbox; collect it with read_inbox and act only if approved.';
        }
        const outcome = await runs.ask(self.id, request);
        if (!outcome) return `Not approved: the owner did not decide (dismissed, or no answer within ${minutes()} minutes). Do not do it.`;
        const note = outcome.decision?.text?.trim();
        return outcome.decision?.options.includes('allow')
          ? `Approved.${note ? ` The owner added: ${note}` : ''}`
          : `Denied. Do not do it.${note ? ` The owner said: ${note}` : ''}`;
      },
    },
    {
      name: 'show',
      description: [
        'Shows rich content in your Kansei chat reply, where it appears at this point of your text: cards (a title, Markdown, an optional picture, facts and a link), code with a copy button, and pictures, videos, sounds or files (with a download).',
        'Use it for results that read better as a card than as prose, for files you made that the owner should see or download, and for longer code. Pictures, video and sound play in the chat.',
        'Give a file as "path" (workspace-relative' + (editsFilesDirectly(self) ? ', or any absolute path on this machine' : '') + ') or as base64 "data" with "mime_type". Limit 25 MB per file. For something that belongs on screen permanently, build it into the Workspace instead.',
      ].join(' '),
      inputSchema: object({
        items: {
          type: 'array', description: 'What to show, in order.',
          items: object({
            type: { type: 'string', enum: ['card', 'code', 'image', 'video', 'audio', 'file'] },
            title: { type: 'string', description: 'Card heading, code file name, or the name to give a file.' },
            body: { type: 'string', description: 'Card text (Markdown), or a caption for a picture, video, sound or file.' },
            code: { type: 'string', description: 'For type "code".' },
            language: { type: 'string', description: 'For type "code", e.g. "ts".' },
            path: { type: 'string', description: 'The file to show, or a card\'s picture.' },
            data: { type: 'string', description: 'The file\'s content in base64, instead of a path.' },
            mime_type: { type: 'string', description: 'The file\'s type, e.g. "image/png". Needed with "data".' },
            url: { type: 'string', description: 'A web address the card links to.' },
            fields: { type: 'array', description: 'Card facts as label and value pairs.', items: object({ label: { type: 'string' }, value: { type: 'string' } }, ['label', 'value']) },
            tone: { type: 'string', enum: ['info', 'success', 'warning', 'danger'], description: 'Card colour.' },
          }, ['type']),
        },
      }, ['items']),
      handler: async (args) => {
        if (!Array.isArray(args.items) || !args.items.length) throw new InteractError('"items" needs at least one item.');
        if (args.items.length > 20) throw new InteractError('Show at most 20 items at once.');
        const items = args.items.map(checkItem);
        // A turn in progress takes the items into its reply. Otherwise (an external app) they make a reply of their own.
        const liveId = runs.replyId(self.id);
        const own = liveId ? null : store.addMessage({ agentId: self.id, role: 'agent' });
        const messageId = liveId ?? own!.id;
        let parts: Part[];
        try {
          parts = [];
          for (const item of items) parts.push(await partFrom(core, self, item, messageId));
        } catch (error) {
          if (own) { store.deleteMessage(own.id); for (const attachment of store.attachmentsOf(own.id)) core.attachments.remove(attachment); }
          throw error;
        }
        if (own) {
          const saved = store.updateMessage(own.id, { parts: core.secrets.redactDeep(parts).map((part) => ({ ...part, at: 0 })) });
          if (saved) bus.emit('message.upsert', saved);
        } else {
          for (const part of parts) runs.show(self.id, part);
        }
        return `Shown in the chat (${parts.length} item${parts.length === 1 ? '' : 's'}).`;
      },
    },
  ];
  // Agents on this machine read a secret from its file; the others (an API model, an external app) ask Kansei for it.
  const readsFiles = editsFilesDirectly(self);
  const usage = (name: string) => [
    readsFiles
      ? `Use it from its file, ${core.secrets.path(name)}, e.g. "$(cat ${core.secrets.path(name)})" inside a command that does not print it. Whatever you read or print goes to your model provider, so do not open the file to look at it or check it; read its content only when the work needs the content itself. Never echo it or write it into Workspace files.`
      : 'Whatever you read goes to your model provider, so get its value with read_secret only when you must use the value yourself; when the Workspace backend can make the call, let it. Never repeat it in your reply or write it into Workspace files.',
    `The Workspace backend (server.ts) reads it as process.env.${name}; put API calls that need it there, not in the page.`,
  ].join(' ');
  tools.push({
    name: 'request_secret',
    description: [
      'Asks the owner for a secret (an API key, token or password) in a masked box, and saves it in Kansei on this Mac. Use it instead of asking the owner to paste a secret into the chat, where it would be kept in plain text.',
      readsFiles ? 'You never see the value: you get the file it is saved in.' : 'You can read the value later with read_secret.',
      'Every saved secret is also an environment variable of the Workspace backend. If the secret is already saved, you get told how to use it without asking again.',
      external ? 'You are an external app, so this does not wait: a message in your inbox tells you when it is saved.' : `It waits up to ${minutes()} minutes.`,
    ].join(' '),
    inputSchema: object({
      name: { type: 'string', description: 'An environment-variable name, e.g. "OPENAI_API_KEY".' },
      description: { type: 'string', description: 'What it is, what you need it for, and where the owner can get it, as Markdown.' },
      replace: { type: 'boolean', description: 'Ask again even if a secret with this name is saved, to replace it.' },
    }, ['name', 'description']),
    handler: async (args) => {
      const name = str(args.name, 64) ?? '';
      try { Secrets.check(name); } catch (error) { throw new InteractError(error instanceof SecretError ? error.message : 'Invalid name.'); }
      if (core.secrets.has(name) && args.replace !== true) return `${name} is already saved. ${usage(name)}`;
      const description = str(args.description, 2000);
      const request: PromptRequest = {
        kind: 'secret', source: 'agent', secret: name, title: `${self.name} needs ${name}`,
        ...(description ? { detail: description } : {}),
        questions: [{ id: 'value', question: name, options: [], text: true, secret: true, placeholder: 'Paste the value' }],
      };
      if (external) {
        runs.askLater(self.id, request);
        return `Asked. A message in your inbox will tell you when ${name} is saved; then get it with read_secret.`;
      }
      const outcome = await runs.ask(self.id, request);
      if (!outcome?.value?.text) return `The owner did not give ${name} (dismissed, or no answer within ${minutes()} minutes). Do not ask for it in the chat instead; say what you need it for.`;
      return `The owner saved ${name}. ${usage(name)}`;
    },
  });
  tools.push({
    name: 'share_secret',
    description: [
      'Saves a sensitive value you hold (a key, token, password, redemption code, account or ID number) as a secret in Kansei on this Mac, so you can hand it to another agent by name.',
      'Use it instead of writing the value in a message to another agent or in your reply: chats are kept in plain text, and the owner and the lead agent read them.',
      readsFiles
        ? 'Give "path" whenever you can: Kansei reads the file itself, so the value never passes through you or your model provider. Do not open the file first. When the value comes from a command, send the command\'s output straight to a private file (umask 077) and share that path. Give "value" only for something you already know and that is in no file.'
        : 'Give the value as "value".',
      'Then tell the other agent the secret\'s name. Agents on this Mac read it from its file, the others with read_secret, and the Workspace backend has it as an environment variable. Wherever the value turns up in a chat afterwards, Kansei shows [secret NAME] instead.',
      'It does not replace a secret the owner saved.',
    ].join(' '),
    inputSchema: object({
      name: { type: 'string', description: 'An environment-variable name that says what it is, e.g. "APP_STORE_ISSUER_ID".' },
      value: { type: 'string', description: `The value to save. At most ${MAX_SECRET_LENGTH.toLocaleString('en-US')} characters.` },
      ...(readsFiles ? { path: { type: 'string', description: 'Instead of "value": the absolute path of a text file on this Mac that holds the value. Its whole content is saved.' } } : {}),
      description: { type: 'string', description: 'What it is and what it is for, without the value. The owner sees this in Settings.' },
      replace: { type: 'boolean', description: 'Change the value of a secret an agent shared before under this name.' },
    }, ['name']),
    handler: async (args) => {
      const name = str(args.name, 64) ?? '';
      try { Secrets.check(name); } catch (error) { throw new InteractError(error instanceof SecretError ? error.message : 'Invalid name.'); }
      const existing = core.secrets.info(name);
      if (existing && !existing.shared) throw new InteractError(`${name} is a secret the owner saved, so it cannot be replaced. ${usage(name)} To share something else, choose another name.`);
      if (existing && args.replace !== true) throw new InteractError(`${name} is already shared${existing.savedBy ? ` by ${existing.savedBy}` : ''}. Use it as it is, choose another name, or pass "replace": true to change its value.`);
      const given = readsFiles ? str(args.path, 2000) : undefined;
      let value: string;
      if (given) {
        const path = given === '~' || given.startsWith('~/') ? join(homedir(), given.slice(1)) : given;
        if (!isAbsolute(path)) throw new InteractError('Give "path" as an absolute path.');
        const source = Bun.file(path);
        if (!(await source.exists())) throw new InteractError(`There is no file at ${given}.`);
        // Checked before reading: a large file is not a secret, and should not be loaded to find that out.
        if (source.size > MAX_SECRET_LENGTH * 4) throw new InteractError(`${given} is ${formatSize(source.size)}, too big for a secret. Leave it where it is and give the other agent its path instead.`);
        value = await source.text();
        if (value.includes('\0')) throw new InteractError(`${given} is not a text file. Leave it where it is and give the other agent its path instead.`);
      } else if (typeof args.value === 'string') {
        value = args.value;
      } else {
        throw new InteractError(readsFiles ? 'Give the value as "value", or the file that holds it as "path".' : '"value" is required.');
      }
      value = value.trim();
      if (!value) throw new InteractError(given ? `${given} is empty.` : '"value" is empty.');
      const description = str(args.description, 500);
      try {
        core.secrets.set(name, value, { ...(description ? { description } : {}), savedBy: self.name, shared: true });
      } catch (error) {
        throw new InteractError(error instanceof SecretError ? error.message : 'Could not save the secret.');
      }
      bus.emit('secrets', core.secrets.list());
      void core.backend.restart();
      return [
        `Saved ${name}. From here on, name it ("the secret ${name}") and never write its value: not in a message to an agent, your reply, or Workspace files.`,
        `Agents on this Mac read it from ${core.secrets.path(name)}; API agents and external apps get it with read_secret; the Workspace backend reads process.env.${name}.`,
      ].join(' ');
    },
  });
  if (!readsFiles) {
    tools.push({
      name: 'read_secret',
      description: 'Returns the value of a secret saved in Kansei: one the owner typed (see request_secret) or one another agent shared with you (see share_secret). The value then goes to your model provider, so use it only when you must use the value yourself; the Workspace backend already has every secret as an environment variable. Never repeat it in your reply or in a message.',
      inputSchema: object({ name: { type: 'string', description: 'The secret\'s name, e.g. "OPENAI_API_KEY".' } }, ['name']),
      handler: (args) => {
        const name = str(args.name, 64) ?? '';
        const value = core.secrets.get(name);
        if (value === null) throw new InteractError(`No secret named ${name || '(none)'} is saved. Ask the owner for it with request_secret, or the agent that has it to share it with share_secret.`);
        return value;
      },
    });
  }
  if (self.kind === 'claude-code') {
    tools.push({
      name: 'permission_prompt',
      description: 'Used by Claude Code itself to ask the owner for permission to use a tool. Do not call it yourself; use request_approval instead.',
      inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
      handler: async (args) => {
        const toolName = String(args.tool_name ?? 'a tool');
        const input = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>;
        const outcome = await runs.ask(self.id, permissionPrompt(self, toolName, input, core.workspace.root));
        const note = outcome?.decision?.text?.trim();
        if (outcome?.decision?.options.includes('allow')) {
          return JSON.stringify({ behavior: 'allow', updatedInput: input, ...(note ? { message: note } : {}) });
        }
        const why = !outcome ? 'The owner did not answer the permission request.' : `The owner denied this.${note ? ` They said: ${note}` : ''}`;
        return JSON.stringify({ behavior: 'deny', message: why });
      },
    });
  }
  return tools;
}

