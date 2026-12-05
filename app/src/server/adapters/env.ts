import { basename } from 'node:path';
import { parseCommand } from '../command-line.ts';

/**
 * The environment an agent's program runs in: Kansei's own, without the sign-in of another vendor's subscription.
 * A subscription's token only goes to that vendor's own program (CLAUDE_CODE_OAUTH_TOKEN to `claude`), as the vendors'
 * terms ask. Plain API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY…) are the owner's to use anywhere,
 * and Hermes, Goose and OpenCode get them from here, so they go to every agent.
 */

/** Set when Kansei itself was started from inside an agent session. A child CLI must not inherit them. */
const NESTED_MARKERS = new Set([
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID', 'CLAUDE_EFFORT',
]);

/** Where each subscription's sign-in can be in the environment, by the one program it is for. API keys are not here. */
const SIGN_INS: Record<string, string[]> = {
  claude: [
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
    'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_HFI_BEARER_TOKEN', 'CLAUDE_BRIDGE_OAUTH_TOKEN', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
    'CLAUDE_TRUSTED_DEVICE_TOKEN', 'CLAUDE_BG_SESSION_CREDENTIAL',
  ],
  codex: ['CODEX_ACCESS_TOKEN', 'CODEX_AUTH_JSON'],
  'cursor-agent': ['CURSOR_AUTH_TOKEN', 'CURSOR_AUTH_TOKEN_FILE', 'CURSOR_IDENTITY_TOKEN'],
  agy: ['ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_SIDECAR_UI_TOKEN'],
  gemini: ['GOOGLE_CLOUD_ACCESS_TOKEN'],
};
const OWNER = new Map(Object.entries(SIGN_INS).flatMap(([program, names]) => names.map((name) => [name, program] as const)));

/**
 * Some sign-ins say whose they are, so they are known under any name: some programs take a Claude subscription's token as
 * ANTHROPIC_TOKEN, ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY. The Console's API keys (sk-ant-api…) are not these.
 */
const CLAUDE_SIGN_IN = /sk-ant-(?:oat|ort|sid|si-|ccsr)/;
/** ChatGPT's and Cursor's are JSON Web Tokens, which name the sign-in service that issued them. */
const JWT = /eyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]*/g;
const ISSUERS: Record<string, string> = { 'auth.openai.com': 'codex', 'auth0.openai.com': 'codex', 'authentication.cursor.sh': 'cursor-agent' };

function issuerOwner(payload: string): string | undefined {
  try {
    const { iss } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss?: unknown };
    return ISSUERS[String(iss).replace(/^https?:\/\//, '').split('/')[0]!];
  } catch { return undefined; }
}

/** The programs a variable is the sign-in of, by its name and by its value. Empty for what may go to any program. */
function signInOwners(name: string, value: string): Set<string> {
  const owners = new Set<string>();
  const named = OWNER.get(name);
  if (named) owners.add(named);
  if (CLAUDE_SIGN_IN.test(value)) owners.add('claude');
  for (const [, payload] of value.matchAll(JWT)) {
    const issued = issuerOwner(payload!);
    if (issued) owners.add(issued);
  }
  return owners;
}

/**
 * The one program a command starts, or null when that is not certain: a pipe, a list of commands or a substitution could
 * hand the environment to another program, and a program only the shell can find (`$DIR/claude`) could be any. Such a
 * command gets no subscription's sign-in; API keys it still gets.
 */
export function soleProgram(command: string): string | null {
  const line = command.trim();
  if (/[;|&`\n\r]|[$<>]\(/.test(line)) return null;
  const { program, setsPath } = parseCommand(line);
  // A relative path is looked for in whatever folder the agent works in.
  if (!program || setsPath || (program.includes('/') && !program.startsWith('/'))) return null;
  return basename(program);
}

/**
 * The environment for `program`: a name such as "claude", or what `soleProgram` makes of an agent's command. Null is a
 * program Kansei cannot name, which gets no subscription's sign-in.
 */
export function agentEnv(program: string | null, extra: Record<string, string> = {}, source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (NESTED_MARKERS.has(key) || key.startsWith('KANSEI_')) continue;
    // All that claim it must be this program: a Claude token in Codex's variable goes to neither.
    const owners = signInOwners(key, value);
    if (owners.size && (owners.size > 1 || !program || !owners.has(program))) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}
