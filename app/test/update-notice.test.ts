import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRail } from '../src/web/AgentRail.tsx';
import type { AppInfo, UpdateInfo } from '../src/web/api.ts';
import type { Panes } from '../src/web/App.tsx';
import { DISMISSED_UPDATE_KEY, updateNotice } from '../src/web/update-notice.ts';

const feed = (latest: string, available = true): UpdateInfo => ({
  current: '0.5.2-dev.2', channel: 'dev', latest, latestChannel: 'dev', available,
  publishedAt: null, notesUrl: null, downloadUrl: null, checkedAt: null,
});

test('the pill names the server whose update it is', () => {
  // This page has no app of its own to update, so there is only ever the server's update.
  expect(updateNotice(feed('0.5.2-dev.3'), 'studio', 'studio.example', null)).toEqual({
    version: '0.5.2-dev.3',
    name: 'studio',
    label: 'Update studio · v0.5.2-dev.3',
    help: 'Kansei v0.5.2-dev.3 is available for studio. Update the Kansei app on studio.',
  });
});

test('the name the server reports wins over the address it was opened at', () => {
  const notice = updateNotice(feed('0.5.2'), 'studio', 'work.example', null);
  expect(notice?.label).toBe('Update studio · v0.5.2');
  expect(notice?.help).toBe('Kansei v0.5.2 is available for studio. Update the Kansei app on studio.');
  // The address only stands in for a server that reports none.
  const unnamed = updateNotice(feed('0.5.2'), '', 'work.example', null);
  expect(unnamed?.label).toBe('Update work.example · v0.5.2');
  expect(unnamed?.help).toBe('Kansei v0.5.2 is available for work.example. Update the Kansei app on work.example.');
});

test('a server without a name is "server"', () => {
  for (const machine of ['', '  ']) {
    const notice = updateNotice(feed('0.5.2'), machine, '127.0.0.1', null);
    expect(notice?.label).toBe('Update server · v0.5.2');
    expect(notice?.help).toBe('Kansei v0.5.2 is available for the server. Update the Kansei app on its Mac.');
  }
});

test('nothing newer, nothing shown', () => {
  expect(updateNotice(null, 'studio', 'studio.example', null)).toBeNull();
  expect(updateNotice(feed('0.5.2-dev.2', false), 'studio', 'studio.example', null)).toBeNull();
});

test('dismissing hides that version only, under a key of the server\'s own', () => {
  expect(updateNotice(feed('0.5.2-dev.3'), 'studio', 'studio.example', '0.5.2-dev.3')).toBeNull();
  expect(updateNotice(feed('0.5.2-dev.4'), 'studio', 'studio.example', '0.5.2-dev.3')?.version).toBe('0.5.2-dev.4');
  expect(DISMISSED_UPDATE_KEY).toBe('kansei.dismissedUpdate.server');
});

/** The rail as drawn with an update of studio's. */
const rail = (panes: Panes) => renderToStaticMarkup(createElement(AgentRail, {
  agents: [], leadAgentId: null, selectedId: null, unread: {}, showRunsOn: true, onSelect() {}, onReorder() {}, onConnect() {}, onEdit() {},
  onSettings() {}, onUsage() {}, onClose() {}, panel: null, onPanel() {}, onReload() {}, panes, onHideChat() {},
  workspace: { url: 'http://127.0.0.1:8801/', backend: { state: 'none' } } as unknown as AppInfo['workspace'],
  update: feed('0.5.2-dev.3'), serverMachine: 'studio', serverAddress: 'work.example', dismissedUpdate: null, onOpenUpdates() {}, onDismissUpdate() {}, onResize() {},
}));
const help = 'Kansei v0.5.2-dev.3 is available for studio. Update the Kansei app on studio.';

test('the rail shows the name and version apart, so only the name can be cut short', () => {
  const html = rail('both');
  expect(html).toContain('<span class="update-pill-version">v0.5.2-dev.3</span>');
  expect(html).toContain('<span class="update-pill-name">studio</span>');
  expect(html).toContain(`title="${help}"`);
  expect(html).toContain('Dismiss update notice');
  expect(html).not.toContain('work.example');
});

test('the slim strip names the server to a screen reader and cannot dismiss', () => {
  const html = rail('workspace');
  expect(html).toContain(`aria-label="Update: ${help}"`);
  expect(html).not.toContain('Dismiss update notice');
});
