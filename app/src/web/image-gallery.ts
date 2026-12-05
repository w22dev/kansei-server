import { imageFileType } from '../file-links.ts';

/** One picture the chat preview can show. */
export interface PreviewItem {
  /** What the preview draws. */
  src: string;
  /** The file's name, or the picture's alt text. */
  name: string;
  /** What the agent wrote under it. */
  caption?: string;
  /** What "Open the original" opens in a new tab. */
  open: string;
  /** A file on the machine Kansei runs on: it is opened and shown in its folder there instead. */
  path?: string;
}

export interface Gallery {
  items: PreviewItem[];
  index: number;
}

/** The gallery one step on or back; the same one at either end. */
export function stepGallery(gallery: Gallery, by: number): Gallery {
  const index = gallery.index + by;
  return index >= 0 && index < gallery.items.length ? { ...gallery, index } : gallery;
}

const MAX_ZOOM = 8;

/**
 * The scale to draw a picture at after a zoom, against its own size, or null to fit it to the window. `fit` is the
 * scale that fits it (at most 1: a small picture is never blown up to fit). Toggling goes from fitted to the picture's
 * own size (twice that for one that already fits), and back.
 */
export function nextZoom(shown: number, fit: number, direction: 'in' | 'out' | 'toggle'): number | null {
  if (direction === 'toggle') {
    if (shown > fit + 0.001) return null;
    return fit < 0.95 ? 1 : Math.min(MAX_ZOOM, fit * 2);
  }
  const next = direction === 'in' ? shown * 1.5 : shown / 1.5;
  if (next <= fit + 0.001) return null;
  return Math.min(MAX_ZOOM, next);
}

const SELECTOR = '.attachment-image img, .part-image img, .markdown img';
/** Links in a reply's text to picture files on the Kansei machine, which the preview shows too. */
const FILE_LINKS = 'a.file-open[data-preview-src]';

/** The file name at the end of an address or path. */
function lastPart(src: string): string {
  try {
    const path = new URL(src, 'http://x').pathname;
    return decodeURIComponent(path.split('/').pop() ?? '');
  } catch {
    return '';
  }
}

/** A picture in the chat, as the preview shows it: its name, and the caption or card title under it. */
export function previewItemFor(element: HTMLElement): PreviewItem {
  if (element instanceof HTMLAnchorElement) {
    const path = element.dataset.filePath!;
    // Absolute, as an image's own address is, so a picture and a link to its file are known to be the same.
    const src = new URL(element.dataset.previewSrc!, element.baseURI).href;
    return { src, name: path.split(/[\\/]/).pop() || path, open: src, path };
  }
  const img = element as HTMLImageElement;
  const src = img.currentSrc || img.src;
  const link = img.closest('a');
  const caption = img.closest('figure')?.querySelector('figcaption')?.textContent
    ?? img.closest('.part-card')?.querySelector('h3')?.textContent
    ?? undefined;
  const path = img.dataset.fileImage;
  const name = img.getAttribute('alt') || link?.getAttribute('title') || (path ? path.split(/[\\/]/).pop() : '') || lastPart(src) || 'Picture';
  return { src, name, caption: caption || undefined, open: link?.getAttribute('href') || src, ...(path ? { path } : {}) };
}

/**
 * Whether a click on a picture in the chat shows it large: a plain click on an attachment, a picture an agent showed,
 * or a picture in a reply's text that is not itself a link somewhere.
 */
export function previewsOnClick(img: Element, event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  if (!img.matches(SELECTOR)) return false;
  const link = img.closest('a');
  return !link || link.matches('.attachment-image, .part-image');
}

const PLAIN = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

/**
 * Every picture of the message a picture (or a link to a picture file) is in, in the order they show, with that one
 * on screen.
 */
export function galleryFor(element: HTMLElement): Gallery {
  const message = element.closest('.message');
  const all = message ? Array.from(message.querySelectorAll<HTMLElement>(`${SELECTOR}, ${FILE_LINKS}`)) : [element];
  const pictures = all.filter((each) => each === element || each.matches(FILE_LINKS) || previewsOnClick(each, PLAIN));
  return dedupe(pictures.map(previewItemFor), previewItemFor(element).src);
}

/**
 * The pictures waiting in the message box, in the order they show there, with the one clicked on screen: drawn from the
 * copy in this browser (`preview`, an object URL while it is a file picked here), so one still uploading shows too.
 * Null when that file is not a picture: it keeps doing what it did.
 */
export function pendingGallery(files: readonly { key: string; name: string; preview: string | null }[], key: string): Gallery | null {
  const items = files.flatMap((file) => (file.preview ? [{ key: file.key, item: { src: file.preview, name: file.name, open: file.preview } }] : []));
  const index = items.findIndex((each) => each.key === key);
  return index < 0 ? null : { items: items.map((each) => each.item), index };
}

/**
 * The object URLs of pictures in the message box, revoked once nothing needs them. A file that leaves the box (removed,
 * sent, or its upload failed) while the preview shows it keeps its URL until the preview closes or no longer has it, so
 * the picture, Download and "Open the original" keep working; every other one is revoked at once.
 */
export class HeldUrls {
  #shown = new Set<string>();
  #waiting = new Set<string>();
  readonly #revoke: (url: string) => void;

  constructor(revoke: (url: string) => void = (url) => URL.revokeObjectURL(url)) {
    this.#revoke = revoke;
  }

  /** The gallery on screen now, or null when the preview is closed. */
  show(gallery: Gallery | null): void {
    this.#shown = new Set(gallery?.items.map((item) => item.src) ?? []);
    for (const url of this.#waiting) {
      if (this.#shown.has(url)) continue;
      this.#waiting.delete(url);
      this.#revoke(url);
    }
  }

  /** A file's URL is no longer the box's: revoked now, or once the preview lets go of it. */
  release(url: string): void {
    if (this.#shown.has(url)) this.#waiting.add(url);
    else this.#revoke(url);
  }

  /** Revokes what is still waiting (the chat is going away). */
  dispose(): void {
    for (const url of this.#waiting) this.#revoke(url);
    this.#waiting.clear();
    this.#shown.clear();
  }
}

/** The same picture shown twice in a message (a picture and a link to its file, say) is one stop in the preview. */
export function dedupe(items: PreviewItem[], current: string): Gallery {
  const seen = new Set<string>();
  const unique = items.filter((item) => !seen.has(item.src) && seen.add(item.src));
  return { items: unique, index: Math.max(0, unique.findIndex((item) => item.src === current)) };
}

/**
 * How a picture file a reply names (a link, a picture or inline code) is shown: as a picture to preview, or as a file
 * link. The one rule for all of them, and for the gallery, which holds only pictures: a picture only where this client
 * may read files (not Remote, Kansei on loopback), inside a message, and once the server has said it would serve that
 * file for that message (/files/previewable: linked, in the Workspace, small enough, really a picture). Until then,
 * and otherwise, a link: never a gallery stop that would not load.
 */
export function localPictureMode(
  path: string,
  { previews, messageId, previewable }: { previews: boolean; messageId: string | null; previewable: boolean | undefined },
): 'preview' | 'link' {
  if (!previews || !messageId || !imageFileType(path)) return 'link';
  return previewable === true ? 'preview' : 'link';
}

/** The quiet note beside a picture file this client cannot show. */
export function pictureNote(local: boolean, platform: string): string {
  const where = platform === 'darwin' || !platform ? 'your Mac' : 'the Kansei computer';
  return local ? `Opens on ${where}` : `On ${where}`;
}

/** How many paths one /files/previewable request carries (the server answers at most this many). */
export const PREVIEW_BATCH = 100;

/** Paths in requests of at most `size`, so each is answered whole. */
export function batches<T>(items: T[], size = PREVIEW_BATCH): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * What a /files/previewable answer says, by path: yes or no only for paths the server says it checked. A path it did
 * not answer about is left out (unknown), never taken as refused: it shows as a plain link and is asked about again
 * when clicked.
 */
export function answers(asked: string[], response: { checked?: string[]; previewable: string[] }): Map<string, boolean> {
  const wanted = new Set(asked);
  const yes = new Set(response.previewable);
  const out = new Map<string, boolean>();
  for (const path of response.checked ?? []) if (wanted.has(path)) out.set(path, yes.has(path));
  for (const path of yes) if (wanted.has(path)) out.set(path, true);
  return out;
}

/** Where the picture on screen is among those that still count ("2 of 3"), leaving out ones that failed to load. */
export function counted(gallery: Gallery, failed: ReadonlySet<string>): { position: number | null; total: number } {
  const showing = gallery.items[gallery.index];
  const live = gallery.items.filter((item) => !failed.has(item.src));
  return { position: showing && !failed.has(showing.src) ? live.indexOf(showing) + 1 : null, total: live.length };
}

/** The gallery one picture on or back, past pictures that failed to load; the same one at either end. */
export function stepPast(gallery: Gallery, by: number, failed: ReadonlySet<string>): Gallery {
  for (let index = gallery.index + by; index >= 0 && index < gallery.items.length; index += by) {
    if (!failed.has(gallery.items[index]!.src)) return { ...gallery, index };
  }
  return gallery;
}

/** One click on a picture link, while the server is asked about it. */
export interface PictureClick {
  readonly signal: AbortSignal;
  /** Whether nothing has happened since that should end this click. */
  current(): boolean;
}

/**
 * The latest click on a picture link. A new click, closing or opening a preview, Escape, switching chats or leaving
 * the chat ends the one before: its request is aborted, and its answer, when it comes, does nothing (no preview, no
 * open on the Mac).
 */
export class LatestClick {
  #generation = 0;
  #controller: AbortController | null = null;

  start(): PictureClick {
    this.end();
    const generation = this.#generation;
    const controller = new AbortController();
    this.#controller = controller;
    return { signal: controller.signal, current: () => generation === this.#generation };
  }

  end(): void {
    this.#generation += 1;
    this.#controller?.abort();
    this.#controller = null;
  }
}

/** The chat's one LatestClick, shared by every message. */
export const pictureClicks = new LatestClick();

/** What a click was told, or `stale` when something has ended the click since (then it must do nothing). */
export async function settle<T>(click: PictureClick, work: Promise<T>): Promise<{ stale: true } | { stale: false; value: T | undefined }> {
  let value: T | undefined;
  try {
    value = await work;
  } catch {
    value = undefined;
  }
  return click.current() ? { stale: false, value } : { stale: true };
}
