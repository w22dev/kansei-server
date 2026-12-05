import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentEnv, soleProgram } from '../src/server/adapters/env.ts';

/** What every program needs, plus settings that look a little like credentials but are not. */
const NEEDED: Record<string, string> = {
  PATH: '/usr/bin:/bin', HOME: '/Users/owner', USER: 'owner', SHELL: '/bin/zsh', TMPDIR: '/tmp', TERM: 'xterm', LANG: 'ja_JP.UTF-8', LC_ALL: 'ja_JP.UTF-8', TZ: 'Asia/Tokyo',
  HTTPS_PROXY: 'http://proxy:8080', http_proxy: 'http://proxy:8080', NO_PROXY: 'localhost', SSL_CERT_FILE: '/certs.pem', NODE_EXTRA_CA_CERTS: '/ca.pem',
  SSH_AUTH_SOCK: '/tmp/ssh', SSH_ASKPASS: '/askpass', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', XDG_CONFIG_HOME: '/Users/owner/.config', NVM_DIR: '/nvm', JAVA_HOME: '/java',
  CLAUDE_CONFIG_DIR: '/claude', CODEX_HOME: '/codex', ANTHROPIC_MODEL: 'opus', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9000', MAX_THINKING_TOKENS: '9000', AWS_REGION: 'us-east-1', GOOGLE_CLOUD_PROJECT: 'mine',
  // git's and npm's own, which no AI provider issues.
  GH_TOKEN: 'gh', GITHUB_TOKEN: 'gh', NPM_TOKEN: 'npm',
};
/** Plain API keys and other tools' tokens. Every agent gets these, whoever issued them. */
const FOR_ALL: Record<string, string> = {
  ...Object.fromEntries([
    'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_OPENAI_API_KEY', 'CODEX_API_KEY', 'CURSOR_API_KEY',
    'XAI_API_KEY', 'MISTRAL_API_KEY', 'HF_TOKEN', 'HERMES_API_KEY', 'OPENCODE_API_KEY', 'GOOSE_SERVER_SECRET_KEY', 'KIRO_API_KEY', 'BRAND_NEW_PROVIDER_API_KEY', 'SOME_API_KEY_2',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'AZURE_CLIENT_SECRET', 'SERVICE_PASSWORD', 'LOWER_case_token',
  ].map((name) => [name, `value of ${name}`])),
  ANTHROPIC_API_KEY: 'sk-ant-api03-mine',
  // A gateway's own token, not Claude's sign-in.
  ANTHROPIC_AUTH_TOKEN: 'gateway-token',
};

/** Each program Kansei can start, and the sign-ins that are its own and no other program's. */
const RUNTIMES: Record<string, string[]> = {
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'ANTHROPIC_TOKEN'],
  codex: ['CODEX_ACCESS_TOKEN', 'CODEX_AUTH_JSON'],
  'cursor-agent': ['CURSOR_AUTH_TOKEN'],
  agy: ['ANTIGRAVITY_CSRF_TOKEN'],
  gemini: ['GOOGLE_CLOUD_ACCESS_TOKEN'],
  hermes: [], 'hermes-acp': [], opencode: [], goose: [], 'kiro-cli': [],
};
const SIGN_INS = Object.values(RUNTIMES).flat();
const SOURCE: Record<string, string> = {
  ...NEEDED, ...FOR_ALL, ...Object.fromEntries(SIGN_INS.map((name) => [name, `value of ${name}`])),
  // Hermes takes a Claude subscription's token under this name; only the value says what it is.
  ANTHROPIC_TOKEN: 'sk-ant-oat01-mine',
};
const signInsIn = (env: Record<string, string>) => SIGN_INS.filter((name) => name in env).sort();

describe('the environment an agent’s program gets', () => {
  for (const [program, own] of Object.entries(RUNTIMES)) {
    test(`${program}: its own sign-in, nobody else’s, every API key, and everything it needs`, () => {
      const env = agentEnv(program, {}, SOURCE);
      expect(signInsIn(env)).toEqual([...own].sort());
      expect(env).toMatchObject({ ...NEEDED, ...FOR_ALL });
    });
  }

  test('a program Kansei does not know, or cannot name, gets API keys but no sign-in', () => {
    for (const program of ['qwen', 'claude-agent-acp', 'codex-acp', 'npx', 'env', 'constructor', null]) {
      const env = agentEnv(program, {}, SOURCE);
      expect([program, signInsIn(env)]).toEqual([program, []]);
      expect(env).toMatchObject({ ...NEEDED, ...FOR_ALL });
    }
  });

  test('a Claude subscription’s token is known by its value, under any name; an API key is not one', () => {
    for (const token of ['sk-ant-oat01-x', 'sk-ant-ort01-x', 'sk-ant-sid01-x', 'sk-ant-sid02-x', 'sk-ant-si-x', 'sk-ant-ccsr-x', 'Authorization: Bearer sk-ant-oat01-x']) {
      for (const name of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'MY_TOKEN']) {
        expect([token, name, agentEnv('hermes', {}, { [name]: token })]).toEqual([token, name, {}]);
        expect(agentEnv(null, {}, { [name]: token })).toEqual({});
        expect(agentEnv('claude', {}, { [name]: token })).toEqual({ [name]: token });
      }
    }
    for (const key of ['sk-ant-api03-x', 'sk-ant-admin01-x', 'sk-proj-x', 'sk-or-v1-x']) expect(agentEnv('hermes', {}, { ANTHROPIC_API_KEY: key })).toEqual({ ANTHROPIC_API_KEY: key });
  });

  test('a ChatGPT or Cursor sign-in is known by who issued it, under any name; other tokens of that form go to everyone', () => {
    const jwt = (payload: object) => `${[{ alg: 'none' }, payload].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')}.sig`;
    for (const [iss, owner] of [['https://auth.openai.com', 'codex'], ['https://auth0.openai.com/', 'codex'], ['https://authentication.cursor.sh', 'cursor-agent']] as const) {
      for (const value of [jwt({ iss }), JSON.stringify({ tokens: { access_token: jwt({ iss }) } })]) {
        for (const program of [...Object.keys(RUNTIMES), null]) {
          expect([iss, program, agentEnv(program, {}, { SOME_TOKEN: value })]).toEqual([iss, program, program === owner ? { SOME_TOKEN: value } : {}]);
        }
      }
    }
    for (const value of [jwt({ iss: 'https://example.com' }), jwt({ iss: 'https://auth.openai.com.example.com' }), jwt({}), 'eyJx.eyJ!.x', 'eyJx.eyJhIjo.x']) {
      expect(agentEnv('hermes', {}, { SERVICE_TOKEN: value })).toEqual({ SERVICE_TOKEN: value });
    }
  });

  test('a sign-in whose name and value point to different vendors goes to no program', () => {
    const cursor = `eyJh.${Buffer.from(JSON.stringify({ iss: 'https://authentication.cursor.sh' })).toString('base64url')}.sig`;
    const mixed: Record<string, string> = {
      // QA's case: the name is Codex's or Cursor's, the value is Claude's.
      CODEX_ACCESS_TOKEN: 'sk-ant-oat01-synthetic', CODEX_AUTH_JSON: '{"access_token":"sk-ant-oat01-synthetic"}', CURSOR_AUTH_TOKEN: 'sk-ant-sid01-synthetic',
      CURSOR_IDENTITY_TOKEN: 'sk-ant-ort01-synthetic', GOOGLE_CLOUD_ACCESS_TOKEN: 'sk-ant-oat01-synthetic', ANTIGRAVITY_CSRF_TOKEN: 'sk-ant-oat01-synthetic',
      CLAUDE_CODE_OAUTH_TOKEN: cursor,
      // Two vendors' sign-ins in one value.
      BOTH: `sk-ant-oat01-synthetic ${cursor}`,
    };
    for (const program of [...Object.keys(RUNTIMES), 'unknown', null]) expect([program, agentEnv(program, {}, { PATH: '/bin', ...mixed })]).toEqual([program, { PATH: '/bin' }]);
  });

  test('what Kansei adds is kept; Kansei’s own variables and an outer agent session’s are not', () => {
    const env = agentEnv('claude', { MCP_TOOL_TIMEOUT: '1' }, { KANSEI_HOME: '/k', CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_TOKEN: 'x', PATH: '/bin', GONE: undefined });
    expect(env).toEqual({ PATH: '/bin', MCP_TOOL_TIMEOUT: '1' });
  });

  test('a command’s program is only trusted with a sign-in when it is certain which program runs', () => {
    for (const [command, program] of [
      ['claude -p', 'claude'], ['  FOO=1 BAR=/x /usr/local/bin/cursor-agent -p "$KANSEI_PROMPT"', 'cursor-agent'], ['~/.local/bin/claude -p', 'claude'],
      ['"claude" -p', 'claude'], ["FOO='a b' claude", 'claude'], ['FOO="x claude" hermes', 'hermes'], ["FOO='a /bin/claude' hermes", 'hermes'], ['FOO=a\\ claude hermes', 'hermes'],
      ['"/Applications/My Apps/claude" -p', 'claude'],
      // Wrappers are named as themselves, which have no sign-in.
      ['env X=1 claude -p', 'env'], ['npx -y some-acp', 'npx'],
    ] as const) expect([command, soleProgram(command)]).toEqual([command, program]);
    for (const command of [
      'claude -p | hermes', 'claude; hermes', 'claude && hermes', 'claude & hermes', 'claude\nhermes', 'claude $(hermes)', 'claude `hermes`', 'claude <(hermes)', 'KEY="$(hermes)" claude',
      '$DIR/claude -p', '"$DIR/claude" -p', '${DIR}/claude', '"${DIR:-/x}"/claude', '$AGENT', '*/claude', '~other/claude', './claude', 'bin/claude', '../claude',
      'PATH=/other claude', 'PATH="$PATH:/other" claude', 'exec claude', '(claude)', '{ claude', '>out claude', 'FOO="open claude', "FOO=$'a\\' claude", '', 'FOO=1',
    ]) expect([command, soleProgram(command)]).toEqual([command, null]);
  });
});

test('each program really starts with only its own sign-in and every API key, however Kansei starts it', async () => {
  const work = mkdtempSync(join(tmpdir(), 'kansei-env-'));
  try {
    const [bin, dump, cwd] = ['bin', 'dump', 'cwd'].map((name) => join(work, name)) as [string, string, string];
    for (const folder of [bin, dump, cwd]) mkdirSync(folder);
    const programs = [...Object.keys(RUNTIMES).filter((name) => name !== 'hermes-acp'), 'mystery', 'script', 'piped'];
    for (const name of programs) {
      writeFileSync(join(bin, name), `#!/bin/sh\nenv > "$FAKE_DUMP/.${name}.$$"\nmv "$FAKE_DUMP/.${name}.$$" "$FAKE_DUMP/${name}.$$"\nexit 1\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'agent-env.ts')], {
      env: { ...SOURCE, PATH: `${bin}:/usr/bin:/bin`, HOME: work, TMPDIR: work, FAKE_DUMP: dump, FAKE_CWD: cwd }, stdout: 'pipe', stderr: 'pipe',
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect([code, stderr]).toEqual([0, '']);
    const starts = (name: string) => readdirSync(dump).filter((file) => file.startsWith(`${name}.`)).map((file) =>
      Object.fromEntries(readFileSync(join(dump, file), 'utf8').split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])));
    for (const name of programs) {
      const found = starts(name);
      // A turn, the check and the version, and for some a usage reading.
      expect(found.length).toBeGreaterThanOrEqual(name === 'script' || name === 'piped' ? 1 : 3);
      const own = [...(RUNTIMES[name] ?? [])].sort();
      for (const env of found) {
        const got = signInsIn(env);
        expect(env).toMatchObject(FOR_ALL);
        // Claude Code's usage reading leaves its token out, as it must use its own sign-in (usage.ts).
        if (name === 'claude' && !got.includes('CLAUDE_CODE_OAUTH_TOKEN')) expect(got).toEqual(own.filter((key) => key !== 'CLAUDE_CODE_OAUTH_TOKEN'));
        else expect([name, got]).toEqual([name, own]);
        expect(env.LANG).toBe(NEEDED.LANG!);
        expect(env.HTTPS_PROXY).toBe(NEEDED.HTTPS_PROXY!);
      }
      if (name === 'claude') expect(found.filter((env) => env.CLAUDE_CODE_OAUTH_TOKEN).length).toBeGreaterThanOrEqual(3);
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 60_000);

test('Hermes, Goose and OpenCode connect and answer their first prompt with the key from Kansei’s environment; so does README’s key file', async () => {
  const work = mkdtempSync(join(tmpdir(), 'kansei-keys-'));
  try {
    const bin = join(work, 'bin');
    const file = join(work, 'my secrets', 'MY_API_KEY');
    for (const folder of [bin, join(work, 'my secrets')]) mkdirSync(folder);
    writeFileSync(file, 'key-from-file');
    // Each starts without its key but cannot answer, like the real ones. All say whether they see Claude's sign-in.
    const needs: Record<string, string> = { hermes: 'OPENROUTER_API_KEY', goose: 'OPENAI_API_KEY', opencode: 'ANTHROPIC_API_KEY', 'my-agent': 'MY_API_KEY', keyless: 'NOBODY_SET_THIS_KEY' };
    for (const [name, key] of Object.entries(needs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\nFAKE_ACP_KEY=${key} FAKE_ACP_SEES='CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_TOKEN' exec '${process.execPath}' '${join(import.meta.dir, 'fixtures', 'fake-acp.ts')}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const commands = { hermes: 'hermes acp', goose: 'goose acp', opencode: 'opencode acp', 'my-agent': `MY_API_KEY="$(cat '${file}')" my-agent acp`, keyless: 'keyless acp' };
    const keys = { OPENROUTER_API_KEY: 'key-or', OPENAI_API_KEY: 'key-oa', ANTHROPIC_API_KEY: 'sk-ant-api03-mine' };
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'agent-keys.ts'), JSON.stringify(commands)], {
      env: { ...NEEDED, ...keys, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-mine', ANTHROPIC_TOKEN: 'sk-ant-oat01-mine', PATH: `${bin}:/usr/bin:/bin`, HOME: work, TMPDIR: work }, stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([code, stderr]).toEqual([0, '']);
    const connected = { ok: true, detail: 'Connected to fake-acp 1.0.' };
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toEqual({
      hermes: { check: connected, status: 'done', text: 'OPENROUTER_API_KEY=key-or sees=' },
      goose: { check: connected, status: 'done', text: 'OPENAI_API_KEY=key-oa sees=' },
      opencode: { check: connected, status: 'done', text: 'ANTHROPIC_API_KEY=sk-ant-api03-mine sees=' },
      'my-agent': { check: connected, status: 'done', text: 'MY_API_KEY=key-from-file sees=' },
      // The fakes really do fail without their key.
      keyless: { check: connected, status: 'error', text: expect.stringContaining('NOBODY_SET_THIS_KEY is not set') },
    });
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 60_000);
