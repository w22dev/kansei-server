import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { generateKeyPairSync } from 'node:crypto';
import { closeSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Admin, AUTHORIZATION_LIFETIME } from '../src/server/admin.ts';
import { createTestApp, until, type TestApp } from './helpers.ts';

/** A P-256 public key, as a device would enroll. */
const deviceKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });

/** Everything in the database that says who may use this Kansei, to compare before and after. */
const authState = (app: TestApp) => JSON.stringify(['auth_devices', 'auth_sessions', 'auth_invitations', 'auth_challenges'].map((table) => app.core.store.db.query(`select * from ${table} order by 1`).all()));

describe('admin channel', () => {
  let app: TestApp;
  let admin: Admin;
  let clock = Date.now();
  beforeEach(async () => {
    app = await createTestApp();
    clock = Date.now();
    app.core.auth.now = () => clock;
    admin = new Admin(app.core);
  });
  afterEach(() => app.close());

  const enroll = (label = 'iPhone') => app.core.auth.enroll({ publicKey: deviceKey(), label, platform: 'iOS' });

  test('names this Kansei and lists its devices', async () => {
    const phone = enroll();
    expect(await admin.handle({ op: 'hello' })).toMatchObject({ instanceId: app.core.auth.instanceId, boot: admin.boot });
    expect(await admin.handle({ op: 'devices' })).toEqual({ devices: [app.core.auth.device(phone.id)!] });
  });

  test('removes exactly the device the owner confirmed, and nothing before that', async () => {
    const phone = enroll('iPhone');
    const tablet = enroll('iPad');
    const session = app.core.auth.issue(phone.id, 'app');
    const other = app.core.auth.issue(tablet.id, 'app');
    const before = authState(app);
    const authorization = await admin.handle({ op: 'prepare', action: { type: 'device.revoke', deviceId: phone.id } }) as { id: string; digest: string; summary: string; boot: string };
    expect(authorization.summary).toBe('remove “iPhone” from your devices');
    // Asking is not doing.
    expect(authState(app)).toBe(before);
    expect(app.core.auth.verify(session.token, 'app')).not.toBeNull();

    const done = await admin.handle({ op: 'commit', authorization: authorization.id, digest: authorization.digest, boot: authorization.boot }) as { device: { revokedAt: string | null } };
    expect(done.device.revokedAt).not.toBeNull();
    expect(app.core.auth.verify(session.token, 'app')).toBeNull();
    // The other device keeps working.
    expect(app.core.auth.verify(other.token, 'app')?.device.id).toBe(tablet.id);
  });

  test('a cancelled or failed confirmation changes nothing', async () => {
    const phone = enroll();
    app.core.auth.issue(phone.id, 'app');
    const before = authState(app);
    const authorization = await admin.handle({ op: 'prepare', action: { type: 'device.revoke', deviceId: phone.id } }) as { id: string; digest: string; boot: string };
    expect(await admin.handle({ op: 'abandon', authorization: authorization.id })).toEqual({ abandoned: true });
    expect(authState(app)).toBe(before);
    // And the abandoned confirmation cannot be used afterwards.
    await expect(admin.handle({ op: 'commit', authorization: authorization.id, digest: authorization.digest, boot: authorization.boot })).rejects.toThrow(/already used|expired/);
    expect(authState(app)).toBe(before);
  });

  test('a confirmation is used once, and only for its own action', async () => {
    const phone = enroll('iPhone');
    const tablet = enroll('iPad');
    const forPhone = admin.prepare({ type: 'device.revoke', deviceId: phone.id });
    const forTablet = admin.prepare({ type: 'device.revoke', deviceId: tablet.id });
    // Another action's digest does not fit.
    expect(() => admin.commit(forPhone.id, forTablet.digest, admin.boot)).toThrow(/something else/);
    // ... and that try used the phone's confirmation up.
    expect(() => admin.commit(forPhone.id, forPhone.digest, admin.boot)).toThrow(/already used/);
    expect(app.core.auth.device(phone.id)!.revokedAt).toBeNull();
    admin.commit(forTablet.id, forTablet.digest, admin.boot);
    expect(() => admin.commit(forTablet.id, forTablet.digest, admin.boot)).toThrow(/already used/);
    expect(app.core.auth.device(tablet.id)!.revokedAt).not.toBeNull();
  });

  test('a restart, expiry or a change to the device makes a confirmation stale', async () => {
    const phone = enroll();
    const before = authState(app);
    // A new run of the server (another boot) refuses what the last one handed out, and so does a forged boot.
    const old = admin.prepare({ type: 'device.revoke', deviceId: phone.id });
    const restarted = new Admin(app.core);
    expect(restarted.boot).not.toBe(admin.boot);
    expect(() => restarted.commit(old.id, old.digest, old.boot)).toThrow(/restarted/);
    expect(() => restarted.commit(old.id, old.digest, restarted.boot)).toThrow(/already used/);

    const late = admin.prepare({ type: 'device.revoke', deviceId: phone.id });
    clock += AUTHORIZATION_LIFETIME;
    expect(() => admin.commit(late.id, late.digest, admin.boot)).toThrow(/expired/);

    const changed = admin.prepare({ type: 'device.revoke', deviceId: phone.id });
    app.core.auth.endSessions(phone.id);
    const afterSignOut = authState(app);
    expect(() => admin.commit(changed.id, changed.digest, admin.boot)).toThrow(/changed/);
    expect(authState(app)).toBe(afterSignOut);
    expect(app.core.auth.device(phone.id)!.revokedAt).toBeNull();
    expect(before).not.toBe(afterSignOut);
  });

  test('refuses unknown requests and actions without touching anything', async () => {
    const phone = enroll();
    const before = authState(app);
    await expect(admin.handle({ op: 'revoke', deviceId: phone.id })).rejects.toThrow(/Unknown request/);
    await expect(admin.handle({ op: 'prepare', action: { type: 'agent.delete', id: 'x' } })).rejects.toThrow(/Unknown action/);
    await expect(admin.handle({ op: 'prepare', action: { type: 'device.revoke', deviceId: 'nobody' } })).rejects.toThrow(/not paired/);
    expect(authState(app)).toBe(before);
  });

  test('no HTTP request reaches it, whatever its Host or headers', async () => {
    const phone = enroll();
    const before = authState(app);
    const port = app.core.config.port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const headers: Record<string, string>[] = [{}, { 'x-forwarded-for': '127.0.0.1' }, { 'tailscale-user-login': 'owner@example.com', 'tailscale-user-name': 'Owner' }];
    const paths = ['/api/admin', '/api/admin/prepare', '/api/devices', `/api/devices/${phone.id}`, `/api/devices/${phone.id}/revoke`, '/api/authorize', '/api/pair/approve'];
    for (const host of hosts) for (const extra of headers) for (const path of paths) for (const method of ['GET', 'POST', 'DELETE']) {
      const response = await app.api(method, path, method === 'GET' ? undefined : { op: 'commit', action: { type: 'device.revoke', deviceId: phone.id } }, { host, ...extra });
      expect([403, 404, 405]).toContain(response.status);
    }
    // The Workspace origin neither.
    expect((await app.page('/api/admin', { method: 'POST', body: '{}' })).status).not.toBe(200);
    expect(authState(app)).toBe(before);
    // Nothing that serves HTTP, MCP or the Workspace imports the admin channel: only the server's entry point does.
    const server = join(import.meta.dir, '..', 'src', 'server');
    const importers = readdirSync(server, { recursive: true }).map(String).filter((file) => file.endsWith('.ts'))
      .filter((file) => /from '\.\/admin\.ts'|from '\.\.\/admin\.ts'/.test(readFileSync(join(server, file), 'utf8')));
    expect(importers).toEqual(['index.ts']);
  });
});

// ─── The channel itself, on a real server process ─────────────────────────────────────────────────────────────────

const libc = dlopen('/usr/lib/libSystem.B.dylib', { socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });

/** A connected pair of Unix stream sockets, as the broker makes. */
function socketpair(): [number, number] {
  const fds = new Int32Array(2);
  if (libc.symbols.socketpair(1 /* AF_UNIX */, 1 /* SOCK_STREAM */, 0, ptr(fds)) !== 0) throw new Error('socketpair failed');
  return [fds[0]!, fds[1]!];
}

/** Line-JSON requests over the broker's end. */
function channel(fd: number) {
  const reader = Bun.file(fd).stream().getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let next = 1;
  return {
    /** Closes the broker's end, as the broker's exit would. */
    async close() { await reader.cancel(); closeSync(fd); },
    async call(request: Record<string, unknown>): Promise<{ id: number; ok: boolean; result?: any; error?: string }> {
      const id = next++;
      writeFileSync(`/dev/fd/${fd}`, `${JSON.stringify({ id, ...request })}\n`);
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end >= 0) {
          const line = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (line.id === id) return line;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('channel closed');
        buffer += decoder.decode(value, { stream: true });
      }
    },
  };
}

/** A process's open descriptors from 3 up, by number, with each one's kernel address (`lsof -F fd`). */
async function openFiles(pid: number): Promise<Map<number, string>> {
  const proc = Bun.spawn(['/usr/sbin/lsof', '-a', '-p', String(pid), '-d', '3-255', '-F', 'fd'], { stdout: 'pipe', stderr: 'ignore' });
  return parseFiles(await new Response(proc.stdout).text());
}

/** Reads `lsof -F fd` output (fields may arrive space- or newline-separated). */
function parseFiles(output: string): Map<number, string> {
  const files = new Map<number, string>();
  let fd = -1;
  for (const field of output.split(/\s+/)) {
    if (field.startsWith('f')) fd = Number(field.slice(1));
    else if (field.startsWith('d') && fd >= 0) files.set(fd, field.slice(1));
  }
  return files;
}

describe('admin channel on an inherited socket', () => {
  // Ports 8828/8829 (or KANSEI_TEST_PORT and the next): this branch's own, away from the owner's Kansei (8800/8801) and
  // the preview (8810).
  const PORT = Number(process.env.KANSEI_TEST_PORT ?? 8828);
  const base = `http://127.0.0.1:${PORT}`;
  let home = '';
  let server: ReturnType<typeof Bun.spawn> | null = null;
  afterEach(async () => {
    server?.kill('SIGKILL');
    await server?.exited;
    server = null;
    rmSync(home, { recursive: true, force: true });
  });

  test('only the broker that started the server holds the channel; agents and the Workspace backend do not', async () => {
    home = mkdtempSync(join(tmpdir(), 'kansei-admin-'));
    const [brokerEnd, serverEnd] = socketpair();
    server = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'server', 'index.ts')], {
      cwd: join(import.meta.dir, '..'),
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: 'production', KANSEI_HOME: home, KANSEI_PORT: String(PORT), KANSEI_UPDATE_URL: 'off', KANSEI_DEV_UPDATE_URL: 'off', KANSEI_ADMIN_FD: '3' },
      stdio: ['ignore', 'ignore', 'inherit', serverEnd] as never,
    });
    // The kernel address of the server's end, as this process sees it: whoever inherits that descriptor shows the same.
    const shared = (await openFiles(process.pid)).get(serverEnd);
    expect(shared).toMatch(/^0x[0-9a-f]+$/);
    closeSync(serverEnd);
    const broker = channel(brokerEnd);
    const hello = await broker.call({ op: 'hello' });
    expect(hello.ok).toBe(true);
    expect(hello.result.instanceId).toMatch(/^[0-9a-f-]{36}$/);
    await until(async () => (await fetch(`${base}/api/state`).catch(() => null))?.ok, 15_000);

    // The server holds its end, on fd 3 ...
    expect((await openFiles(server.pid)).get(3)).toBe(shared!);

    // ... an agent's process does not ...
    const created = await (await fetch(`${base}/api/agents`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Fds', kind: 'command', config: { command: 'cat > /dev/null; printf "open:"; /usr/sbin/lsof -a -p $$ -d 3-255 -F fd | tr "\\n" " "; printf ":end"' } }),
    })).json() as { agent: { id: string } };
    await fetch(`${base}/api/agents/${created.agent.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'list' }) });
    const reply = await until(async () => {
      const page = await (await fetch(`${base}/api/agents/${created.agent.id}/messages`)).json() as { messages: { role: string; status: string; text: string }[] };
      return page.messages.find((message) => message.role === 'agent' && message.status !== 'streaming' && message.status !== 'pending');
    }, 20_000);
    expect(reply.text).toMatch(/^open:.*:end$/s);
    expect([...parseFiles(reply.text.slice(5, -4)).values()]).not.toContain(shared!);

    // ... and neither does the Workspace backend.
    const workspace = join(home, 'workspaces', readdirSync(join(home, 'workspaces'), { withFileTypes: true }).find((entry) => entry.isDirectory())!.name);
    writeFileSync(join(workspace, 'server.ts'), `Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1', fetch: async () => {
      const proc = Bun.spawn(['/usr/sbin/lsof', '-a', '-p', String(process.pid), '-d', '3-255', '-F', 'fd'], { stdout: 'pipe' });
      return new Response('pid:' + process.pid + ' ' + (await new Response(proc.stdout).text()).replace(/\\n/g, ' '));
    } });\n`);
    const backend = await until(async () => {
      const response = await fetch(`http://127.0.0.1:${PORT + 1}/api/fds`).catch(() => null);
      const text = response?.ok ? await response.text() : '';
      return text.startsWith('pid:') ? text : null;
    }, 20_000);
    expect(parseFiles(backend.replace(/^pid:\d+/, '')).size).toBeGreaterThan(0);
    expect([...parseFiles(backend.replace(/^pid:\d+/, '')).values()]).not.toContain(shared!);

    // Requests still work after all that, and an action needs its two steps.
    const devices = await broker.call({ op: 'devices' });
    expect(devices).toEqual({ id: expect.any(Number), ok: true, result: { devices: [] } });
    expect((await broker.call({ op: 'commit', authorization: 'made-up', digest: 'x', boot: hello.result.boot })).error).toMatch(/already used|expired/);

    // When the broker goes away, the server it supervised stops.
    await broker.close();
    expect(await Promise.race([server.exited, Bun.sleep(10_000).then(() => 'still running')])).not.toBe('still running');
  }, 60_000);
});
