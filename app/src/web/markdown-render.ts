import { Marked } from 'marked';
import { imageFileType, localFileTarget } from '../file-links.ts';

export const escapeAttr = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Turns a reply's Markdown into HTML (sanitized afterwards, in Markdown.tsx). */
export const md = new Marked({ gfm: true, breaks: true });
md.use({
  renderer: {
    link({ href, tokens }) {
      const target = localFileTarget(href);
      if (!target) return false;
      const label = this.parser.parseInline(tokens);
      return `<a class="file-open" href="#file" data-file-path="${escapeAttr(target)}">${label}</a>`;
    },
    // A picture of a file on the Kansei machine is not an address the page can load: it gets one from the server once
    // the message it is in is known (decorateFileLinks), or becomes a file link.
    image({ href, text }) {
      const target = localFileTarget(href);
      if (!target || !imageFileType(target)) return false;
      return `<img data-file-image="${escapeAttr(target)}" alt="${escapeAttr(text)}">`;
    },
  },
});

