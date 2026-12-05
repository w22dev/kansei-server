import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { imageFileType, looksLikeFilePath } from '../file-links.ts';
import { api, type ResolvedFile } from './api.ts';
import { ImagePreviewContext } from './ImagePreview.tsx';
import { answers, batches, galleryFor, localPictureMode, pictureClicks, pictureNote, settle } from './image-gallery.ts';
import { md } from './markdown-render.ts';

/** The message a Markdown text belongs to: the server previews only the files that message links to. */
export const MessageIdContext = createContext<string | null>(null);

/** Tells Markdown links whether Kansei is running on the same machine as the browser and which OS it uses. */
export const FileEnvContext = createContext<{ local: boolean; previews?: boolean; platform: string }>({ local: false, previews: false, platform: '' });

// Web links in a reply open outside the app; local file links stay in Kansei and trigger open/reveal.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    if (node.hasAttribute('data-file-path')) {
      node.removeAttribute('target');
      node.removeAttribute('rel');
    } else {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  }
});

// The Copy, Check and Folder icons from lucide, inlined because this HTML is built as a string.
const svg = (body: string, cls: string, size = 14) =>
  `<svg class="${cls}" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const COPY_BUTTON =
  '<button type="button" class="icon-button code-copy" title="Copy code" aria-label="Copy code">' +
  svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>', 'when-idle') +
  svg('<path d="M20 6 9 17l-5-5"/>', 'when-copied') +
  '</button>';
const REVEAL_ICON = svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>', 'file-reveal-icon', 13);

const MAX_CACHE = 1000;
const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 10_000;
const fileCache = new Map<string, { value: ResolvedFile | null; expires: number }>();

function cachedFile(path: string): ResolvedFile | null | undefined {
  const entry = fileCache.get(path);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) {
    fileCache.delete(path);
    return undefined;
  }
  return entry.value;
}

function setCachedFile(path: string, value: ResolvedFile | null) {
  if (fileCache.size >= MAX_CACHE && !fileCache.has(path)) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) fileCache.delete(oldest);
  }
  fileCache.set(path, { value, expires: Date.now() + (value ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) });
}

/**
 * Whether the server would preview a picture file for a message (/files/previewable, the same checks as the preview
 * itself), by message and path as the message writes it. Only how links look and what the gallery holds depend on it;
 * a click asks again. The last answer stays shown while a newer one is asked for, so nothing flickers.
 */
const previewCache = new Map<string, { value: boolean; at: number }>();
const previewKey = (messageId: string, path: string) => `${messageId}\n${path}`;
/** Answers from before this moment are asked for again (the window came back into focus). */
let previewStaleBefore = 0;

function cachedPreviewable(messageId: string | null, path: string): boolean | undefined {
  return messageId ? previewCache.get(previewKey(messageId, path))?.value : undefined;
}

/** Whether to ask (again) about a picture: never asked, asked before the window came back, or asked a while ago. */
function previewNeedsAsking(messageId: string, path: string): boolean {
  const entry = previewCache.get(previewKey(messageId, path));
  if (!entry) return true;
  return entry.at < previewStaleBefore || Date.now() - entry.at > (entry.value ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
}

/**
 * When the window comes back into focus, files may have changed while it was away: every chat asks again how its
 * picture links should look, keeping what it shows until the answers come.
 */
const previewRefreshers = new Set<() => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    previewStaleBefore = Date.now();
    for (const refresh of previewRefreshers) refresh();
  });
}

function setCachedPreviewable(messageId: string, path: string, value: boolean) {
  const key = previewKey(messageId, path);
  if (previewCache.size >= MAX_CACHE && !previewCache.has(key)) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
  previewCache.set(key, { value, at: Date.now() });
}

/**
 * Parses and sanitizes Markdown once per text update: wraps each code block with a copy button
 * and collects inline code spans that look like local file paths.
 */
/**
 * Parsed replies by their text, newest use last, so a message drawn again (shown earlier messages, a chat opened again)
 * is not parsed again. A reply still streaming changes text with every word, so only finished ones are kept.
 */
type Parsed = { baseHtml: string; candidates: string[]; pictures: string[] };
const parsedCache = new Map<string, Parsed>();
const PARSED_CACHE_SIZE = 400;

function cachedMarkdown(text: string, streaming: boolean): Parsed {
  const hit = parsedCache.get(text);
  if (hit) {
    parsedCache.delete(text);
    parsedCache.set(text, hit);
    return hit;
  }
  const parsed = prepareMarkdown(text);
  if (streaming) return parsed;
  parsedCache.set(text, parsed);
  if (parsedCache.size > PARSED_CACHE_SIZE) parsedCache.delete(parsedCache.keys().next().value!);
  return parsed;
}

function prepareMarkdown(text: string): Parsed {
  const rawHtml = md.parse(text, { async: false });
  const cleanHtml = DOMPurify.sanitize(rawHtml, { FORBID_TAGS: ['style', 'form', 'input', 'iframe'] });
  const template = document.createElement('template');
  template.innerHTML = cleanHtml;

  for (const pre of template.content.querySelectorAll('pre')) {
    const block = document.createElement('div');
    block.className = 'code-block';
    pre.replaceWith(block);
    block.append(pre);
    block.insertAdjacentHTML('beforeend', COPY_BUTTON);
  }

  const candidates = new Set<string>();
  for (const code of template.content.querySelectorAll('code')) {
    if (code.closest('pre, a')) continue;
    const candidate = (code.textContent ?? '').trim();
    if (looksLikeFilePath(candidate)) candidates.add(candidate);
  }
  // Picture files the reply names, as it writes them (links, pictures, inline code): the server says which it would
  // preview here, and only those are shown as pictures.
  const pictures = new Set<string>();
  for (const element of template.content.querySelectorAll<HTMLElement>('a.file-open[data-file-path], img[data-file-image]')) {
    const path = element.dataset.filePath ?? element.dataset.fileImage!;
    if (imageFileType(path)) pictures.add(path);
  }
  for (const candidate of candidates) if (imageFileType(candidate)) pictures.add(candidate);
  return { baseHtml: template.innerHTML, candidates: [...candidates], pictures: [...pictures] };
}

/**
 * Wraps resolved file links and inline code file references with Open and Reveal actions. Pictures of files on this
 * machine load through the server for their message where this client may preview them; elsewhere (Remote, or a file
 * this machine cannot find) they are file links, with a note where the file is.
 */
function decorateFileLinks(baseHtml: string, env: { local: boolean; previews?: boolean; platform: string }, messageId: string | null): string {
  const { local, platform } = env;
  const previews = env.previews === true;
  const template = document.createElement('template');
  template.innerHTML = baseHtml;

  for (const img of template.content.querySelectorAll<HTMLImageElement>('img[data-file-image]')) {
    const path = img.dataset.fileImage!;
    if (localPictureMode(path, { previews, messageId, previewable: cachedPreviewable(messageId, path) }) === 'preview') {
      img.src = api.localImageUrl(path, messageId!);
      continue;
    }
    const link = document.createElement('a');
    link.className = 'file-open';
    link.href = '#file';
    link.dataset.filePath = path;
    link.textContent = img.alt || path.split(/[\\/]/).pop() || path;
    img.replaceWith(link);
  }

  if (local) {
    for (const code of template.content.querySelectorAll('code')) {
      if (code.closest('pre, a')) continue;
      const candidate = (code.textContent ?? '').trim();
      const resolved = cachedFile(candidate);
      if (!resolved) continue;
      const link = document.createElement('a');
      link.className = 'file-open file-code';
      link.href = '#file';
      link.dataset.filePath = resolved.path;
      link.dataset.fileKind = resolved.kind;
      // As the message writes it: what the message links, so what the preview is asked about.
      link.dataset.fileRef = candidate;
      code.replaceWith(link);
      link.append(code);
    }
  }

  const revealLabel = platform === 'darwin' ? 'Reveal in Finder' : 'Show in folder';
  for (const link of template.content.querySelectorAll<HTMLAnchorElement>('a.file-open[data-file-path]')) {
    const path = link.dataset.filePath!;
    const kind = link.dataset.fileKind ?? cachedFile(path)?.kind;
    link.title = local
      ? `${kind === 'directory' ? 'Open folder' : 'Open'} ${path}`
      : `${path} — Click to copy path`;

    // A picture opens in the chat's preview, among the message's other pictures, where this client may preview it.
    const ref = link.dataset.fileRef ?? path;
    if (localPictureMode(ref, { previews, messageId, previewable: cachedPreviewable(messageId, ref) }) === 'preview') {
      link.dataset.previewSrc = api.localImageUrl(ref, messageId!);
    }

    const wrap = document.createElement('span');
    wrap.className = 'file-link';
    link.replaceWith(wrap);
    wrap.append(link);

    if (local) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'file-reveal';
      button.dataset.filePath = path;
      button.title = revealLabel;
      button.setAttribute('aria-label', `${revealLabel}: ${path}`);
      button.innerHTML = REVEAL_ICON;
      wrap.append(button);
    }
    // A picture this client cannot show: say where it is, quietly, rather than a picture that does not load.
    if (!previews && imageFileType(path)) {
      const note = document.createElement('span');
      note.className = 'file-note';
      note.textContent = pictureNote(local, platform);
      wrap.append(note);
    }
  }
  return template.innerHTML;
}

/** Renders an agent's reply. The HTML is sanitized because the text comes from a model. */
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const fileEnv = useContext(FileEnvContext);
  const { local } = fileEnv;
  const preview = useContext(ImagePreviewContext);
  const messageId = useContext(MessageIdContext);
  const [checkTick, setCheckTick] = useState(0);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const noticeTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
  }, []);

  const showNotice = (text: string, error: boolean) => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setNotice({ text, error });
    noticeTimer.current = window.setTimeout(() => { setNotice(null); noticeTimer.current = null; }, 4000);
  };

  const parsed = useMemo(() => cachedMarkdown(text, streaming), [text, streaming]);

  useEffect(() => {
    if (!local || streaming || !parsed.candidates.length) return;
    const missing = parsed.candidates.filter((candidate) => cachedFile(candidate) === undefined);
    if (!missing.length) return;
    let cancelled = false;
    void (async () => {
      for (let index = 0; index < missing.length; index += 100) {
        const chunk = missing.slice(index, index + 100);
        try {
          const { files } = await api.checkFiles(chunk);
          let anyFound = false;
          for (const candidate of chunk) {
            const resolved = files[candidate] ?? null;
            setCachedFile(candidate, resolved);
            if (resolved) anyFound = true;
          }
          if (!cancelled && anyFound) setCheckTick((tick) => tick + 1);
        } catch {
          // Ignore transient errors; uncached paths can be checked on a future update.
        }
      }
    })();
    return () => { cancelled = true; };
  }, [parsed.candidates, local, streaming]);

  const previews = fileEnv.previews === true;
  const [refreshes, setRefreshes] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const refresh = () => setRefreshes((count) => count + 1);
    previewRefreshers.add(refresh);
    return () => { previewRefreshers.delete(refresh); };
  }, []);

  // How picture links look and which pictures the gallery holds. A click never relies on it (handleClick asks again).
  useEffect(() => {
    if (!previews || !messageId || streaming || !parsed.pictures.length) return;
    const missing = parsed.pictures.filter((path) => previewNeedsAsking(messageId, path));
    if (!missing.length) return;
    let cancelled = false;
    void (async () => {
      // In batches the server answers whole; a path left unanswered stays unknown (a link that still asks on click).
      for (const batch of batches(missing)) {
        try {
          const answered = answers(batch, await api.previewable(messageId, batch));
          for (const [path, yes] of answered) setCachedPreviewable(messageId, path, yes);
          if (!cancelled) setCheckTick((tick) => tick + 1);
        } catch {
          // Unknown for now: asked again on a later update, or on click.
        }
      }
    })();
    return () => { cancelled = true; };
  }, [parsed.pictures, previews, messageId, streaming, refreshes]);

  const html = useMemo(() => {
    if (!parsed.baseHtml.includes('data-file-path') && !parsed.baseHtml.includes('data-file-image') && (!local || !parsed.candidates.length)) return parsed.baseHtml;
    return decorateFileLinks(parsed.baseHtml, fileEnv, messageId);
  }, [parsed.baseHtml, parsed.candidates.length, fileEnv, local, messageId, checkTick, refreshes]);

  const runFileAction = async (action: 'open' | 'reveal', path: string) => {
    try {
      await (action === 'reveal' ? api.revealFile(path) : api.openFile(path));
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'Could not open that file.', true);
    }
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    const copyButton = target.closest<HTMLButtonElement>('.code-copy');
    if (copyButton) {
      const code = copyButton.parentElement?.querySelector('pre')?.textContent;
      if (code == null) return;
      void navigator.clipboard.writeText(code.replace(/\n$/, '')).then(() => {
        copyButton.classList.add('copied');
        setTimeout(() => copyButton.classList.remove('copied'), 1500);
      });
      return;
    }

    const revealButton = target.closest<HTMLButtonElement>('.file-reveal');
    if (revealButton?.dataset.filePath) {
      event.preventDefault();
      event.stopPropagation();
      void runFileAction('reveal', revealButton.dataset.filePath);
      return;
    }

    const fileLink = target.closest<HTMLAnchorElement>('a.file-open[data-file-path]');
    if (fileLink?.dataset.filePath) {
      event.preventDefault();
      const path = fileLink.dataset.filePath;
      if (!local) {
        void navigator.clipboard.writeText(path).then(
          () => showNotice(`Copied path: ${path}`, false),
          () => showNotice('Could not copy path.', true),
        );
        return;
      }
      // A picture shows large in the chat; Cmd/Ctrl-click opens it in its app, Alt-click shows it in its folder.
      const ref = fileLink.dataset.fileRef ?? path;
      if (preview && previews && messageId && imageFileType(ref) && !event.altKey && !event.metaKey && !event.ctrlKey) {
        void openPicture(fileLink, ref, path);
        return;
      }
      void runFileAction(event.altKey ? 'reveal' : 'open', path);
    }
  };

  /**
   * A click on a link to a picture file: the server decides now, with the same checks as the preview itself, whatever
   * the link looked like. Previewable: the preview, among the message's pictures. Not (or no answer): what any file
   * link does, open it on the Mac.
   */
  const openPicture = async (link: HTMLAnchorElement, ref: string, path: string) => {
    // Only the latest click acts; Escape while it waits ends it too (see LatestClick).
    const click = pictureClicks.start();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') pictureClicks.end(); };
    window.addEventListener('keydown', onKey);
    const told = await settle(click, api.previewable(messageId!, [ref], click.signal));
    window.removeEventListener('keydown', onKey);
    if (told.stale) return;
    const yes = told.value ? answers([ref], told.value).get(ref) : undefined;
    if (yes !== undefined) setCachedPreviewable(messageId!, ref, yes);
    setCheckTick((tick) => tick + 1);
    if (yes && preview) {
      // The message may have been drawn again while the server answered: use the link as it is on the page now.
      const live = (link.isConnected ? link : null)
        ?? [...(container.current?.querySelectorAll<HTMLAnchorElement>('a.file-open[data-file-path]') ?? [])]
          .find((each) => (each.dataset.fileRef ?? each.dataset.filePath) === ref)
        ?? link;
      live.dataset.previewSrc = api.localImageUrl(ref, messageId!);
      preview(galleryFor(live));
      return;
    }
    void runFileAction('open', path);
  };

  return (
    <>
      <div className="markdown" ref={container} onClick={handleClick} dangerouslySetInnerHTML={{ __html: html }} />
      {notice && <div className={`file-link-notice${notice.error ? ' error' : ''}`} role="status">{notice.text}</div>}
    </>
  );
});
