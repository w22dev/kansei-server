import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { PROMPT_TIMEOUT_MS } from '../src/server/runs.ts';

/**
 * A stand-in for the `claude` CLI that replies with how long it would wait for a silent call to Kansei's MCP server.
 * The rule is Claude Code's own (2.1.329 to 2.1.334): the call is dropped after `MCP_TOOL_TIMEOUT` (or the server's
 * `timeout`) in all, and after 5 minutes without a word from a server reached over HTTP (or
 * `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, or the server's `timeout` if that is longer), whichever is sooner.
 */
const FAKE_CLAUDE = `#!${process.execPath}
const args = process.argv.slice(2);
const server = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.kansei;
const own = server.timeout >= 1000 ? server.timeout : undefined;
const number = (name) => (process.env[name] === undefined ? undefined : Number(process.env[name]));
const total = own ?? number('MCP_TOOL_TIMEOUT') ?? 100_000_000;
const idle = number('CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT') ?? 300_000;
const wait = idle <= 0 ? total : Math.min(Math.max(idle, own ?? 0), total);
for await (const chunk of Bun.stdin.stream()) {
  const { uuid } = JSON.parse(new TextDecoder().decode(chunk));
  console.log(JSON.stringify({ type: 'result', result: String(wait), user_message_uuids: [uuid] }));
  break;
}
process.exit(0);
`;

/**
 * Bun finds a program on the PATH it started with (see login-path.ts), so the test runs itself again with the
 * stand-in first on it.
 */
test('Claude Code waits for the owner as long as Kansei does, and longer than its own limits', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'kansei-claude-'));
  try {
    const program = join(folder, 'claude');
    writeFileSync(program, FAKE_CLAUDE);
    chmodSync(program, 0o755);
    const run = join(folder, 'run.ts');
    writeFileSync(run, `
      import { createTestApp } from ${JSON.stringify(join(import.meta.dir, 'helpers.ts'))};
      const app = await createTestApp();
      const claude = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
      const reply = await app.core.runs.send(claude.id, 'Hi').reply;
      console.log('WAITS ' + (reply?.error ?? reply?.text));
      app.close();
      process.exit(0);
    `);
    const waits = async (env: Record<string, string> = {}) => {
      const { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: _idle, MCP_TOOL_TIMEOUT: _total, ...rest } = process.env;
      const proc = Bun.spawn([process.execPath, run], { env: { ...rest, ...env, PATH: `${folder}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const line = out.match(/^WAITS (.*)$/m)?.[1];
      if (!line) throw new Error(err || out);
      return Number(line);
    };
    expect(await waits()).toBeGreaterThan(PROMPT_TIMEOUT_MS);
    // The owner's own, shorter limits for other servers do not cut Kansei's short.
    expect(await waits({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '60000', MCP_TOOL_TIMEOUT: '60000' })).toBeGreaterThan(PROMPT_TIMEOUT_MS);
  } finally { rmSync(folder, { recursive: true, force: true }); }
}, 30_000);
