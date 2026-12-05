/**
 * Starts every kind of agent program once, the ways Kansei does (a turn, the connection check, the version check, the
 * usage reading), for agent-env.test.ts. The programs on its PATH are fakes that write down the environment they got.
 */
// First: the adapters and runs.ts import each other.
import '../../src/server/core.ts';
import { acpAdapter } from '../../src/server/adapters/acp.ts';
import { claudeAdapter } from '../../src/server/adapters/claude.ts';
import { codexAdapter } from '../../src/server/adapters/codex.ts';
import { commandAdapter } from '../../src/server/adapters/command.ts';
import type { Adapter, RunInput } from '../../src/server/adapters/types.ts';
import { checkAgent } from '../../src/server/models.ts';
import { Runtimes } from '../../src/server/runtimes.ts';
import type { Agent, AgentKind } from '../../src/server/types.ts';
import { Usage } from '../../src/server/usage.ts';

// Version checks look up the newest release; this test stays off the network.
globalThis.fetch = (async () => { throw new Error('No network in this test.'); }) as unknown as typeof fetch;

const cwd = process.env.FAKE_CWD!;
const agent = (kind: AgentKind, command?: string) => ({ id: kind, name: 'Test', kind, config: command ? { command } : {} }) as Agent;
const ADAPTERS: Partial<Record<AgentKind, Adapter>> = { 'claude-code': claudeAdapter, codex: codexAdapter, acp: acpAdapter, command: commandAdapter };
const agents = [
  agent('claude-code'), agent('codex'),
  ...['cursor-agent acp', 'agy acp', 'gemini --acp', 'hermes acp', 'opencode acp', 'goose acp', 'kiro-cli acp', 'mystery acp'].map((command) => agent('acp', command)),
  agent('command', 'script "$KANSEI_PROMPT"'), agent('command', 'true | piped'),
];

for (const entry of agents) {
  const input = {
    agent: entry, system: '', prompt: 'Hello', attachments: [], attachmentsFolder: cwd, history: [], notes: '', systemChanged: false, cwd,
    mcpUrl: 'http://127.0.0.1:1/mcp', sessionId: null, signal: new AbortController().signal, tools: { list: () => [], call: async () => '' },
    onText() {}, onActivity() {}, onSession() {}, onUsage() {}, onPart() {}, onStatus() {}, ask: async () => null,
  } as unknown as RunInput;
  // The fakes stop without answering, so each of these fails; only what they were given matters.
  await ADAPTERS[entry.kind]!(input).catch(() => {});
  await checkAgent(entry.kind, entry.config, cwd);
  if (entry.config.command !== 'true | piped') await new Runtimes().version(entry).catch(() => {});
}
await new Usage(cwd, () => agents, undefined, undefined, true).report('refresh');
process.exit(0);
