import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { parseCommand } from '../src/server/command-line.ts';
import { programHarness } from '../src/server/core.ts';
import { checkAgent } from '../src/server/models.ts';
import { usageRuntimeOf } from '../src/server/usage.ts';

const program = (command: string) => parseCommand(command).program;

test('the program is the first word after any NAME=value, read as the shell reads it', () => {
  for (const [command, expected] of [
    ['hermes acp', 'hermes'], ['  hermes', 'hermes'], ['A=1 B=2 hermes -p x', 'hermes'], ['A= hermes', 'hermes'], ['A+=x hermes', 'hermes'],
    // README's key file, and other values with spaces in them.
    ['MY_API_KEY="$(cat ~/.kansei/app/secrets/MY_API_KEY)" my-agent acp', 'my-agent'],
    ['MY_API_KEY=$(cat ~/.kansei/app/secrets/MY_API_KEY) my-agent acp', 'my-agent'],
    ['MY_API_KEY="$(cat "/a b/c")" my-agent', 'my-agent'], ["K=\"$(cat '/a )b/c')\" my-agent", 'my-agent'], ['K="$(echo $(cat a b))" my-agent', 'my-agent'],
    ['K=`cat a b` my-agent', 'my-agent'], ['K="`cat a b`" my-agent', 'my-agent'], ['K="${A:-x y}" my-agent', 'my-agent'], ['K="$A b" my-agent', 'my-agent'], ['K="a $\'b\' c" my-agent', 'my-agent'],
    ["K='a b' my-agent", 'my-agent'], ['K=a\\ b my-agent', 'my-agent'], ['K="a\\" b" my-agent', 'my-agent'], ['K="a"\'b c\'d my-agent', 'my-agent'],
    ['A=1 \\\n  hermes acp', 'hermes'],
    ['"/Applications/My App/agent" acp', '/Applications/My App/agent'], ['/Applications/My\\ App/agent acp', '/Applications/My App/agent'], ["her'mes' acp", 'hermes'],
    ['~/bin/agent acp', join(process.env.HOME ?? homedir(), 'bin/agent')], ['agent|tee x', 'agent'], ['agent>out', 'agent'], ['./agent', './agent'],
    // A NAME=value after the program is its argument.
    ['env A=1 claude', 'env'], ['claude A=1', 'claude'],
  ] as const) expect([command, program(command)]).toEqual([command, expected]);
});

test('a program only the shell can tell is not guessed at', () => {
  for (const command of [
    '', '   ', 'A=1', '$AGENT acp', '"$AGENT" acp', '$DIR/claude', '"$DIR/claude"', '${DIR}/claude', '$(which claude)', '`which claude`', '/opt/*/claude', 'clau?e', 'cl[a]ude', '{claude,x}', '~bob/claude',
    '(claude)', '{ claude; }', '>out claude', '| claude', '# claude', '""', 'if true; then claude; fi', 'exec claude', '"claude', "'claude", 'A="$(cat x" claude', "A=$'x\\' y' claude",
  ]) expect([command, program(command)]).toEqual([command, null]);
});

test('its words stop where only the shell can tell, or the command ends', () => {
  expect(parseCommand('npx -y "@x/y z" --a $B c').words).toEqual(['npx', '-y', '@x/y z', '--a']);
  expect(parseCommand('a b; c d').words).toEqual(['a', 'b']);
  expect(parseCommand('PATH=/x a').setsPath).toBe(true);
  expect(parseCommand('MY_PATH=/x a').setsPath).toBe(false);
  expect(parseCommand('a PATH=/x').setsPath).toBe(false);
});

test('names and usage come from the program, never from a key’s value', () => {
  const command = 'KEY="$(cat /x/cursor-agent agy)" hermes acp';
  expect(programHarness(command, 'ACP')).toBe('Hermes');
  expect(usageRuntimeOf({ kind: 'acp', config: { command } })).toBeNull();
  expect(usageRuntimeOf({ kind: 'acp', config: { command: 'KEY="a b" cursor-agent acp' } })).toBe('cursor');
  expect(programHarness('"$DIR/claude" acp', 'ACP')).toBe('ACP');
});

test('the connection check looks for the program, not for a word of a key’s value', async () => {
  const work = mkdtempSync(join(tmpdir(), 'kansei-command-'));
  try {
    const fake = join(import.meta.dir, 'fixtures', 'fake-acp.ts');
    writeFileSync(join(work, 'MY_API_KEY'), 'k');
    const acp = (command: string) => checkAgent('acp', { command }, work);
    for (const command of [
      `MY_API_KEY="$(cat ${work}/MY_API_KEY)" '${process.execPath}' '${fake}'`, `MY_API_KEY=$(cat ${work}/MY_API_KEY) '${process.execPath}' '${fake}'`,
      `B='${process.execPath}'; "$B" '${fake}'`, `exec '${process.execPath}' '${fake}'`, `PATH='${join(process.execPath, '..')}' bun '${fake}'`,
    ]) expect([command, await acp(command)]).toMatchObject([command, { ok: true, detail: 'Connected to fake-acp 1.0.' }]);
    expect(await acp(`MY_API_KEY="$(cat ${work}/MY_API_KEY)" no-such-agent acp`)).toEqual({ ok: false, detail: '"no-such-agent" is not installed or not on your PATH.', models: [] });
    // Left to the shell, which does not find it either.
    expect((await acp('"$NO_SUCH_FOLDER/no-such-agent" acp')).ok).toBe(false);
    const run = (command: string) => checkAgent('command', { command }, work);
    expect(await run(`KEY="$(cat ${work}/MY_API_KEY)" cat`)).toMatchObject({ ok: true, detail: 'Found cat.' });
    expect(await run('KEY="a b" no-such-agent')).toMatchObject({ ok: false, detail: '"no-such-agent" is not installed or not on your PATH.' });
    expect(await run('$AGENT -p')).toMatchObject({ ok: true, detail: 'Saved. The command is checked when it first runs.' });
    expect(await run(' ')).toMatchObject({ ok: false });
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 30_000);
