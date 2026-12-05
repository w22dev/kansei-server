import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { Marked, type Token } from 'marked';
import { imageFileType, localFileTarget, stripLineSuffix } from '../file-links.ts';
import { MAX_ATTACHMENT_BYTES, type Message } from './types.ts';

export class FileActionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ResolvedFile {
  path: string;
  kind: 'file' | 'directory';
}

/**
 * A file as an answer over HTTP names it: exactly as the request did, without a `:line` suffix the file does not have.
 * Never where that leads, so a Workspace-relative name (or `~/…`) says nothing of where the Workspace (or home) is.
 * The same routes understand the name.
 */
export interface NamedFile {
  path: string;
  kind: 'file' | 'directory';
}

export type FileAction = 'open' | 'reveal';
export type FileLauncher = (resolved: ResolvedFile, action: FileAction) => Promise<void> | void;

const MAX_CHECK_PATHS = 100;

function unwrapFileUrl(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

/**
 * Where a path a chat names points, and whether it is Workspace-relative. The one place that decides: `~` and `~/…`
 * are the home folder, an absolute path or `file:///…` is itself, and anything else (a name starting with `~` too)
 * is inside the Workspace. Null for a relative path that leads out of it by name.
 */
function locate(raw: string, workspaceRoot: string, home: string): { target: string; relative: boolean } | null {
  const text = raw.trim();
  if (!text || text.length > 2000 || /[\0\r\n]/.test(text)) return null;

  let candidate = text;
  if (/^file:\/\//i.test(candidate)) {
    const unwrapped = unwrapFileUrl(candidate);
    if (!unwrapped) return null;
    candidate = unwrapped;
  }
  if (candidate === '~') candidate = home;
  else if (candidate.startsWith('~/')) candidate = join(home, candidate.slice(2));

  if (isAbsolute(candidate)) return { target: resolve(candidate), relative: false };
  const base = resolve(workspaceRoot);
  const target = resolve(base, candidate);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return { target, relative: true };
}

/** Whether a path is in the Workspace once symlinks are followed. */
function insideWorkspace(path: string, workspaceRoot: string): boolean {
  try {
    const real = realpathSync(path);
    const root = realpathSync(workspaceRoot);
    return real === root || real.startsWith(root + sep);
  } catch {
    return false;
  }
}

/** What is at a path, or undefined for one that is missing or cannot be read: the error would name the whole path. */
function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/**
 * Turns an absolute path, `~/…`, `file:///…`, or workspace-relative path (optionally ending in `:line` or `#L…`)
 * into a concrete file or directory on disk, or null when missing, or for a relative path, outside the Workspace by
 * name or once its symlinks are followed.
 */
export function resolveLocalPath(raw: string, workspaceRoot: string, home = homedir()): ResolvedFile | null {
  const located = locate(raw, workspaceRoot, home);
  if (!located) return null;
  let path = located.target;
  let stat = statOf(path);
  if (!stat) {
    const stripped = stripLineSuffix(path);
    const baseStat = stripped !== path ? statOf(stripped) : undefined;
    if (!baseStat || baseStat.isDirectory()) return null;
    path = stripped;
    stat = baseStat;
  }
  if (located.relative && !insideWorkspace(path, workspaceRoot)) return null;
  return { path, kind: stat.isDirectory() ? 'directory' : 'file' };
}

/** Names a resolved file for an answer (NamedFile). */
export function named(raw: string, resolved: ResolvedFile, workspaceRoot: string, home = homedir()): NamedFile {
  const text = raw.trim();
  return { path: locate(text, workspaceRoot, home)?.target === resolved.path ? text : stripLineSuffix(text), kind: resolved.kind };
}

/** Checks a batch of candidate paths, returning only the ones that exist on disk. */
export function checkLocalPaths(paths: unknown, workspaceRoot: string, home = homedir()): Record<string, NamedFile> {
  if (!Array.isArray(paths)) throw new FileActionError(400, 'Send an array of file paths.');
  const found: Record<string, NamedFile> = {};
  const seen = new Set<string>();
  for (const entry of paths) {
    if (typeof entry !== 'string' || seen.has(entry)) continue;
    seen.add(entry);
    if (seen.size > MAX_CHECK_PATHS) break;
    const resolved = resolveLocalPath(entry, workspaceRoot, home);
    if (resolved) found[entry] = named(entry, resolved, workspaceRoot, home);
  }
  return found;
}

/** Builds the OS command that opens a file/folder or reveals it in the file manager. */
export function commandFor(resolved: ResolvedFile, action: FileAction, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'darwin') return action === 'reveal' ? ['open', '-R', resolved.path] : ['open', resolved.path];
  if (platform === 'win32') return action === 'reveal' ? ['explorer.exe', `/select,${resolved.path}`] : ['explorer.exe', resolved.path];
  return action === 'reveal'
    ? ['xdg-open', resolved.kind === 'directory' ? resolved.path : dirname(resolved.path)]
    : ['xdg-open', resolved.path];
}

/** Launches the OS handler to open or reveal a resolved path. */
export async function launchLocalPath(resolved: ResolvedFile, action: FileAction): Promise<void> {
  const proc = Bun.spawn(commandFor(resolved, action), { stdout: 'ignore', stderr: 'pipe' });
  if (process.platform === 'darwin') {
    const code = await Promise.race([
      proc.exited,
      new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 5000)),
    ]);
    if (code === 'timeout') {
      proc.unref();
      return;
    }
    if (code !== 0) {
      // What `open` prints names the whole path, so it stays here.
      throw new FileActionError(500, 'Could not open that file.');
    }
    return;
  }
  proc.unref();
}

/** Resolves a path from a client request, opens or reveals it on this machine, and names it as the request did. */
export async function openLocalPath(
  raw: unknown,
  action: FileAction,
  workspaceRoot: string,
  launch: FileLauncher = launchLocalPath,
  home = homedir(),
): Promise<NamedFile> {
  if (typeof raw !== 'string' || !raw.trim()) throw new FileActionError(400, 'Give the file path.');
  const resolved = resolveLocalPath(raw, workspaceRoot, home);
  if (!resolved) throw new FileActionError(404, 'That file or folder was not found.');
  try {
    await launch(resolved, action);
  } catch (error) {
    if (error instanceof FileActionError) throw error;
    // A launcher's own error can name the whole path.
    throw new FileActionError(500, 'Could not open that file.');
  }
  return named(raw, resolved, workspaceRoot, home);
}

/** The picture types the preview serves, told apart by their first bytes. SVG is never one: it can run script. */
export function sniffImage(bytes: Uint8Array): string | null {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  const text = (offset: number, value: string) => at(offset, ...Array.from(value, (char) => char.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (text(0, 'GIF87a') || text(0, 'GIF89a')) return 'image/gif';
  if (text(0, 'RIFF') && text(8, 'WEBP')) return 'image/webp';
  if (text(0, 'BM') && bytes.length > 26) return 'image/bmp';
  // AVIF: an ISO box "ftyp" whose major or compatible brands include avif or avis.
  if (text(4, 'ftyp')) {
    const size = Math.min(bytes.length, ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0);
    for (let offset = 8; offset + 4 <= size; offset += 4) {
      if (offset === 12) continue; // the minor version, not a brand
      if (text(offset, 'avif') || text(offset, 'avis')) return 'image/avif';
    }
  }
  return null;
}

const lexer = new Marked({ gfm: true, breaks: true });
const MAX_LINKED = 500;

/**
 * The files a message's text names, as the chat shows them: link and picture targets, and inline code. These are the
 * only files the preview serves for that message.
 */
export function linkedPaths(message: Message): string[] {
  const texts = [message.text];
  for (const placed of message.parts) {
    if (placed.type === 'card' && placed.body) texts.push(placed.body);
    if (placed.type === 'prompt' && placed.detail) texts.push(placed.detail);
  }
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    lexer.walkTokens(lexer.lexer(text), (token: Token) => {
      if (found.size >= MAX_LINKED) return;
      if (token.type === 'link' || token.type === 'image') {
        const target = localFileTarget(token.href);
        if (target) found.add(target);
      } else if (token.type === 'codespan') {
        found.add(token.text.trim());
      }
    });
  }
  return [...found];
}

/**
 * The one canonical path a name in a chat stands for, found by a single resolution: located (locate), its symlinks
 * followed once (realpath, trying the name without a `:line` suffix too), and for a Workspace-relative name, that very
 * canonical path must be inside the Workspace's own. Null when it is missing or leads out. The preview checks the
 * containment of, opens, and matches links against this one result, never a second resolution of the same name.
 */
export function canonicalPath(raw: string, workspaceRoot: string, home = homedir()): string | null {
  return resolveName(raw, workspaceRoot, home)?.real ?? null;
}

/**
 * canonicalPath, and what to call the file in an answer: the last step of the very spelling that resolved. So an exact
 * name keeps what looks like a line suffix, and only a name that was found without its suffix goes without it. It is the
 * caller's own spelling: never taken from the canonical path, so never the name of what a symlink leads to.
 */
function resolveName(raw: string, workspaceRoot: string, home: string): { real: string; name: string } | null {
  const located = locate(raw, workspaceRoot, home);
  if (!located) return null;
  let real: string | null = null;
  let name = '';
  for (const path of new Set([located.target, stripLineSuffix(located.target)])) {
    try {
      real = realpathSync(path);
      name = basename(path);
      break;
    } catch {
      // Missing: try the name without its line suffix.
    }
  }
  if (real === null) return null;
  if (located.relative) {
    let root: string;
    try {
      root = realpathSync(workspaceRoot);
    } catch {
      return null;
    }
    if (real !== root && !real.startsWith(root + sep)) return null;
  }
  return { real, name };
}

const sameFile = (a: Stats | undefined, b: Stats) => a !== undefined && a.dev === b.dev && a.ino === b.ino;

/** A name as the value of a header's `filename*` (RFC 8187): UTF-8, with all but its attr-char set percent-encoded. */
export const extValue = (name: string): string =>
  `UTF-8''${encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/**
 * A picture on this machine that a stored message links to, for the chat's preview: its bytes, their type, and its name
 * as it was asked for (resolveName).
 *
 * The name is resolved once (resolveName), and that canonical path is checked against the Workspace, opened (never
 * through a symlink at its last step) and matched with the message's links. Everything else is decided about the open
 * file: it is a plain file, the canonical path still names it (no symlink, same device and inode), it is no larger
 * than the attachment limit, and its bytes are a picture of the type its name says. The bytes sent are read from that
 * same handle, at most the limit. `beforeOpen` is for tests.
 */
export function linkedImage(
  raw: unknown,
  message: Message | null,
  workspaceRoot: string,
  home = homedir(),
  beforeOpen?: (path: string) => void,
): { name: string; type: string; bytes: Uint8Array<ArrayBuffer> } {
  return readLinkedImage(raw, message, workspaceRoot, home, beforeOpen, true);
}

/** Enough of a picture's first bytes to tell its type (sniffImage). */
const HEADER_BYTES = 64;

/**
 * Whether linkedImage would serve this file for this message: the very same checks (link, Workspace, identity, size,
 * bytes), reading only the file's first bytes. The chat asks before it shows a linked picture file as a picture, so
 * a file the preview would refuse stays a plain link and never takes a place in the gallery.
 */
export function previewableImage(raw: unknown, message: Message | null, workspaceRoot: string, home = homedir()): boolean {
  try {
    readLinkedImage(raw, message, workspaceRoot, home, undefined, false);
    return true;
  } catch (error) {
    if (error instanceof FileActionError) return false;
    throw error;
  }
}

function readLinkedImage(
  raw: unknown,
  message: Message | null,
  workspaceRoot: string,
  home: string,
  beforeOpen: ((path: string) => void) | undefined,
  whole: boolean,
): { name: string; type: string; bytes: Uint8Array<ArrayBuffer> } {
  if (typeof raw !== 'string' || !raw.trim()) throw new FileActionError(400, 'Give the file path.');
  if (!message) throw new FileActionError(404, 'That message no longer exists.');
  if (!imageFileType(raw)) throw new FileActionError(415, 'Only pictures can be previewed.');
  // Resolved once: this canonical path is what was checked against the Workspace, what is opened, and what the
  // message's links must lead to.
  const resolved = resolveName(raw, workspaceRoot, home);
  if (!resolved) throw new FileActionError(404, 'That file was not found.');
  const { real, name } = resolved;
  beforeOpen?.(real);

  let fd: number;
  try {
    // No symlink at the last step, and no waiting on a pipe put in the file's place.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new FileActionError(404, 'That file was not found.');
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new FileActionError(404, 'That file was not found.');
    // The canonical path must still lead, without symlinks, to the file that was opened: then the open file is the one
    // whose place passed the Workspace check.
    let stillThere = false;
    try {
      stillThere = realpathSync(real) === real && sameFile(statSync(real), opened);
    } catch {
      stillThere = false;
    }
    if (!stillThere) throw new FileActionError(409, 'That file changed while it was read. Try again.');
    // A link counts when its own canonical path is this one.
    const linked = linkedPaths(message).some((candidate) => canonicalPath(candidate, workspaceRoot, home) === real);
    if (!linked) throw new FileActionError(403, 'That file is not linked in this message.');
    if (opened.size > MAX_ATTACHMENT_BYTES) throw new FileActionError(413, 'That picture is too large to preview.');

    // One byte more than it said it has, to notice a file that grew; never more than the limit. Asking only whether it
    // is servable reads just its first bytes.
    const wanted = whole ? opened.size + 1 : Math.min(opened.size, HEADER_BYTES);
    const buffer = new Uint8Array(new ArrayBuffer(wanted));
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (length !== (whole ? opened.size : wanted)) throw new FileActionError(409, 'That file changed while it was read. Try again.');
    const bytes = buffer.slice(0, length);
    const type = sniffImage(bytes);
    if (!type || type !== imageFileType(real)) throw new FileActionError(415, 'That file is not the picture its name says.');
    return { name, type, bytes };
  } finally {
    closeSync(fd);
  }
}
