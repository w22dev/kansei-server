import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemPrompt } from '../src/server/context.ts';
import { imageFileType, localFileTarget, looksLikeFilePath } from '../src/file-links.ts';
import { MAX_ATTACHMENT_BYTES } from '../src/server/types.ts';
import { md } from '../src/web/markdown-render.ts';
import { canonicalPath, commandFor, extValue, linkedImage, previewableImage, resolveLocalPath, sniffImage, type FileAction, type FileActionError, type ResolvedFile } from '../src/server/files.ts';
import { createTestApp, type TestApp } from './helpers.ts';

let app: TestApp | null = null;
/** The first bytes of a PNG, enough for the preview to know it is one. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
/** Another PNG, standing for a file no message names. */
const SECRET_PNG = Buffer.from('89504e470d0a1a0a0000000d4948445253454352', 'hex');
const tempDirs: string[] = [];

function makeTempDir(prefix = 'kansei-files-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  app?.close();
  app = null;
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('file-link helpers', () => {
  test('localFileTarget accepts local paths and rejects web links and unsafe schemes', () => {
    expect(localFileTarget('/Users/me/demo.mp4')).toBe('/Users/me/demo.mp4');
    expect(localFileTarget('~/Projects/kansei/README.md')).toBe('~/Projects/kansei/README.md');
    expect(localFileTarget('file:///tmp/my%20video.mp4')).toBe('/tmp/my video.mp4');
    expect(localFileTarget('file://localhost/tmp/shot.png')).toBe('/tmp/shot.png');
    expect(localFileTarget('/tmp/my%20folder/file.ts:42')).toBe('/tmp/my folder/file.ts:42');
    expect(localFileTarget('/tmp/file.ts:42:10')).toBe('/tmp/file.ts:42:10');
    expect(localFileTarget('src/server/api.ts#L12-L20')).toBe('src/server/api.ts#L12-L20');
    expect(localFileTarget('index.html')).toBe('index.html');
    expect(localFileTarget('server.ts:42')).toBe('server.ts:42');
    expect(localFileTarget('README.md#install')).toBe('README.md');

    expect(localFileTarget('https://usekansei.com')).toBeNull();
    expect(localFileTarget('http://127.0.0.1:8800')).toBeNull();
    expect(localFileTarget('mailto:hi@example.com')).toBeNull();
    expect(localFileTarget('tel:12345')).toBeNull();
    expect(localFileTarget('javascript:alert(1)')).toBeNull();
    expect(localFileTarget('#section')).toBeNull();
    expect(localFileTarget('//cdn.example.com/a.js')).toBeNull();
    expect(localFileTarget('file://other-host/tmp/a.txt')).toBeNull();
    expect(localFileTarget('www.example.com')).toBeNull();
    expect(localFileTarget('obsidian:open')).toBeNull();
    expect(localFileTarget('')).toBeNull();
    expect(localFileTarget('/tmp/bad\npath')).toBeNull();
  });

  test('looksLikeFilePath keeps plausible file paths and filters out noise', () => {
    expect(looksLikeFilePath('~/Projects/kansei-website-redesign/claude/public/media/demo-build.mp4')).toBe(true);
    expect(looksLikeFilePath('/Users/me/My Folder/clip.mp4')).toBe(true);
    expect(looksLikeFilePath('./server.ts')).toBe(true);
    expect(looksLikeFilePath('widgets/clock/index.js')).toBe(true);
    expect(looksLikeFilePath('index.html')).toBe(true);
    expect(looksLikeFilePath('server.ts:42')).toBe(true);
    expect(looksLikeFilePath('folder/file (1).png')).toBe(true);

    expect(looksLikeFilePath('--flag')).toBe(false);
    expect(looksLikeFilePath('https://example.com/a.png')).toBe(false);
    expect(looksLikeFilePath('a | b')).toBe(false);
    expect(looksLikeFilePath('yes / no')).toBe(false);
    expect(looksLikeFilePath('hello')).toBe(false);
    expect(looksLikeFilePath('x')).toBe(false);
    expect(looksLikeFilePath('@user')).toBe(false);
    expect(looksLikeFilePath('#channel')).toBe(false);
  });
});

describe('server file resolution and commands', () => {
  test('resolves files, directories, ~, workspace-relative paths, and line suffixes while blocking traversal', () => {
    const root = makeTempDir('kansei-ws-');
    const home = makeTempDir('kansei-home-');
    const outside = makeTempDir('kansei-out-');

    mkdirSync(join(root, 'widgets', 'clock'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<h1>Hi</h1>');
    writeFileSync(join(root, 'widgets', 'clock', 'app.ts'), 'export const x = 1;');
    mkdirSync(join(home, 'Movies'), { recursive: true });
    writeFileSync(join(home, 'Movies', 'demo build.mp4'), 'video');
    writeFileSync(join(outside, 'secret.txt'), 'secret');

    expect(resolveLocalPath('index.html', root, home)).toEqual({ path: join(root, 'index.html'), kind: 'file' });
    expect(resolveLocalPath('widgets/clock', root, home)).toEqual({ path: join(root, 'widgets', 'clock'), kind: 'directory' });
    expect(resolveLocalPath('widgets/clock/app.ts:42:5', root, home)).toEqual({ path: join(root, 'widgets', 'clock', 'app.ts'), kind: 'file' });
    expect(resolveLocalPath('widgets/clock/app.ts#L10-L20', root, home)).toEqual({ path: join(root, 'widgets', 'clock', 'app.ts'), kind: 'file' });
    expect(resolveLocalPath('widgets/clock:10', root, home)).toBeNull();
    expect(resolveLocalPath('~/Movies/demo build.mp4', root, home)).toEqual({ path: join(home, 'Movies', 'demo build.mp4'), kind: 'file' });
    expect(resolveLocalPath(`file://${encodeURI(join(outside, 'secret.txt'))}`, root, home)).toEqual({ path: join(outside, 'secret.txt'), kind: 'file' });
    expect(resolveLocalPath('file://other-host/tmp/a.txt', root, home)).toBeNull();
    expect(resolveLocalPath('../kansei-out/secret.txt', root, home)).toBeNull();
    expect(resolveLocalPath('../../etc/passwd', root, home)).toBeNull();
    expect(resolveLocalPath('/nonexistent/path/to/file.txt', root, home)).toBeNull();
  });

  test('builds OS-specific open and reveal commands', () => {
    const file: ResolvedFile = { path: '/tmp/my dir/demo.mp4', kind: 'file' };
    const dir: ResolvedFile = { path: '/tmp/my dir', kind: 'directory' };

    expect(commandFor(file, 'open', 'darwin')).toEqual(['open', '/tmp/my dir/demo.mp4']);
    expect(commandFor(file, 'reveal', 'darwin')).toEqual(['open', '-R', '/tmp/my dir/demo.mp4']);
    expect(commandFor(dir, 'reveal', 'darwin')).toEqual(['open', '-R', '/tmp/my dir']);
    expect(commandFor(file, 'open', 'linux')).toEqual(['xdg-open', '/tmp/my dir/demo.mp4']);
    expect(commandFor(file, 'reveal', 'linux')).toEqual(['xdg-open', '/tmp/my dir']);
    expect(commandFor(dir, 'reveal', 'linux')).toEqual(['xdg-open', '/tmp/my dir']);
    expect(commandFor(file, 'open', 'win32')).toEqual(['explorer.exe', '/tmp/my dir/demo.mp4']);
    expect(commandFor(file, 'reveal', 'win32')).toEqual(['explorer.exe', '/select,/tmp/my dir/demo.mp4']);
  });
});

describe('file links API and system prompt', () => {
  test('/api/state reports whether the request arrived locally', async () => {
    const pub = 'https://my-mac.example.ts.net:8800';
    app = await createTestApp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });

    const localState = await (await app.api('GET', '/api/state')).json() as { local: boolean; platform: string };
    expect(localState.local).toBe(true);
    expect(localState.platform).toBe(process.platform);

    const remoteState = await (await app.api('GET', '/api/state', undefined, { host: new URL(pub).host, origin: pub })).json() as { local: boolean };
    expect(remoteState.local).toBe(false);
  });

  test('/api/files/check verifies existing paths and omits missing or escaping ones', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'media'), { recursive: true });
    writeFileSync(join(ws, 'media', 'clip.mp4'), 'data');
    const outside = makeTempDir('kansei-abs-');
    writeFileSync(join(outside, 'note.md'), '# Note');

    const response = await app.api('POST', '/api/files/check', {
      paths: [
        'index.html',
        'media',
        'media/clip.mp4:12',
        join(outside, 'note.md'),
        '/api/state',
        '../escape.txt',
        'missing.txt',
      ],
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { files: Record<string, ResolvedFile> };
    expect(body.files).toEqual({
      'index.html': { path: 'index.html', kind: 'file' },
      'media': { path: 'media', kind: 'directory' },
      'media/clip.mp4:12': { path: 'media/clip.mp4', kind: 'file' },
      [join(outside, 'note.md')]: { path: join(outside, 'note.md'), kind: 'file' },
    });
  });

  test('/api/files/open and /api/files/reveal invoke launcher locally and reject remote or missing targets', async () => {
    const pub = 'https://my-mac.example.ts.net:8800';
    app = await createTestApp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    const calls: { resolved: ResolvedFile; action: FileAction }[] = [];
    app.core.fileLauncher = (resolved, action) => { calls.push({ resolved, action }); };

    const openRes = await app.api('POST', '/api/files/open', { path: 'index.html' });
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toEqual({ ok: true, path: 'index.html', kind: 'file' });

    const revealRes = await app.api('POST', '/api/files/reveal', { path: 'index.html:9' });
    expect(revealRes.status).toBe(200);
    expect(calls).toEqual([
      { resolved: { path: join(app.core.workspace.root, 'index.html'), kind: 'file' }, action: 'open' },
      { resolved: { path: join(app.core.workspace.root, 'index.html'), kind: 'file' }, action: 'reveal' },
    ]);

    expect((await app.api('POST', '/api/files/open', { path: 'nope.txt' })).status).toBe(404);
    expect((await app.api('POST', '/api/files/open', { path: '' })).status).toBe(400);

    const remoteHeaders = { host: new URL(pub).host, origin: pub };
    expect((await app.api('POST', '/api/files/check', { paths: ['index.html'] }, remoteHeaders)).status).toBe(403);
    expect((await app.api('POST', '/api/files/open', { path: 'index.html' }, remoteHeaders)).status).toBe(403);
    expect((await app.api('POST', '/api/files/reveal', { path: 'index.html' }, remoteHeaders)).status).toBe(403);
  });

  test('no file answer says where a relative name leads, even when it fails', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    writeFileSync(join(ws, 'a.ts:7'), 'a name that ends like a line');
    writeFileSync(join(ws, 'notes.md'), '# Notes');
    mkdirSync(join(ws, 'closed'));
    writeFileSync(join(ws, 'closed', 'x.txt'), 'x');
    chmodSync(join(ws, 'closed'), 0o000);
    mkdirSync(join(ws, 'deep'));
    symlinkSync(join(ws, 'notes.md'), join(ws, 'deep', 'link.md'));
    writeFileSync(join(ws, 'shot.png'), PNG);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: '[shot](shot.png) `closed/x.txt`' });
    const calls: ResolvedFile[] = [];
    app.core.fileLauncher = (resolved) => { calls.push(resolved); };
    const answers: string[] = [];
    const ask = async (method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await app!.api(method, path, body, headers);
      const text = await response.text();
      answers.push(`${JSON.stringify([...response.headers])}${text}`);
      return { status: response.status, text };
    };
    try {
      const names = ['notes.md', './notes.md', 'deep/../notes.md', 'notes.md:12', 'notes.md#L3-L9', ' notes.md ', 'a.ts:7', 'deep/link.md', 'deep', 'closed/x.txt', '../x', '', 'nope'];
      const check = JSON.parse((await ask('POST', '/api/files/check', { paths: names })).text);
      expect(check.files).toEqual({
        'notes.md': { path: 'notes.md', kind: 'file' },
        './notes.md': { path: './notes.md', kind: 'file' },
        'deep/../notes.md': { path: 'deep/../notes.md', kind: 'file' },
        'notes.md:12': { path: 'notes.md', kind: 'file' },
        'notes.md#L3-L9': { path: 'notes.md', kind: 'file' },
        ' notes.md ': { path: 'notes.md', kind: 'file' },
        'a.ts:7': { path: 'a.ts:7', kind: 'file' },
        'deep/link.md': { path: 'deep/link.md', kind: 'file' },
        'deep': { path: 'deep', kind: 'directory' },
      });
      // What an answer names, the same routes understand.
      for (const { path } of Object.values(check.files as Record<string, { path: string }>)) {
        expect((await ask('POST', '/api/files/open', { path })).status).toBe(200);
        expect((await ask('POST', '/api/files/reveal', { path })).status).toBe(200);
      }
      expect(calls.length).toBe(18);
      for (const path of ['closed/x.txt', '../x', 'nope', '']) expect((await ask('POST', '/api/files/open', { path })).status).toBeGreaterThanOrEqual(400);
      // A launcher that fails with the whole path in its words, as macOS's `open` does.
      for (const error of [(path: string) => new Error(`The file ${path} does not exist.`)]) {
        app.core.fileLauncher = (resolved) => { throw error(resolved.path); };
        const failed = await ask('POST', '/api/files/open', { path: 'notes.md' });
        expect(failed).toEqual({ status: 500, text: JSON.stringify({ error: 'Could not open that file.' }) });
      }
      expect((await ask('POST', '/api/files/previewable', { message: message.id, paths: ['shot.png', 'closed/x.png'] })).status).toBe(200);
      expect((await ask('GET', `/api/files/image?message=${message.id}&path=shot.png`)).status).toBe(200);
      expect((await ask('GET', `/api/files/image?message=${message.id}&path=nope.png`)).status).toBe(404);
      // Nobody else is answered at all.
      const pub = { host: 'kansei.example.test' };
      for (const path of ['/api/files/check', '/api/files/open', '/api/files/reveal', '/api/files/previewable']) {
        expect((await ask('POST', path, { path: 'notes.md', paths: ['notes.md'], message: message.id }, pub)).status).toBeGreaterThanOrEqual(400);
      }
      // A proxy on this Mac: pictures are not served through it.
      const forwarded = { 'x-forwarded-for': '100.64.0.9' };
      expect((await ask('GET', `/api/files/image?message=${message.id}&path=shot.png`, undefined, forwarded)).status).toBe(403);
      expect((await ask('POST', '/api/files/previewable', { message: message.id, paths: ['shot.png'] }, forwarded)).status).toBe(403);
      const state = JSON.parse((await ask('GET', '/api/state', undefined, forwarded)).text);
      expect([state.filePreviews, state.workspace.folder]).toEqual([false, '']);
      for (const answer of answers) for (const place of [ws, realpathSync(ws), app.core.config.home]) expect(answer).not.toContain(place);
    } finally {
      chmodSync(join(ws, 'closed'), 0o700);
    }
  });

  test('a picture is called what it was asked for, and no answer about one names the file a symlink leads to', async () => {
    const pub = 'https://my-mac.example.ts.net:8800';
    app = await createTestApp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    const ws = app.core.workspace.root;
    const outside = makeTempDir('kansei-outside-');
    mkdirSync(join(ws, 'target-folder'));
    writeFileSync(join(ws, 'target.png'), PNG);
    writeFileSync(join(ws, 'target-folder', 'target-inner.png'), PNG);
    writeFileSync(join(ws, 'target-text.png'), 'not a picture');
    writeFileSync(join(ws, 'target-unlinked.png'), PNG);
    writeFileSync(join(outside, 'target-outside.png'), PNG);
    symlinkSync('target.png', join(ws, 'alias.png'));
    symlinkSync('target.png', join(ws, 'alias two é.png'));
    symlinkSync('alias.png', join(ws, 'alias-chain.png'));
    symlinkSync('target-folder', join(ws, 'alias-folder'));
    symlinkSync('target-inner.png', join(ws, 'target-folder', 'alias-inner.png'));
    symlinkSync('target-text.png', join(ws, 'alias-text.png'));
    symlinkSync('target-unlinked.png', join(ws, 'alias-unlinked.png'));
    symlinkSync('target-missing.png', join(ws, 'alias-missing.png'));
    symlinkSync(join(outside, 'target-outside.png'), join(ws, 'alias-outside.png'));
    symlinkSync(join(outside, 'target-outside.png'), join(outside, 'alias-absolute.png'));
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const links = ['target.png', 'target-folder/target-inner.png', 'target-text.png', 'alias-outside.png'];
    const message = app.core.store.addMessage({
      agentId: agent.id, role: 'agent', text: `${links.map((path) => `[a](${path})`).join(' ')} [b](${join(outside, 'alias-absolute.png')})`,
    });
    const home = app.core.config.home;
    // Everything an answer says: its status text, every header, its body.
    const ask = async (path: string, headers: Record<string, string> = {}, id = message.id) => {
      const response = await app!.api('GET', `/api/files/image?message=${id}&path=${encodeURIComponent(path)}`, undefined, headers);
      const bytes = Buffer.from(await response.arrayBuffer());
      const said = `${response.statusText} ${JSON.stringify([...response.headers])} ${bytes.toString('utf8')}`;
      for (const hidden of ['target', ws, realpathSync(ws), outside, realpathSync(outside), home, realpathSync(home)]) {
        for (const form of [hidden, encodeURIComponent(hidden)]) expect(said).not.toContain(form);
      }
      return { status: response.status, type: response.headers.get('content-type'), disposition: response.headers.get('content-disposition'), bytes };
    };

    const named: [string, string][] = [
      ['alias.png', 'alias.png'],
      ['./alias.png', 'alias.png'],
      ['alias.png:12', 'alias.png'],
      ['alias.png#L3-L9', 'alias.png'],
      ['alias two é.png', 'alias%20two%20%C3%A9.png'],
      ['alias-chain.png', 'alias-chain.png'],
      ['alias-folder/alias-inner.png', 'alias-inner.png'],
      [join(ws, 'alias.png'), 'alias.png'],
      [`file://${join(ws, 'alias.png')}`, 'alias.png'],
      [`file://${encodeURI(join(ws, 'alias two é.png'))}`, 'alias%20two%20%C3%A9.png'],
      [join(outside, 'alias-absolute.png'), 'alias-absolute.png'],
    ];
    for (const [path, name] of named) {
      expect([path, await ask(path)]).toEqual([path, { status: 200, type: 'image/png', disposition: `inline; filename*=UTF-8''${name}`, bytes: PNG }]);
    }

    // Refusals name nothing: not a picture, not linked, missing, out of the Workspace, no such message, not this Mac.
    const refused: [number, string, Record<string, string>?, string?][] = [
      [415, 'alias-text.png'],
      [415, 'alias-folder'],
      [415, ' alias.png '],
      [403, 'alias-unlinked.png'],
      [404, 'alias-missing.png'],
      [404, 'alias-outside.png'],
      [404, 'alias.png', {}, 'no-such-message'],
      [403, 'alias.png', { host: new URL(pub).host }],
      [403, 'alias.png', { 'x-forwarded-for': '100.64.0.9' }],
      [403, 'alias.png', { 'sec-fetch-site': 'cross-site' }],
    ];
    for (const [status, path, headers, id] of refused) {
      const answer = await ask(path, headers, id);
      expect([path, answer.status, answer.disposition]).toEqual([path, status, null]);
    }
  });

  /** Reads a `filename*` as RFC 8187 has it, sharing nothing with what writes it. Null for anything it does not allow. */
  const fileName = (header: string | null): string | null => {
    const value = /^inline; filename\*=UTF-8''((?:[A-Za-z0-9!#$&+.^_`|~-]|%[0-9A-Fa-f]{2})+)$/.exec(header ?? '')?.[1];
    if (!value) return null;
    const bytes: number[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === '%') bytes.push(parseInt(value.slice(i + 1, (i += 2) + 1), 16));
      else bytes.push(value.charCodeAt(i));
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
  };
  /** Names with everything a file name may have that a header, a URL or a path could trip over, but a backslash: Bun's realpath finds no such file. */
  const NAMES = [
    'plain.png', 'UP.PNG', "文's (1)*.png", "it's.png", '(a).png', '*.png', '100%.png', '100%25.png', 'a%20b.png', 'a%27b.png', 'a%2Fb.png', 'a%zz.png',
    'my shot.png', '\u00e9.png', 'e\u0301.png', '👩‍🚀.png', '日本語 図.png', "!#$&+-.^_`|~'()*%,;=@[]{}.png", 'a;b="c".png', 'tab\there.png', 'x#y.png',
    'x?y=z&w.png', 'a:b.png', '-rf.png', '.hidden.png', 'two.png.png',
  ];
  const SUFFIXES = [':12', ':12:3', '#L3', '#L3-L9'];

  test('a header name is RFC 8187, for every character', () => {
    const every = Array.from({ length: 0x250 }, (_, code) => String.fromCodePoint(code));
    for (const name of [...NAMES, 'back\\slash.png', ...every, every.join(''), '\ufeffa', '\u202egnp.a', '\u{10ffff}']) {
      expect([name, fileName(`inline; filename*=${extValue(name)}`)]).toEqual([name, name]);
    }
    expect(fileName(`inline; filename*=${extValue('a\ud800b')}`)).toBe('a\ufffdb');
  });

  // The rule: an answer's name is the last step of the one spelling that resolved. Generated: each name, with and without
  // what looks like a line suffix; only the exact file there, only the one without the suffix, or both, differing; plain, a
  // symlink, or inside a symlinked folder; spelled in each way a caller can.
  test('a picture’s name is that of the spelling that resolved, whatever the name, suffix, symlinks or spelling', async () => {
    const pub = 'https://my-mac.example.ts.net:8800';
    app = await createTestApp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    const ws = app.core.workspace.root;
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const unlinked = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: 'Nothing linked here.' });
    const hidden = ['hidden-', ws, realpathSync(ws), app.core.config.home, realpathSync(app.core.config.home)];
    const ask = async (path: string, message: string, headers: Record<string, string> = {}) => {
      const response = await app!.api('GET', `/api/files/image?message=${message}&path=${encodeURIComponent(path)}`, undefined, headers);
      const body = Buffer.from(await response.arrayBuffer());
      const disposition = response.headers.get('content-disposition');
      const said = `${JSON.stringify([...response.headers])}${fileName(disposition) ?? ''}${body.toString('utf8')}`;
      for (const secret of hidden) for (const form of [secret, encodeURIComponent(secret)]) if (said.includes(form)) throw new Error(`${path} told ${secret}`);
      return {
        status: response.status, type: response.headers.get('content-type'), body: response.status === 200 ? body.toString('hex') : '',
        name: response.status === 200 ? fileName(disposition) : disposition,
      };
    };
    const refusal = (status: number) => ({ status, type: 'application/json;charset=utf-8', body: '', name: null });
    /** A picture unlike every other, of 28 bytes. */
    let pictures = 0;
    const picture = () => Buffer.concat([PNG, Buffer.from(String(pictures += 1).padStart(12, '0'))]);
    const encode = (text: string) => encodeURIComponent(text).replace(/[()]/g, (char) => (char === '(' ? '%28' : '%29'));
    const fileUrl = (path: string) => path.split('/').map((step) => encodeURIComponent(step).replaceAll('%3A', ':')).join('/');
    let folders = 0;
    let asked = 0;
    for (const name of NAMES) for (const suffix of ['', ...SUFFIXES]) for (const there of suffix ? ['exact', 'fallback', 'both'] : ['exact']) {
      for (const kind of ['plain', 'symlink', 'folder']) {
        const folder = `c${(folders += 1)}`;
        const real = kind === 'folder' ? `hidden-${folder}` : folder;
        mkdirSync(join(ws, real));
        if (kind === 'folder') symlinkSync(real, join(ws, folder));
        const put = (as: string) => {
          const bytes = picture();
          const at = kind === 'symlink' ? `hidden-${pictures}.png` : as;
          writeFileSync(join(ws, real, at), bytes);
          if (kind === 'symlink') symlinkSync(at, join(ws, real, as));
          return bytes;
        };
        const exact = there === 'fallback' ? null : put(name + suffix);
        const without = there === 'exact' ? null : put(name);
        const spelled = `${folder}/${name}${suffix}`;
        const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: `[a](${encode(spelled)})` });
        const answer = { status: 200, type: 'image/png', body: (exact ?? without)!.toString('hex'), name: exact ? name + suffix : name };
        // A file URL's "#" has to be written %23, and a name that then ends in no picture's type is not asked after.
        const inUrl = suffix.startsWith('#') ? refusal(415) : answer;
        for (const [path, expected] of [
          [spelled, answer],
          [`./${spelled}`, answer],
          [`${folder}/../${spelled}`, answer],
          [join(ws, spelled), answer],
          [`file://${fileUrl(join(ws, spelled))}`, inUrl],
          [`FILE://localhost${fileUrl(join(ws, spelled))}`, inUrl],
        ] as const) {
          const found = await ask(path, message.id);
          if (JSON.stringify(found) !== JSON.stringify(expected)) expect([there, kind, path, found]).toEqual([there, kind, path, expected]);
          asked += 1;
        }
        // Who may ask, and for what, is as it was.
        const others = [
          await ask(spelled, unlinked.id), await ask(spelled, 'no-such-message'), await ask(spelled, message.id, { host: new URL(pub).host }),
          await ask(spelled, message.id, { 'x-forwarded-for': '100.64.0.9' }), await ask(spelled, message.id, { 'sec-fetch-site': 'cross-site' }),
        ];
        expect(others).toEqual([403, 404, 403, 403, 403].map(refusal));
        rmSync(join(ws, folder), { recursive: true });
        rmSync(join(ws, real), { recursive: true, force: true });
      }
    }
    expect(asked).toBe(NAMES.length * (1 + SUFFIXES.length * 3) * 3 * 6);
  }, 120_000);

  test('a picture’s name: the two found names, and where an exact name does not lead to a picture', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    const outside = makeTempDir('kansei-outside-');
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const ask = async (path: string) => {
      const message = app!.core.store.addMessage({ agentId: agent.id, role: 'agent', text: `[a](${encodeURIComponent(path).replace('(', '%28').replace(')', '%29')})` });
      const response = await app!.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent(path)}`);
      const body = await response.text();
      for (const secret of ['hidden', ws, realpathSync(ws), outside]) expect(JSON.stringify([...response.headers]) + body).not.toContain(secret);
      return [response.status, response.headers.get('content-disposition')];
    };
    writeFileSync(join(ws, "文's (1)*.png"), PNG);
    expect(await ask("文's (1)*.png")).toEqual([200, "inline; filename*=UTF-8''%E6%96%87%27s%20%281%29%2A.png"]);
    writeFileSync(join(ws, 'literal.png:12'), PNG);
    expect(await ask('literal.png:12')).toEqual([200, "inline; filename*=UTF-8''literal.png%3A12"]);
    // With no literal.png beside it, another line of it is nothing.
    expect(await ask('literal.png:13')).toEqual([404, null]);
    writeFileSync(join(ws, 'literal.png'), SECRET_PNG);
    expect(await ask('literal.png:13')).toEqual([200, "inline; filename*=UTF-8''literal.png"]);
    expect(await ask('literal.png:12')).toEqual([200, "inline; filename*=UTF-8''literal.png%3A12"]);

    writeFileSync(join(ws, 'hidden.png'), PNG);
    writeFileSync(join(outside, 'hidden.png'), PNG);
    for (const name of ['dangling', 'folder', 'out', 'one']) writeFileSync(join(ws, `${name}.png`), PNG);
    // Nothing is behind an exact name: then the one without the suffix is what resolved.
    symlinkSync('hidden-nothing.png', join(ws, 'dangling.png:12'));
    expect(await ask('dangling.png:12')).toEqual([200, "inline; filename*=UTF-8''dangling.png"]);
    // Something is, but not a picture, or not in the Workspace: the one without the suffix does not stand in for it.
    mkdirSync(join(ws, 'folder.png:12'));
    expect(await ask('folder.png:12')).toEqual([404, null]);
    symlinkSync(join(outside, 'hidden.png'), join(ws, 'out.png:12'));
    expect(await ask('out.png:12')).toEqual([404, null]);
    // The whole suffix goes or none of it.
    rmSync(join(ws, 'one.png'));
    writeFileSync(join(ws, 'one.png:1'), PNG);
    expect(await ask('one.png:1:2')).toEqual([404, null]);
    expect(await ask('one.png:1')).toEqual([200, "inline; filename*=UTF-8''one.png%3A1"]);
  });

  test('a page at localhost is this Mac as at 127.0.0.1, and neither is told the folder', async () => {
    app = await createTestApp();
    app.core.fileLauncher = () => {};
    const port = app.core.config.port;
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      expect(await (await app.api('POST', '/api/files/open', { path: 'index.html' }, { host })).json()).toEqual({ ok: true, path: 'index.html', kind: 'file' });
      const state = await (await app.api('GET', '/api/state', undefined, { host })).json() as { local: boolean; workspace: { folder: string } };
      expect([state.local, state.workspace.folder]).toEqual([true, '']);
    }
  });

  test('/api/files/image serves only pictures a stored message links to', async () => {
    const pub = 'https://my-mac.example.ts.net:8800';
    app = await createTestApp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'shots'), { recursive: true });
    writeFileSync(join(ws, 'shots', 'shot.png'), PNG);
    writeFileSync(join(ws, 'shots', 'other.png'), PNG);
    const outside = makeTempDir('kansei-outside-');
    writeFileSync(join(outside, 'secret.png'), PNG);
    writeFileSync(join(outside, 'shared.png'), PNG);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({
      agentId: agent.id, role: 'agent',
      text: `See [the shot](shots/shot.png), \`shots/other.png\` and [this](${join(outside, 'shared.png')}).`,
    });
    const url = (path: string, id = message.id) => `/api/files/image?message=${id}&path=${encodeURIComponent(path)}`;

    const ok = await app.api('GET', url('shots/shot.png'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''shot.png");
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(PNG);
    // The same file however it is written; inline code counts as a link; an absolute path the message names.
    expect((await app.api('GET', url(join(ws, 'shots', 'shot.png')), undefined, { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    expect((await app.api('GET', url('shots/other.png'))).status).toBe(200);
    expect((await app.api('GET', url(join(outside, 'shared.png')))).status).toBe(200);

    // A file the message does not name is refused, even one beside a file it does.
    expect((await app.api('GET', url(join(outside, 'secret.png')))).status).toBe(403);
    expect((await app.api('GET', url('index.html'))).status).toBe(415);
    const unrelated = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: 'Nothing linked here.' });
    expect((await app.api('GET', url('shots/shot.png', unrelated.id))).status).toBe(403);
    expect((await app.api('GET', url('shots/shot.png', 'no-such-message'))).status).toBe(404);
    expect((await app.api('GET', `/api/files/image?path=${encodeURIComponent('shots/shot.png')}`)).status).toBe(404);
    expect((await app.api('GET', url(''))).status).toBe(400);

    // Only Kansei's own page on this machine.
    expect((await app.api('GET', url('shots/shot.png'), undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await app.api('GET', url('shots/shot.png'), undefined, { host: new URL(pub).host })).status).toBe(403);
  });

  test('/api/files/image answers only this Mac with Kansei on loopback (until pairing, t-uk92vh)', async () => {
    const setUp = async (overrides: Parameters<typeof createTestApp>[0]) => {
      app?.close();
      app = await createTestApp(overrides);
      const ws = app.core.workspace.root;
      mkdirSync(join(ws, 'shots'), { recursive: true });
      writeFileSync(join(ws, 'shots', 'shot.png'), PNG);
      const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
      const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: '[shot](shots/shot.png)' });
      return `/api/files/image?message=${message.id}&path=shots%2Fshot.png`;
    };
    const previews = async (headers: Record<string, string> = {}) =>
      ((await (await app!.api('GET', '/api/state', undefined, headers)).json()) as { filePreviews: boolean }).filePreviews;

    // Loopback bind, a request from this Mac: the linked picture.
    let url = await setUp({});
    expect((await app!.api('GET', url)).status).toBe(200);
    expect((await app!.api('GET', url, undefined, { host: `localhost:${app!.core.config.port}` })).status).toBe(200);
    expect(await previews()).toBe(true);

    // Behind Tailscale Serve: the proxy keeps the public Host, so an iPhone or iPad gets nothing (and is told so).
    const pub = 'https://my-mac.example.ts.net:8800';
    url = await setUp({ publicUrl: pub, workspacePublicUrl: 'https://my-mac.example.ts.net:8801' });
    expect((await app!.api('GET', url, undefined, { host: new URL(pub).host })).status).toBe(403);
    expect(await previews({ host: new URL(pub).host })).toBe(false);
    expect((await app!.api('GET', url)).status).toBe(200);

    // Bound to another interface: nobody can be told apart from this Mac, so even a linked file is refused.
    url = await setUp({ host: '192.0.2.10' });
    const port = app!.core.config.port;
    expect((await app!.api('GET', url, undefined, { host: `192.0.2.10:${port}` })).status).toBe(403);
    expect((await app!.api('GET', url, undefined, { host: `127.0.0.1:${port}` })).status).toBe(403);
    expect(await previews({ host: `192.0.2.10:${port}` })).toBe(false);
    // Opening and revealing files on the Mac are unchanged: still for a page on this machine.
    app!.core.fileLauncher = () => {};
    expect((await app!.api('POST', '/api/files/open', { path: 'shots/shot.png' }, { host: `192.0.2.10:${port}` })).status).toBe(200);
  });

  test('/api/files/previewable names exactly the files /api/files/image serves', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'shots'), { recursive: true });
    writeFileSync(join(ws, 'shots', 'good.png'), PNG);
    writeFileSync(join(ws, 'relative-snapshot.png'), PNG);
    writeFileSync(join(ws, 'shots', 'huge.png'), PNG);
    truncateSync(join(ws, 'shots', 'huge.png'), 27_005_128);
    writeFileSync(join(ws, 'shots', 'pending-export.png'), 'still exporting');
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({
      agentId: agent.id, role: 'agent',
      text: '[good](shots/good.png) [missing](shots/missing.png) [huge](shots/huge.png) [pending](shots/pending-export.png) and `relative-snapshot.png`, ![inline](shots/good.png)',
    });
    const asked = ['shots/good.png', 'shots/missing.png', 'shots/huge.png', 'shots/pending-export.png', 'relative-snapshot.png', 'shots/unlinked.png'];
    const response = await app.api('POST', '/api/files/previewable', { message: message.id, paths: asked });
    expect(response.status).toBe(200);
    const { previewable } = await response.json() as { previewable: string[] };
    expect(previewable).toEqual(['shots/good.png', 'relative-snapshot.png']);
    // The same answer as the preview itself, path by path: one rule, not two that could drift apart.
    for (const path of asked) {
      const served = (await app.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent(path)}`)).status === 200;
      expect([path, served]).toEqual([path, previewable.includes(path)]);
      expect([path, previewableImage(path, message, ws)]).toEqual([path, served]);
    }
    // Another message, or none: nothing.
    const other = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: 'nothing' });
    expect((await (await app.api('POST', '/api/files/previewable', { message: other.id, paths: asked })).json() as { previewable: string[] }).previewable).toEqual([]);
    expect((await (await app.api('POST', '/api/files/previewable', { message: 'nope', paths: asked })).json() as { previewable: string[] }).previewable).toEqual([]);
    expect((await app.api('POST', '/api/files/previewable', { message: message.id })).status).toBe(400);
    // Who may ask is who may preview: not under the public address, not on another interface.
    app.close();
    app = await createTestApp({ host: '192.0.2.10' });
    expect((await app.api('POST', '/api/files/previewable', { message: 'm', paths: [] }, { host: `192.0.2.10:${app.core.config.port}` })).status).toBe(403);
  });

  test('/api/files/previewable answers in batches of 100 and says which it checked', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'catalog'), { recursive: true });
    const paths = Array.from({ length: 150 }, (_, index) => `catalog/${index}.png`);
    for (const path of paths) writeFileSync(join(ws, path), PNG);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: paths.map((path) => `[x](${path})`).join(' ') });
    const ask = async (batch: string[]) =>
      await (await app!.api('POST', '/api/files/previewable', { message: message.id, paths: batch })).json() as { checked: string[]; previewable: string[] };

    // One request with all of them: the first 100 are answered, and the answer says so; the rest are not refused.
    const once = await ask(paths);
    expect(once.checked).toEqual(paths.slice(0, 100));
    expect(once.previewable).toEqual(paths.slice(0, 100));
    // In batches, as the chat asks: every one of the 150, the 101st too.
    const all: string[] = [];
    for (let index = 0; index < paths.length; index += 100) all.push(...(await ask(paths.slice(index, index + 100))).previewable);
    expect(all).toEqual(paths);
    expect(all).toContain('catalog/100.png');
  });

  test('what a click is told follows the file on disk now, not when the chat was drawn', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'shots'), { recursive: true });
    writeFileSync(join(ws, 'shots', 'first.png'), PNG);
    writeFileSync(join(ws, 'shots', 'second.png'), 'still exporting');
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: '[first](shots/first.png) [second](shots/second.png)' });
    const previewable = async () =>
      ((await (await app!.api('POST', '/api/files/previewable', { message: message.id, paths: ['shots/first.png', 'shots/second.png'] })).json()) as { previewable: string[] }).previewable;
    const served = async (path: string) => (await app!.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent(path)}`)).status;

    expect(await previewable()).toEqual(['shots/first.png']);
    // The first is overwritten with an unfinished export; the second finishes as a PNG.
    writeFileSync(join(ws, 'shots', 'first.png'), 'half written');
    writeFileSync(join(ws, 'shots', 'second.png'), PNG);
    expect(await previewable()).toEqual(['shots/second.png']);
    expect(await served('shots/first.png')).toBe(415);
    expect(await served('shots/second.png')).toBe(200);
  });

  test('/api/files/image refuses symlinks out of the Workspace, files that are not the picture they say, and large ones', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    const outside = makeTempDir('kansei-outside-');
    writeFileSync(join(outside, 'secret.png'), PNG);
    mkdirSync(join(ws, 'shots'), { recursive: true });
    symlinkSync(join(outside, 'secret.png'), join(ws, 'shots', 'escape.png'));
    writeFileSync(join(ws, 'shots', 'notes.png'), 'just text, not a picture');
    writeFileSync(join(ws, 'shots', 'photo.png'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]));
    writeFileSync(join(ws, 'shots', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    writeFileSync(join(ws, 'shots', 'big.png'), PNG);
    truncateSync(join(ws, 'shots', 'big.png'), MAX_ATTACHMENT_BYTES + 1);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({
      agentId: agent.id, role: 'agent',
      text: ['shots/escape.png', 'shots/notes.png', 'shots/photo.png', 'shots/logo.svg', 'shots/big.png'].map((path) => `[x](${path})`).join(' '),
    });
    const status = async (path: string) => (await app!.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent(path)}`)).status;

    // A link inside the Workspace that leads out of it is not followed.
    expect(await status('shots/escape.png')).toBe(404);
    // The bytes decide, not the name.
    expect(await status('shots/notes.png')).toBe(415);
    expect(await status('shots/photo.png')).toBe(415);
    expect(await status('shots/logo.svg')).toBe(415);
    expect(await status('shots/big.png')).toBe(413);
  });

  test('a Markdown picture of a file on this machine goes through the preview route, as a file link does', async () => {
    const html = md.parse('Look: ![the shot](shots/shot.png) and ![web](https://example.com/a.png) and ![doc](notes.txt)', { async: false });
    expect(html).toContain('<img data-file-image="shots/shot.png" alt="the shot">');
    expect(html).toContain('src="https://example.com/a.png"');
    expect(html).not.toContain('src="shots/shot.png"');
    expect(html).not.toContain('data-file-image="notes.txt"');

    app = await createTestApp();
    const ws = app.core.workspace.root;
    mkdirSync(join(ws, 'shots'), { recursive: true });
    writeFileSync(join(ws, 'shots', 'shot.png'), PNG);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: 'Look: ![the shot](shots/shot.png)' });
    const response = await app.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent('shots/shot.png')}`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
  });

  test('a file swapped between the check and the read is not served', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    const outside = makeTempDir('kansei-outside-');
    writeFileSync(join(outside, 'secret.png'), SECRET_PNG);
    writeFileSync(join(outside, 'shot.png'), SECRET_PNG);
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: 'See [the shot](shots/shot.png).' });
    const fresh = () => {
      rmSync(join(ws, 'shots'), { recursive: true, force: true });
      mkdirSync(join(ws, 'shots'));
      writeFileSync(join(ws, 'shots', 'shot.png'), PNG);
    };
    const statusOf = (swap: (path: string) => void) => {
      try {
        linkedImage('shots/shot.png', message, ws, undefined, swap);
        return 200;
      } catch (error) {
        return (error as FileActionError).status;
      }
    };

    fresh();
    expect(Buffer.from(linkedImage('shots/shot.png', message, ws, undefined, () => {}).bytes)).toEqual(PNG);
    // The file becomes a symlink to one no message names: not followed.
    fresh();
    expect(statusOf((path) => { rmSync(path); symlinkSync(join(outside, 'secret.png'), path); })).toBe(404);
    // Its folder becomes a symlink out of the Workspace: the open file is not the one checked.
    fresh();
    expect(statusOf(() => { rmSync(join(ws, 'shots'), { recursive: true }); symlinkSync(outside, join(ws, 'shots')); })).toBe(409);
    // It is replaced by a pipe: never waited on, never read.
    fresh();
    expect(statusOf((path) => { rmSync(path); Bun.spawnSync(['mkfifo', path]); })).toBe(404);
    // A new version saved at the linked path before it is opened is what the link names now: served.
    fresh();
    expect(statusOf((path) => { writeFileSync(path, Buffer.concat([PNG, Buffer.alloc(8)])); })).toBe(200);
  });

  test('the preview checks containment, opens and matches links against one canonical path', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    const realWs = realpathSync(ws);
    mkdirSync(join(ws, 'shots'));
    mkdirSync(join(ws, 'elsewhere'));
    writeFileSync(join(ws, 'shots', 'shot.png'), PNG);
    writeFileSync(join(ws, 'elsewhere', 'shot.png'), SECRET_PNG);
    symlinkSync(join(ws, 'shots', 'shot.png'), join(ws, 'alias.png'));
    linkSync(join(ws, 'shots', 'shot.png'), join(ws, 'hard.png'));
    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    // The message links the shot through a symlink, and a different file elsewhere in the Workspace.
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: '[a](alias.png) [b](elsewhere/shot.png)' });
    const statusOf = (raw: string, swap?: (path: string) => void) => {
      try {
        linkedImage(raw, message, ws, undefined, swap);
        return 200;
      } catch (error) {
        return (error as FileActionError).status;
      }
    };

    // What is opened is the canonical path checked against the Workspace, and the link's canonical path is the same.
    const opened: string[] = [];
    expect(statusOf('shots/shot.png', (path) => opened.push(path))).toBe(200);
    expect(opened).toEqual([join(realWs, 'shots', 'shot.png')]);
    expect(canonicalPath('alias.png', ws)).toBe(join(realWs, 'shots', 'shot.png'));
    expect(statusOf('alias.png')).toBe(200);
    // Another name for the same bytes that the message does not use is not the link's canonical path.
    expect(statusOf('hard.png')).toBe(403);
    // After the check, the shot's folder becomes a symlink to a folder with a linked file of the same name: the open
    // file is not at the checked path, so it is refused, though that other file is linked.
    expect(statusOf('shots/shot.png', () => {
      rmSync(join(ws, 'shots'), { recursive: true });
      symlinkSync(join(ws, 'elsewhere'), join(ws, 'shots'));
    })).toBe(409);
  });

  test('a Workspace name starting with ~ is in the Workspace, and stays there through symlinks', async () => {
    app = await createTestApp();
    const ws = app.core.workspace.root;
    const outside = makeTempDir('kansei-outside-');
    writeFileSync(join(outside, 'secret.png'), SECRET_PNG);
    mkdirSync(join(ws, '~drafts'));
    writeFileSync(join(ws, '~drafts', 'pic.png'), PNG);
    symlinkSync(outside, join(ws, '~out'));
    symlinkSync(outside, join(ws, 'linked-out'));

    expect(resolveLocalPath('~drafts/pic.png', ws)).toEqual({ path: join(ws, '~drafts', 'pic.png'), kind: 'file' });
    expect(resolveLocalPath('~out/secret.png', ws)).toBeNull();
    expect(resolveLocalPath('linked-out/secret.png', ws)).toBeNull();
    // `~` and `~/…` are still the home folder.
    expect(resolveLocalPath('~/pic.png', ws, join(ws, '~drafts'))).toEqual({ path: join(ws, '~drafts', 'pic.png'), kind: 'file' });

    const agent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const message = app.core.store.addMessage({ agentId: agent.id, role: 'agent', text: '[a](~drafts/pic.png) [b](~out/secret.png)' });
    const status = async (path: string) => (await app!.api('GET', `/api/files/image?message=${message.id}&path=${encodeURIComponent(path)}`)).status;
    expect(await status('~drafts/pic.png')).toBe(200);
    expect(await status('~out/secret.png')).toBe(404);
    expect((await app.api('POST', '/api/files/check', { paths: ['~drafts/pic.png', '~out/secret.png'] })).status).toBe(200);
    const checked = await (await app.api('POST', '/api/files/check', { paths: ['~drafts/pic.png', '~out/secret.png'] })).json() as { files: Record<string, ResolvedFile> };
    expect(Object.keys(checked.files)).toEqual(['~drafts/pic.png']);
  });

  test('a # written as %23 stays part of a file name', () => {
    expect(localFileTarget('/tmp/shots/a%23b.png')).toBe('/tmp/shots/a#b.png');
    expect(localFileTarget('shots/%23hash.png')).toBe('shots/#hash.png');
    expect(localFileTarget('README.md#install')).toBe('README.md');
    expect(localFileTarget('src/api.ts#L12-L20')).toBe('src/api.ts#L12-L20');
  });

  test('pictures are told apart by their bytes', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xdb]))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(Buffer.concat([Buffer.from('BM'), Buffer.alloc(40)]))).toBe('image/bmp');
    expect(sniffImage(Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.alloc(4), Buffer.from('avifmif1miaf')]))).toBe('image/avif');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
    expect(imageFileType('x.constructor')).toBeNull();
    expect(imageFileType('x.__proto__')).toBeNull();
  });

  test('systemPrompt instructs agents to make Markdown file links', async () => {
    app = await createTestApp();
    const localAgent = app.core.store.createAgent({ name: 'Claude', kind: 'claude-code', config: {} });
    const apiAgent = app.core.store.createAgent({ name: 'GPT', kind: 'openai', config: { baseUrl: 'https://api.example/v1' } });
    expect(systemPrompt(app.core, localAgent)).toContain('make it a Markdown link using its full path');
    expect(systemPrompt(app.core, apiAgent)).toContain('make it a Markdown link using its path');
  });
});
