import { expect, test } from 'bun:test';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppInfo } from '../src/web/api.ts';
import { WorkspacePane } from '../src/web/Workspace.tsx';

const workspace = { url: 'http://127.0.0.1:8801/', backend: { state: 'none' } } as unknown as AppInfo['workspace'];

/** The Workspace page's frame as the web UI draws it. */
function frame(): string {
  const html = renderToStaticMarkup(createElement(WorkspacePane, {
    workspace, agents: [], latestCommit: null, focusCommit: null, panel: null, onPanel() {}, reloads: 0, onReload() {},
    frame: createRef<HTMLIFrameElement>(), onFrameLoad() {},
  }));
  const tag = html.match(/<iframe[^>]*>/)?.[0];
  if (!tag) throw new Error(`no iframe in ${html}`);
  return tag;
}

test('the Workspace frame may ask for the location and still write to the clipboard', () => {
  // The page is on another origin (8801), so without `geolocation` here the browser refuses it before asking.
  const allow = frame().match(/ allow="([^"]*)"/)?.[1] ?? '';
  const features = allow.split(';').map((entry) => entry.trim().split(/\s+/)[0]);
  expect(features).toContain('geolocation');
  expect(features).toContain('clipboard-write');
  // Granted to the page's own origin only (the default for an iframe's allow), not to every origin it might embed.
  expect(allow).not.toContain('*');
});
