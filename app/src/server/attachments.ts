import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import type { Store, StoredAttachment } from './db.ts';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, formatSize, type Attachment, type Message } from './types.ts';

export { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, formatSize, isAudio, isImage, isPlayable, isVideo } from './types.ts';

/** Unsent uploads are kept this long, in case the owner is still writing the message. */
const UNSENT_KEEP_MS = 24 * 60 * 60 * 1000;

const TEXT_TYPES = new Set([
  'application/json', 'application/xml', 'application/yaml', 'application/x-yaml', 'application/toml', 'application/javascript',
  'application/typescript', 'application/x-sh', 'application/sql', 'application/x-ndjson',
]);
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css', '.js', '.jsx',
  '.mjs', '.ts', '.tsx', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.swift', '.kt', '.sh', '.sql', '.log', '.ini', '.conf', '.svg',
]);

/** Files whose content can be handed to a model as plain text. */
export const isText = (attachment: Attachment) =>
  attachment.type.startsWith('text/') || TEXT_TYPES.has(attachment.type) || TEXT_EXTENSIONS.has(extname(attachment.name).toLowerCase());

/** A file name that is safe on disk and in a header: no folders, control characters or leading dots. */
function safeName(name: string): string {
  const cleaned = basename(name.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').replace(/^\.+/, '').trim();
  if (!cleaned) return 'file';
  const extension = extname(cleaned).slice(0, 20);
  return cleaned.length > 120 ? `${cleaned.slice(0, 120 - extension.length)}${extension}` : cleaned;
}

export class AttachmentError extends Error {}

/**
 * Files attached to chat messages. Each chat has its own folder under `<home>/attachments/<agent id>/`,
 * so an agent can be given access to its own chat's files and no other's.
 */
export class Attachments {
  readonly root: string;

  constructor(home: string, private readonly store: Store) {
    this.root = join(home, 'attachments');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  /** The folder holding one chat's attachments. Created on demand so it can always be handed to a CLI. */
  folder(agentId: string): string {
    const folder = join(this.root, agentId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  /** Where an attachment's file is on disk. It keeps its own name, inside a folder named after its id. */
  path(attachment: StoredAttachment): string {
    return join(this.root, attachment.agentId, attachment.id, attachment.name);
  }

  /**
   * Saves a file for a chat. An upload is not part of any message until one is sent with its id;
   * a file an agent shows (`messageId` set) belongs to that reply at once.
   */
  async save(agentId: string, file: File, messageId?: string): Promise<StoredAttachment> {
    if (!file.size) throw new AttachmentError('That file is empty.');
    if (file.size > MAX_ATTACHMENT_BYTES) throw new AttachmentError(`That file is ${formatSize(file.size)}. The limit is ${formatSize(MAX_ATTACHMENT_BYTES)}.`);
    const id = randomUUID();
    const name = safeName(file.name || 'file');
    const folder = join(this.folder(agentId), id);
    mkdirSync(folder, { mode: 0o700 });
    const path = join(folder, name);
    await Bun.write(path, file);
    // Trust the browser's type when it gave one; otherwise go by the file's extension.
    const type = (file.type || Bun.file(path).type || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
    return this.store.addAttachment({ id, agentId, name, type, size: file.size, ...(messageId ? { messageId } : {}) });
  }

  /** Checks that these ids can be sent with a new message in this chat, and returns them in order. */
  claim(agentId: string, ids: unknown): string[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new AttachmentError('"attachments" must be a list of attachment ids.');
    const unique = [...new Set(ids as string[])];
    if (unique.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new AttachmentError(`Attach at most ${MAX_ATTACHMENTS_PER_MESSAGE} files to one message.`);
    for (const id of unique) {
      const attachment = this.store.attachment(id);
      if (!attachment || attachment.agentId !== agentId || attachment.messageId) throw new AttachmentError('One of the attachments is no longer available. Attach it again.');
    }
    return unique;
  }

  /** Removes one attachment's file and record. */
  remove(attachment: StoredAttachment): void {
    rmSync(join(this.root, attachment.agentId, attachment.id), { recursive: true, force: true });
    this.store.deleteAttachment(attachment.id);
  }

  /** Removes every file of a chat, when the chat is cleared or its agent removed. The store drops the records. */
  removeChat(agentId: string): void {
    rmSync(join(this.root, agentId), { recursive: true, force: true });
  }

  /** The files sent or shown more than `days` days ago that are still on disk. */
  olderThan(days: number, now = Date.now()): StoredAttachment[] {
    return this.store.sentAttachments(new Date(now - days * 24 * 60 * 60 * 1000).toISOString());
  }

  /**
   * Deletes the files of old messages to save space. The messages stay, and still name each file, marked as removed.
   * Returns how much went, and the messages that changed.
   */
  prune(days: number, now = Date.now()): { count: number; bytes: number; changed: Message[] } {
    const changed = new Map<string, Message>();
    let bytes = 0;
    const old = this.olderThan(days, now);
    for (const attachment of old) {
      rmSync(join(this.root, attachment.agentId, attachment.id), { recursive: true, force: true });
      const message = this.store.markRemoved(attachment);
      if (message) changed.set(message.id, message);
      bytes += attachment.size;
    }
    return { count: old.length, bytes, changed: [...changed.values()] };
  }

  /** Drops uploads that were never sent. */
  sweep(now = Date.now()): void {
    for (const attachment of this.store.unsentAttachments(new Date(now - UNSENT_KEEP_MS).toISOString())) this.remove(attachment);
  }
}
