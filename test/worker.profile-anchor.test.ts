import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { profileAnchorName } from '../src/infrastructure/runtime/profile_lock.js';
import { anchorState, askAnchorHelper, SocketAnchorProvisioner } from '../src/worker/profile_anchor.js';

/**
 * The worker's side of lock-anchor provisioning against stand-in root services on a local socket (a Unix socket on
 * Linux, a named pipe on Windows). Root's side is tested in test/ops.profile-anchor.test.ts, both together under systemd
 * in test/e2e.profile-anchor.test.ts.
 */

let dir: string;
let lockRoot: string;
let socketPath: string;
let server: Server | null = null;
const requests: unknown[] = [];

const pipeName = () => (process.platform === 'win32' ? `\\\\.\\pipe\\meta-lister-anchor-test-${process.pid}-${Date.now()}` : path.join(dir, 'anchor.sock'));

function standIn(reply: (request: unknown, socket: Socket) => void): Promise<void> {
  server = createServer((socket) => {
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(buffered.slice(0, newline));
      requests.push(request);
      reply(request, socket);
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => server!.listen(socketPath, () => resolve()));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-anchor-client-'));
  lockRoot = path.join(dir, 'locks');
  socketPath = pipeName();
  requests.length = 0;
});
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

const profile = () => path.join(dir, 'profiles', 'acc_new');
const provisioner = (timeoutMs = 5_000) => new SocketAnchorProvisioner({ socketPath, lockRoot, timeoutMs });

describe('worker side of lock-anchor provisioning', () => {
  it('sends root only the account id and the grant, and fails closed when no anchor appears afterwards', async () => {
    await standIn((_request, socket) => socket.end(`${JSON.stringify({ v: 1, ok: true, op: 'provision', result: 'CREATED', anchor: 'x', profile: profile() })}\n`));
    const err = await provisioner().ensure('acc_new', profile(), 'c2lnbmF0dXJl').catch((e: unknown) => e);
    expect(requests).toEqual([{ v: 1, op: 'provision', account_id: 'acc_new', grant: 'c2lnbmF0dXJl' }]);
    // The stand-in answered CREATED without creating anything: the worker checks for itself and refuses.
    expect(err).toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(String(err)).toContain('the anchor is missing');
  });

  it("passes root's refusal on in words, with its code", async () => {
    await standIn((_r, socket) => socket.end(`${JSON.stringify({ v: 1, ok: false, code: 'NOT_AUTHORIZED', message: 'the profile grant for acc_new is not the cloud signature' })}\n`));
    const err = await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(String(err)).toContain('root refused to provision the lock anchor: NOT_AUTHORIZED: the profile grant for acc_new');
  });

  it('asks root for nothing without a grant (a cloud older than this worker) and says why', async () => {
    await standIn(() => undefined);
    const err = await provisioner().ensure('acc_new', profile(), undefined).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(String(err)).toContain('no profile grant came with this sign-in request');
    expect(requests).toEqual([]);
  });

  it('gives an actionable error when provisioning is not installed, not answering, or answers nonsense', async () => {
    const missing = await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(missing).toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(String(missing)).toMatch(/lock-anchor provisioning is unavailable: .*(does not exist|nothing listens).*meta-lister-profile-anchor\.socket/);

    await standIn((_r, socket) => socket.destroy()); // the service failed to start: systemd closes the connection
    const closed = await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(String(closed)).toContain("closed the connection without an answer (it may have failed to start: journalctl -u 'meta-lister-profile-anchor@*'");
    await new Promise<void>((resolve) => server!.close(() => resolve()));

    await standIn(() => undefined); // hangs
    const started = Date.now();
    const silent = await provisioner(300).ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(String(silent)).toContain('no answer from the provisioning service within 300 ms');
    expect(Date.now() - started).toBeLessThan(5_000);
    await new Promise<void>((resolve) => server!.close(() => resolve()));

    await standIn((_r, socket) => socket.end('{"hello":1}\n'));
    expect(String(await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e))).toContain('does not understand');
  });

  it('refuses when root provisioned a different profile path than this worker uses', async () => {
    await standIn((_r, socket) =>
      socket.end(`${JSON.stringify({ v: 1, ok: true, op: 'provision', result: 'CREATED', anchor: 'x', profile: '/var/lib/meta-lister-worker/profiles/acc_new' })}\n`),
    );
    const err = await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(String(err)).toContain("but this worker's profile is");
  });

  it('never asks root to fix an anchor that is there but unsafe (here: owned by the worker)', async () => {
    await standIn(() => undefined);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(lockRoot, { recursive: true });
    writeFileSync(path.join(lockRoot, profileAnchorName(profile())), '', { mode: 0o666 });
    expect(anchorState(lockRoot, profile()).state).toBe('UNSAFE');
    const err = await provisioner().ensure('acc_new', profile(), 'c2ln').catch((e: unknown) => e);
    expect(String(err)).toContain('the lock anchor is unsafe and is left as it is');
    expect(requests).toEqual([]);
  });

  it('a ping reports what root said', async () => {
    await standIn((_r, socket) => socket.end(`${JSON.stringify({ v: 1, ok: false, code: 'NOT_CONFIGURED', message: 'no device trust' })}\n`));
    await expect(provisioner().ping()).rejects.toThrow('the provisioning service is not ready: NOT_CONFIGURED: no device trust');
    expect(await askAnchorHelper(socketPath, { v: 1, op: 'ping' })).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' });
  });
});
