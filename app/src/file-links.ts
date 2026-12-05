/** Matches a trailing line/column reference such as `:42`, `:42:10`, `#L12`, or `#L12-L20`. */
export const LINE_SUFFIX = /(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/;

/** Removes a trailing line/column reference so a file path can be checked on disk. */
export const stripLineSuffix = (path: string): string => path.replace(LINE_SUFFIX, '');

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * If a Markdown link target refers to a local file or folder (absolute path, `~/…`, `file:///…`,
 * or workspace-relative path, optionally with `:line` or `#L…`), returns the decoded path string.
 * Web links, anchors, and other URL schemes return null.
 */
export function localFileTarget(href: string): string | null {
  const text = href.trim();
  if (!text || text.length > 2000 || /[\0\r\n]/.test(text)) return null;
  if (text.startsWith('#') || text.startsWith('//')) return null;

  if (/^file:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
    const pathname = safeDecode(url.pathname);
    return pathname || null;
  }

  if (text.includes('://')) return null;
  if (/^(?:mailto|tel|sms|data|javascript|vbscript|blob|about|urn|geo|facetime):/i.test(text)) return null;
  // Reject unknown schemes like "obsidian:open" while allowing "server.ts:42" and "api.ts:42:10".
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?::\d+)?$)/.test(text)) return null;
  if (/^www\./i.test(text)) return null;

  // The fragment goes before the name is decoded, so a "#" written as %23 stays part of the file's name.
  const clean = safeDecode(text.replace(/#(?!L\d+(?:-L?\d+)?$)[^/]*$/, ''));
  if (clean.startsWith('//')) return null;
  return clean || null;
}

/**
 * Cheap syntactic pre-filter for inline code spans before asking the server whether they exist on disk.
 * Deliberately conservative about shell operators and prose, while accepting paths with spaces, `~/…`,
 * `/…`, `./…`, `folder/file`, or `name.ext` (plus optional `:line[:col]`).
 */
export function looksLikeFilePath(raw: string): boolean {
  const text = raw.trim();
  if (text.length < 2 || text.length > 500) return false;
  if (/[\0\n\r\t]/.test(text) || text.includes('://') || /[|;&<>`$*?"']/.test(text)) return false;
  if (/^[-@#]/.test(text)) return false;
  if (text.startsWith('~/') && text.length > 2) return true;
  if (text.startsWith('/') && !text.startsWith('//') && text.length > 1) return true;
  if (text.startsWith('./') && text.length > 2) return true;
  if (text.includes('/') && !/\s\/\s/.test(text)) return true;
  return /^[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?$/.test(text);
}

/** Picture files the chat can preview (and the browser can draw), by extension. SVG is left out: it can run script. */
export const IMAGE_FILE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

/** The picture type of a file path, or null when it is not a picture the chat can preview. */
export function imageFileType(path: string): string | null {
  const name = stripLineSuffix(path).split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  // Own keys only: "constructor" or "__proto__" is not a picture type.
  return Object.hasOwn(IMAGE_FILE_TYPES, extension) ? IMAGE_FILE_TYPES[extension]! : null;
}
