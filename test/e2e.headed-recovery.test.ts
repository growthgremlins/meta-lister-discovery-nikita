import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encodeWildXauthority, XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { headedDescribe } from './helpers/headed.js';
import { browserMainPid, ownerRecords, startHeadedWorker } from './helpers/headed-worker.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { isAlive } from './helpers/proc-tree.js';
import { solidPng } from './helpers/png.js';
import { sleep, Stack } from './helpers/stack.js';

/**
 * F7 (guard rule): SIGKILL the headed worker after MAYBE_SENT; after the restart the attempt is UNKNOWN, only our Xvfb is
 * reconciled (decoys with a foreign or absent owner.json are left alone), the profile is free before relaunch, and
 * TestMarket saw exactly one submission. TestMarket only; says nothing about Facebook Marketplace.
 */
const PHOTO = solidPng(16, 12, [40, 90, 160]);
const X11_SOCKETS = '/tmp/.X11-unix';

/**
 * A free display number for a decoy: above the provider's claim range (0-63), below the inventory agent's (100 up), with
 * no socket file and no lock file. A decoy must name its display. With -displayfd alone, Xvfb takes the lowest number
 * whose socket it can bind, and xtrans unlinks an existing socket file before it binds. Our Xvfb has no lock file
 * (-displayfd) and no abstract socket (-nolisten local), so such a decoy takes over the worker's own display socket. The
 * worker's next display check then meets the decoy (AUTH_REJECTED), fences the account and stops its own Xvfb, which
 * leaves nothing to orphan (CI runs 47478639649 and 47484032104).
 */
function freeDecoyDisplay(): number {
  for (let n = 64; n < 100; n++) if (!existsSync(`${X11_SOCKETS}/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) return n;
  throw new Error('no free decoy display number in 64-99');
}

/** A real Xvfb that is not ours (cookie-authenticated, no TCP or abstract socket). Resolves once -displayfd reports its display number. */
function spawnDecoyXvfb(): Promise<ChildProcess> {
  const xauth = path.join(mkdtempSync(path.join(tmpdir(), 'meta-lister-decoy-')), 'decoy.xauth');
  writeFileSync(xauth, encodeWildXauthority(randomBytes(16)), { mode: 0o600, flag: 'wx' });
  const display = freeDecoyDisplay();
  return new Promise((resolve, reject) => {
    const child = spawn('Xvfb', [`:${display}`, '-displayfd', '3', '-screen', '0', '320x200x8', '-nolisten', 'tcp', '-nolisten', 'local', '-auth', xauth, '-noreset'], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    const timer = setTimeout(() => reject(new Error(`decoy Xvfb :${display} did not report a display`)), 10_000);
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`decoy Xvfb :${display} exited (${code ?? signal}) before it was ready`)));
    (child.stdio[3] as NodeJS.ReadableStream).once('data', (d: Buffer) => {
      clearTimeout(timer);
      const reported = Number(d.toString('latin1').trim());
      if (reported === display) return resolve(child);
      child.kill('SIGKILL');
      reject(new Error(`decoy Xvfb reported :${reported}, not the requested :${display}`));
    });
  });
}

headedDescribe('F7 headed worker killed after MAYBE_SENT (real Xvfb + pinned Chromium + TestMarket)', () => {
  let locks: ProvisionedLockRoot;
  let stack: Stack;
  let runtimeDir: string;
  const decoys: ChildProcess[] = [];

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed e2e needs passwordless sudo for the kernel lock root');
    locks = ProvisionedLockRoot.create();
    process.env['DREIDAS_LOCK_ROOT'] = locks.path;
    runtimeDir = mkdtempSync(path.join(tmpdir(), 'f7-run-'));
    stack = await Stack.start('headed-recovery');
  }, 180_000);

  afterAll(async () => {
    // SIGTERM first, so each decoy removes its own socket file (the test never unlinks anything under /tmp/.X11-unix).
    const decoysExited = decoys.map((d) => (d.exitCode === null && d.signalCode === null ? once(d, 'exit').catch(() => undefined) : Promise.resolve()));
    for (const d of decoys) if (d.pid && isAlive(d.pid)) d.kill('SIGTERM');
    await Promise.race([Promise.all(decoysExited), sleep(5000)]);
    for (const d of decoys) if (d.pid && isAlive(d.pid)) d.kill('SIGKILL');
    await stack?.close();
    locks?.remove();
    delete process.env['DREIDAS_LOCK_ROOT'];
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
  });

  it('is UNKNOWN after restart, reconciles only its own Xvfb, frees the profile and never resends', async () => {
    const profile = path.join(stack.dataDir, 'profiles', stack.accountId);
    const vin = '1M8GDM9AXKP990001';
    const vehicle = await stack.admin('POST', '/v1/admin/vehicles', {
      dealership_id: stack.t.dealershipId,
      vin,
      stock_number: 'H990001',
      year: 2021,
      make: 'Toyota',
      model: 'Corolla',
      trim: 'LE',
      mileage: 31000,
      price_cents: 1_899_500,
      description: 'Headed recovery vehicle.',
      photos: [{ content_type: 'image/png', data_base64: PHOTO.toString('base64') }],
    });
    const listingsFor = () => stack.truth().listings.filter((l) => l.vin === vin);

    const child = startHeadedWorker(stack, runtimeDir);
    expect(child.pid, 'worker pid').toBeTruthy();
    stack.tmProxy.add({ method: 'POST', path: /^\/listings$/, mode: 'hold_after_upstream', times: 1 });
    const req = await stack.admin('POST', '/v1/admin/listings', { account_id: stack.accountId, vehicle_id: vehicle.vehicle_id });
    await stack.waitFor('the create applied on testmarket while the job is SENDING', async () =>
      (await stack.admin('GET', `/v1/admin/jobs/${req.job.job_id}`)).state === 'SENDING' && listingsFor().length === 1,
    );

    // Real pids and display leases first: a headed browser must really exist.
    const owners = ownerRecords(runtimeDir);
    expect(owners, 'one Xvfb owner record').toHaveLength(1);
    const ours = owners[0]!;
    expect(isAlive(ours.pid), 'our Xvfb is alive').toBe(true);
    const browserPid = browserMainPid(profile);
    expect(browserPid, 'a headed browser owns the profile').toBeTruthy();

    // Decoys: (a) a real Xvfb with a foreign owner.json, (b) a real Xvfb with no owner.json.
    const x11Root = path.join(runtimeDir, 'x11');
    // reconcileOrphans only validates directories named like an account key (16 lowercase hex chars); other names are
    // skipped without a per-process record. Fixed decoy keys, asserted distinct from every real key in x11/.
    const FOREIGN_KEY = 'decc0ffee0000001';
    const BARE_KEY = 'decc0ffee0000002';
    expect(FOREIGN_KEY).toMatch(/^[0-9a-f]{16}$/);
    expect(BARE_KEY).toMatch(/^[0-9a-f]{16}$/);
    expect(FOREIGN_KEY).not.toBe(BARE_KEY);
    expect(readdirSync(x11Root), 'decoy keys do not collide with real keys').not.toContain(FOREIGN_KEY);
    expect(readdirSync(x11Root)).not.toContain(BARE_KEY);
    // Our display socket file before the decoys start (the worker's lease and browser connected through it). A decoy that
    // rebinds it would make the worker fence and stop its own Xvfb before the kill below.
    const ourSocket = `${X11_SOCKETS}/X${ours.display.slice(1)}`;
    const ourSocketInode = statSync(ourSocket).ino;
    const foreign = await spawnDecoyXvfb();
    decoys.push(foreign);
    const bare = await spawnDecoyXvfb();
    decoys.push(bare);
    expect(isAlive(foreign.pid!) && isAlive(bare.pid!)).toBe(true);
    expect(statSync(ourSocket).ino, 'the decoys left our display socket alone').toBe(ourSocketInode);
    mkdirSync(path.join(x11Root, FOREIGN_KEY), { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(x11Root, FOREIGN_KEY, 'owner.json'),
      JSON.stringify({
        pid: foreign.pid,
        start_time: '1',
        uid: process.getuid?.() ?? 0,
        cgroup: '0::/foreign.slice',
        xvfb_path: readlinkSync(`/proc/${foreign.pid}/exe`),
        display: ':999',
      }),
      { mode: 0o600 },
    );
    mkdirSync(path.join(x11Root, BARE_KEY), { recursive: true, mode: 0o700 });

    // SIGKILL only the worker main process (killTree would take Xvfb with it and leave nothing to reconcile).
    process.kill(child.pid!, 'SIGKILL');
    await stack.waitFor('the worker to be gone', async () => !isAlive(child.pid!));
    stack.worker = null;
    expect(isAlive(ours.pid), 'our Xvfb outlived the worker (orphan)').toBe(true);

    const provider = new XvfbDisplayProvider({ runtimeDir });
    const report = await provider.reconcileOrphans();
    expect(report.killed, 'only our Xvfb is killed').toEqual([ours.pid]);
    expect(report.leftAlone.filter((l) => l.pid === foreign.pid)).toEqual([{ pid: foreign.pid, reason: 'ORPHAN_NOT_OURS' }]);
    expect(isAlive(ours.pid), 'our Xvfb is gone').toBe(false);
    expect(isAlive(foreign.pid!), 'foreign-owner decoy untouched').toBe(true);
    expect(isAlive(bare.pid!), 'no-owner.json decoy untouched').toBe(true);

    // The profile is free before relaunch: the orphaned browser lost its display and exited; none holds the profile.
    await stack.waitFor('the profile to be free of browsers', async () => browserMainPid(profile) === undefined, 30_000);
    expect(existsSync(profile)).toBe(true);

    startHeadedWorker(stack, runtimeDir);
    const unknown = await stack.waitForJobWhere(
      req.job.job_id,
      'UNKNOWN reported by the restarted worker',
      (j) => j.state === 'UNKNOWN' && j.failure_reason === 'WORKER_RESTART_AFTER_POSSIBLE_SEND',
    );
    expect(unknown).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });

    await sleep(3000); // no blind resend
    const still = await stack.admin('GET', `/v1/admin/jobs/${req.job.job_id}`);
    expect(still).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    expect(still.history.map((h: { action: string }) => h.action)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(listingsFor(), 'testmarket received exactly one submission').toHaveLength(1);
    expect(isAlive(foreign.pid!) && isAlive(bare.pid!), 'decoys still alive after the worker restart').toBe(true);
  }, 240_000);
});
