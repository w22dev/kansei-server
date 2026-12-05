import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRail, dotState, paletteDetail } from '../src/web/AgentRail.tsx';
import type { PublicAgent } from '../src/web/api.ts';

const agent = (id: string, name: string, kind: PublicAgent['kind'], runsOn: PublicAgent['runsOn'], extra: Partial<PublicAgent> = {}) =>
  ({ id, name, kind, config: {}, color: '#7454a6', busy: false, state: 'idle', runsOn, context: null, createdAt: '2026-12-02T10:00:00.000Z', ...extra }) as unknown as PublicAgent;

/** One agent of every kind. Their names say nothing of what they run on. */
const agents = [
  agent('a', 'Agent A', 'claude-code', { harness: 'Claude', model: 'Opus 5.5', effort: 'high' }),
  agent('b', 'Iris', 'codex', { harness: 'Codex', model: 'GPT-A', effort: 'medium' }),
  agent('c', 'Juno', 'acp', { harness: 'Hermes', model: 'Anthropic · claude-opus-5-5', detail: 'hermes' }),
  agent('d', 'Wren', 'openai', { harness: 'API', model: 'grok-9', detail: 'api.x.ai' }),
  agent('e', 'Moss', 'command', { harness: 'Cat', detail: 'cat' }),
  agent('f', 'Dots', 'mcp', { harness: 'MCP', app: 'Muse 2.4.1' }),
  agent('g', 'Nell', 'claude-code', { harness: 'Claude' }),
];
const PROVIDERS = /claude|codex|hermes|anthropic|opus|gpt|grok|x\.ai|\bapi\b|\bcat\b|command line|mcp|muse|acp|external app|default model|high|medium/i;

const rail = (showRunsOn: boolean, list = agents) => renderToStaticMarkup(createElement(AgentRail, {
  agents: list, leadAgentId: 'a', selectedId: 'a', unread: {}, showRunsOn,
  onSelect() {}, onReorder() {}, onConnect() {}, onEdit() {}, onSettings() {}, onUsage() {}, onClose() {},
  workspace: { url: '', folder: '', backend: { state: 'none', entry: null } } as never, panel: null, onPanel() {}, onReload() {},
  panes: null, onHideChat() {}, update: null, serverMachine: '', serverAddress: '', dismissedUpdate: null, onOpenUpdates() {}, onDismissUpdate() {}, onResize() {},
}));
/** Only the list: its text and its attributes (tooltips and accessibility labels included), without the class names. */
const listOf = (html: string) => html.match(/<ul class="agent-list">.*?<\/ul>/s)![0].replace(/ class="[^"]*"/g, '');

test('the agent list shows each agent’s provider and model, as before', () => {
  const list = listOf(rail(true));
  for (const words of ['Claude', 'Opus 5.5 · High', 'Codex', 'GPT-A · Medium', 'Hermes', 'claude-opus-5-5', 'grok-9 · api.x.ai', 'Muse 2.4.1', 'Default model']) expect(list).toContain(words);
  expect(list).toContain('title="Claude · Opus 5.5 · High"');
});

test('with them hidden, no provider or model is left in the agent list, tooltips included', () => {
  const html = rail(false);
  expect(listOf(html)).not.toMatch(PROVIDERS);
  expect(html).not.toContain('agent-harness');
  expect(html).not.toContain('agent-sub');
  // The names, the lead's crown, the status marks and the settings buttons stay.
  for (const { name } of agents) expect(html).toContain(`<span>${name}</span>`);
  expect(html).toContain('aria-label="Lead agent"');
  expect(html.match(/aria-label="Idle"/g)).toHaveLength(agents.length);
});

test('with them hidden, what an agent is doing still shows, without what it runs on', () => {
  const busy = [
    agent('a', 'Agent A', 'claude-code', { harness: 'Claude', model: 'Opus 5.5' }, { state: 'working', busy: true }),
    agent('b', 'Iris', 'codex', { harness: 'Codex', model: 'GPT-A' }, { state: 'asking' }),
    agent('c', 'Juno', 'acp', { harness: 'Hermes', model: 'claude-opus-5-5' }, { context: { used: 95, window: 100 } as never }),
  ];
  const list = listOf(rail(false, busy));
  for (const words of ['Working…', 'Waiting for decision', 'Session 95% full']) expect(list).toContain(words);
  expect(list).not.toMatch(PROVIDERS);
});

test('the palette’s agents follow the same choice', () => {
  expect(paletteDetail(agents[0]!, 'idle', true, true)).toBe('Lead · Claude · Opus 5.5 · High');
  expect(paletteDetail(agents[0]!, 'idle', true, false)).toBe('Lead');
  expect(paletteDetail(agents[1]!, 'idle', false, false)).toBe('');
  expect(paletteDetail(agents[1]!, 'working', false, false)).toBe('Working…');
});

test('an agent that waits for a decision says so in place of Working, selected or not, with a turn running or not', () => {
  const waiting = (id: string, name: string, kind: PublicAgent['kind'], busy: boolean) => agent(id, name, kind, {}, { state: 'asking', busy });
  const list = [waiting('a', 'Agent A', 'claude-code', true), waiting('b', 'AGY', 'acp', true), waiting('c', 'Dots', 'mcp', false), agent('d', 'Iris', 'codex', {}, { state: 'working', busy: true })];
  const html = rail(true, list);
  expect(html.match(/class="agent-sub"[^>]*>Waiting for decision</g)).toHaveLength(3);
  expect(html.match(/status-dot asking/g)).toHaveLength(3);
  expect(html.match(/aria-label="Waiting for decision"/g)).toHaveLength(3);
  // Only the one that works says so, or spins.
  expect(html.match(/Working…/g)).toHaveLength(1);
  expect(html.match(/status-dot working/g)).toHaveLength(1);
  // A new reply, or one read already, does not hide it.
  expect(dotState(list[0]!, { a: true })).toBe('asking');
  expect(paletteDetail(list[0]!, 'asking', false, false)).toBe('Waiting for decision');
});
