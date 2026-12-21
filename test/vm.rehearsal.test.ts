import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { profileAnchorName } from '../src/infrastructure/runtime/profile_lock.js';
import { createLogger } from '../src/shared/log.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { headedGate } from './helpers/headed.js';
import { sleep } from './helpers/stack.js';
import { CLOUD, PILOT, TESTMARKET, cloudImage, ensureCrontab, failedDataDirs, inspect, lanIp, pilotFile, secret, testmarketLogin, testmarketMine, testmarketState } from './tools/rehearsal-pilot.js';
import { CloudApi, csrfOf, enrollmentIdOf, startCloudProcess, type CloudProcess } from './tools/rehearsal-tls.js';

/**
 * Rehearsal of the controlled G10 upgrade on a THROWAWAY machine (a GitHub runner: Ubuntu 24.04, systemd, sudo). It
 * installs system services, creates the meta-lister-worker user and writes /opt, /var/lib and /etc, so it runs only when
 * META_LISTER_VM_REHEARSAL=1 on GitHub Actions (.github/workflows/vm-rehearsal.yml), never on a dev PC or a real box.
 *
 * The real scripts and units, as the VM runs them: the release the G10 runs today (0.1.0-6f6b6ea, built from that
 * commit) is installed and paired; two TEST sellers are signed in on it (one through the remote screen as the owner did
 * on the G10, one with the TEST FIXTURE); then this branch's release is installed over it (the upgrade), a third seller
 * enrolls (root provisions the anchor), the install is repeated, rolled back twice and forward twice, and an unsafe lock
 * root is shown to stop an upgrade before anything is switched. Then the headed variant (rel-6, docs/ops/HEADED_WORKER.md):
 * the shipped 10-headed.conf drop-in, a reinstall that asserts xvfb and passes the headed self-check, SYNC_INBOX headed on
 * the profiles made headless, a remote sign-in through the viewer while headed, the empty META_LISTER_HEADLESS= pitfall
 * (exit 2, no restart loop) and the rollback to headless. HEADED TESTS: required=true here, so a missing Xvfb fails.
 * testmarket only.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const enabled = process.env['META_LISTER_VM_REHEARSAL'] === '1' && process.env['GITHUB_ACTIONS'] === 'true' && process.platform === 'linux';
if (process.env['META_LISTER_VM_REHEARSAL'] === '1' && !enabled) {
  throw new Error('META_LISTER_VM_REHEARSAL=1 but this is not a GitHub Actions Linux runner: the rehearsal runs only there');
}
const OLD_TARBALL = process.env['REHEARSAL_OLD_TARBALL'] ?? '';
const NEW_TARBALL = process.env['REHEARSAL_NEW_TARBALL'] ?? '';
const APP = '/opt/meta-lister-platform';
const DATA = '/var/lib/meta-lister-worker';
const LOCKS = '/var/lib/meta-lister-profile-locks';
const SELLERS = [
  { username: 'tess.one', password: 'rehearsal-tess-password-1' },
  { username: 'theo.two', password: 'rehearsal-theo-password-2' },
  { username: 'nora.new', password: 'rehearsal-nora-password-3' },
  { username: 'otto.old', password: 'rehearsal-otto-password-4' },
  { username: 'hana.headed', password: 'rehearsal-hana-password-5' },
];
/** rel-6: the headed drop-in as the release ships it and where the operator installs it (docs/ops/HEADED_WORKER.md). */
const HEADED_DROPIN_DIR = '/etc/systemd/system/meta-lister-worker.service.d';
const HEADED_DROPIN = `${HEADED_DROPIN_DIR}/10-headed.conf`;

let evidence: Evidence;
let tm: TestmarketServer;
let t: TestCloud;
let server: CloudServer;
let staff: DashboardSession;
let adminToken: string;
let oldDir: string;
let newDir: string;
const accounts: string[] = [];
let step = 0;

interface Out {
  status: number | null;
  out: string;
}

/**
 * Runs a command, keeps its whole output as evidence, returns it. Asynchronous on purpose: the cloud and testmarket run
 * in this process and must keep answering (pair-worker.sh checks the cloud, the worker polls it) while a script runs.
 */
function run(label: string, cmd: string, args: string[], input?: string, timeoutMs = 900_000): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      const file = path.join(evidence.dir, `${String(++step).padStart(2, '0')}-${label}.txt`);
      writeFileSync(file, `$ ${cmd} ${args.join(' ')}\n${out}\nexit=${status}\n`);
      resolve({ status, out });
    });
    child.stdin.end(input ?? '');
  });
}
const root = (label: string, args: string[], input?: string) => run(label, 'sudo', ['-n', ...args], input);
const rootOut = (...args: string[]) => spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' }).stdout.trim();

async function admin(method: string, p: string, body?: unknown): Promise<Json> {
  const res = await fetch(server.url + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as Json;
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A job that runs only signed in: VERIFIED at attempt 1 means the seller's session is intact in that profile. */
async function signedIn(accountId: string): Promise<void> {
  const r = await admin('POST', `/v1/admin/accounts/${accountId}/sync-inbox`);
  const jobId = (r.job?.job_id ?? r.job_id) as string;
  const job = await waitFor(`inbox check ${jobId}`, async () => {
    const j = await admin('GET', `/v1/admin/jobs/${jobId}`);
    if (['FAILED', 'UNKNOWN', 'CANCELLED'].includes(j.state)) throw new Error(`inbox check of ${accountId} ended ${j.state} (${j.failure_reason})`);
    return j.state === 'VERIFIED' ? j : null;
  });
  expect(job.attempt_no, accountId).toBe(1);
  evidence.record('signed-in', { account_id: accountId, job_id: jobId, step });
}

/** Remote sign-in through the dashboard viewer. `minFrames`: pictures the viewer must have received; returns how many it got. */
async function remoteSignIn(accountId: string, seller: { username: string; password: string }, opts: { minFrames?: number } = {}): Promise<number> {
  const start = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: staff.csrf }).toString(),
  });
  expect(start.status).toBe(303);
  const row = await t.cloud.db.one("SELECT enrollment_id FROM enrollment_sessions WHERE account_id = $1 AND state = 'REQUESTED'", [accountId]);
  const enrollmentId = row!['enrollment_id'] as string;
  const viewer = await openViewer(server.url, enrollmentId, staff, await viewerTicket(server.url, enrollmentId, staff));
  try {
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 120_000);
    const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 60_000);
    const browser = await chromium.launch({ headless: true });
    let spot: { x: number; y: number };
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${tm.url}/login`);
      const box = (await page.locator('input[name=username]').boundingBox())!;
      spot = { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
    } finally {
      await browser.close();
    }
    viewer.click(spot.x, spot.y);
    viewer.type(seller.username);
    viewer.press('Tab');
    viewer.type(seller.password);
    viewer.press('Enter');
    await viewer.waitFor((m) => m.type === 'page' && m.loads > shown.loads, 60_000);
    if (opts.minFrames !== undefined) await viewer.waitForFrames(opts.minFrames, 60_000);
    viewer.send({ type: 'finish' });
    expect(await viewer.waitFor((m) => m.type === 'ended', 60_000)).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    return viewer.frames.length;
  } finally {
    await viewer.close();
  }
}

/** The worker's journal from `sinceEpoch` (seconds) on, message text only. */
const workerJournalSince = (sinceEpoch: number): string =>
  rootOut('journalctl', '--no-pager', '-o', 'cat', '-u', 'meta-lister-worker.service', '--since', `@${sinceEpoch}`);
/** The `headed browser identity` records (CYCLE2_HEADED_RUNBOOK.md section 4) in a journal text. */
function identities(journal: string): Json[] {
  return journal
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l) as Json;
      } catch {
        return null;
      }
    })
    .filter((r) => r?.msg === 'headed browser identity');
}
/** One account's headed launch, as the identity report proves it: headed, its own X display, the pinned Chromium, no CDP. */
function expectHeadedIdentity(records: Json[], accountId: string): void {
  const mine = records.filter((r) => r.account_id === accountId);
  expect(mine.length, `a headed browser identity record for ${accountId}`).toBeGreaterThan(0);
  for (const r of mine) {
    expect([r.mode, r.headless], accountId).toEqual(['headed', false]);
    expect(r.display, accountId).toMatch(/^:\d+$/);
    expect(r.executable_path, accountId).toMatch(/\/chrome-linux64\/chrome$/);
    expect((r.argv_redacted as string[]).filter((a) => a.startsWith('--headless') || a.startsWith('--remote-debugging-port')), accountId).toEqual([]);
  }
}
const epochNow = () => Math.floor(Date.now() / 1000);

/** inode of each profile directory plus whether its cookie store is there, as root sees it. */
function profileFacts(): Record<string, string> {
  const facts: Record<string, string> = {};
  for (const id of accounts) {
    const dir = `${DATA}/profiles/${id}`;
    facts[id] = rootOut('bash', '-c', `stat -c '%i %U' '${dir}' && test -f '${dir}/Default/Cookies' && echo cookies`).replace(/\n/g, ' ');
  }
  return facts;
}

function anchors(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of accounts) {
    const anchor = `${LOCKS}/${profileAnchorName(`${DATA}/profiles/${id}`)}`;
    out[id] = rootOut('bash', '-c', `stat -c '%i %U:%G %a %F' '${anchor}' 2>/dev/null || echo missing`);
  }
  return out;
}

const workerActive = () => rootOut('systemctl', 'is-active', 'meta-lister-worker.service') === 'active';
const currentRelease = () => path.basename(rootOut('readlink', '-f', `${APP}/current`));
const install = (label: string, dir: string, tarball: string) => root(label, ['bash', `${dir}/ops/vm/install-worker.sh`, tarball]);

describe.runIf(enabled)('controlled G10 upgrade rehearsal on a throwaway runner (testmarket only)', () => {
  beforeAll(async () => {
    expect(OLD_TARBALL && NEW_TARBALL, 'REHEARSAL_OLD_TARBALL and REHEARSAL_NEW_TARBALL').toBeTruthy();
    evidence = new Evidence('vm-rehearsal');
    for (const [name, tarball] of [['old', OLD_TARBALL], ['new', NEW_TARBALL]] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), `rehearsal-${name}-`));
      expect(spawnSync('tar', ['-xzf', tarball, '-C', dir]).status).toBe(0);
      if (name === 'old') oldDir = dir;
      else newDir = dir;
    }
    tm = await createTestmarketServer({ controlToken: 'rehearsal-control-not-secret' });
    for (const seller of SELLERS) tm.store.createUser(seller);
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 1_000, logger: createLogger({ svc: 'cloud' }, () => undefined) });
    const login = await fetch(`${server.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
    });
    adminToken = ((await login.json()) as Json).token;
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    evidence.record('setup', { old: path.basename(OLD_TARBALL), new: path.basename(NEW_TARBALL), cloud: server.url, testmarket: tm.url });
  }, 300_000);

  afterAll(async () => {
    if (evidence) {
      await run('journal-worker', 'sudo', ['-n', 'journalctl', '--no-pager', '-o', 'short-iso', '-u', 'meta-lister-worker.service']);
      await run('journal-provisioning', 'sudo', ['-n', 'journalctl', '--no-pager', '-o', 'short-iso', '-u', 'meta-lister-profile-anchor@*', '-u', 'meta-lister-profile-anchor.socket']);
      evidence.writeSummary(['Throwaway GitHub runner: old release -> two TEST sellers -> upgrade -> new enrollment -> reinstall -> rollback/forward x2 -> unsafe lock root stops an upgrade -> headed via 10-headed.conf (self-check, SYNC_INBOX, remote sign-in) -> back to headless.']);
    }
    spawnSync('sudo', ['-n', 'systemctl', 'stop', 'meta-lister-worker.service']);
    await server?.close();
    await t?.close();
    await tm?.close();
  });

  it('installs the release the G10 runs today, pairs it and signs in two TEST sellers (one through the remote screen)', { timeout: 1_200_000 }, async () => {
    const installed = await install('install-old', oldDir, OLD_TARBALL);
    expect(installed.status, installed.out.slice(-3000)).toBe(0);
    const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'rehearsal-box' });
    const paired = await root('pair-old', ['bash', `${APP}/current/ops/vm/pair-worker.sh`, '--cloud', server.url, '--code', code, '--name', 'rehearsal-box']);
    expect(paired.status, paired.out.slice(-3000)).toBe(0);
    const deviceId = (JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json).device_id as string;
    for (const [i, seller] of SELLERS.slice(0, 2).entries()) {
      const account = await admin('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: `Seller ${i + 1}`, platform: 'testmarket', platform_base_url: tm.url, external_handle: seller.username });
      accounts.push(account.account_id);
    }
    await remoteSignIn(accounts[0]!, SELLERS[0]!); // as the owner did on the G10 on 2026-11-07
    const fixture = await root('fixture-signin-old', ['bash', `${APP}/current/ops/testing/enroll-test-account.sh`, '--account', accounts[1]!, '--base-url', tm.url, '--username', SELLERS[1]!.username], `${SELLERS[1]!.password}\n`);
    expect(fixture.status, fixture.out.slice(-2000)).toBe(0);
    await admin('POST', `/v1/admin/accounts/${accounts[1]}/ready`);
    for (const id of accounts) await signedIn(id);
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'Environment')).not.toContain('DREIDAS_LOCK_ROOT');
    evidence.record('old.ready', { release: currentRelease(), accounts, facts: profileFacts() });
  });

  it('upgrades to this release: anchors for both existing profiles, profiles untouched, both still signed in', { timeout: 1_200_000 }, async () => {
    const before = profileFacts();
    const upgraded = await install('upgrade-to-new', newDir, NEW_TARBALL);
    expect(upgraded.status, upgraded.out.slice(-4000)).toBe(0);
    for (const id of accounts) expect(upgraded.out).toContain(`CREATED ${profileAnchorName(`${DATA}/profiles/${id}`)} for ${DATA}/profiles/${id}`);
    expect(upgraded.out).toContain('device trust pinned');
    expect(upgraded.out).toContain('profile lock provisioning: ready');
    expect(upgraded.out).toContain('preflight: ready');
    expect(currentRelease()).toBe(path.basename(NEW_TARBALL, '.tar.gz'));
    expect(rootOut('stat', '-c', '%U:%G %a', LOCKS)).toBe('root:root 755');
    for (const a of Object.values(anchors())) expect(a).toMatch(/^\d+ root:root 644 regular (empty )?file$/);
    expect(rootOut('stat', '-c', '%U:%G %a', '/run/meta-lister-profile-anchor.sock')).toBe('root:meta-lister-worker 660');
    expect(rootOut('stat', '-c', '%U %a', '/etc/meta-lister/device-trust.json')).toBe('root 644');
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'Environment')).toContain('DREIDAS_LOCK_ROOT=/var/lib/meta-lister-profile-locks');
    expect(workerActive()).toBe(true);
    expect(profileFacts()).toEqual(before);
    for (const id of accounts) await signedIn(id);
    const journal = rootOut('journalctl', '--no-pager', '-o', 'cat', '-u', 'meta-lister-worker.service');
    expect(journal).not.toContain('Refusing to start');
    expect(journal).not.toContain('PROFILE LOCKS ARE OFF');
    expect(journal).not.toContain('no usable lock anchor');
    evidence.record('upgrade.done', { anchors: anchors(), facts: profileFacts() });
  });

  it('enrolls a new salesperson on the upgraded box: root provisions the anchor through the socket, the session survives a restart', { timeout: 900_000 }, async () => {
    const deviceId = (JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json).device_id as string;
    const account = await admin('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: 'Seller 3', platform: 'testmarket', platform_base_url: tm.url, external_handle: SELLERS[2]!.username });
    accounts.push(account.account_id);
    await remoteSignIn(account.account_id, SELLERS[2]!);
    expect(anchors()[account.account_id]).toMatch(/^\d+ root:root 644 regular file$/);
    const journal = rootOut('journalctl', '--no-pager', '-o', 'cat', '-u', 'meta-lister-profile-anchor@*');
    expect(journal).toContain(`CREATED ${profileAnchorName(`${DATA}/profiles/${account.account_id}`)}`);
    await signedIn(account.account_id);
    expect((await root('restart-worker', ['systemctl', 'restart', 'meta-lister-worker.service'])).status).toBe(0);
    for (const id of accounts) await signedIn(id);
    evidence.record('new-enrollment.done', { account_id: account.account_id, anchors: anchors() });
  });

  it('a repeated install of the same release changes no anchor and keeps everyone signed in', { timeout: 1_200_000 }, async () => {
    const before = anchors();
    const again = await install('reinstall-new', newDir, NEW_TARBALL);
    expect(again.status, again.out.slice(-3000)).toBe(0);
    for (const id of accounts) expect(again.out).toContain(`EXISTS ${profileAnchorName(`${DATA}/profiles/${id}`)}`);
    expect(again.out).toContain('device trust already pinned');
    expect(anchors()).toEqual(before);
    for (const id of accounts) await signedIn(id);
  });

  it('rolls back and forward twice: a seller enrolled on the old release gets its anchor on the way forward', { timeout: 2_400_000 }, async () => {
    const newRelease = path.basename(NEW_TARBALL, '.tar.gz');
    const oldRelease = path.basename(OLD_TARBALL, '.tar.gz');
    const backToOld = async (round: number) => {
      const pinned = anchors();
      const back = await root(`rollback-${round}`, ['bash', `${APP}/current/ops/vm/rollback-worker.sh`]);
      expect(back.status, back.out.slice(-3000)).toBe(0);
      expect(back.out).toContain('provisioning socket removed');
      expect(currentRelease()).toBe(oldRelease);
      expect(workerActive()).toBe(true);
      expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'Environment')).not.toContain('DREIDAS_LOCK_ROOT');
      expect(rootOut('bash', '-c', 'test -e /etc/systemd/system/meta-lister-profile-anchor.socket && echo present || echo gone')).toBe('gone');
      expect(anchors()).toEqual(pinned); // a rollback changes no anchor
      for (const id of accounts) await signedIn(id);
    };

    // Round 1: back to the old release, a fourth seller signs in there (the old worker makes no anchor), then forward
    // with rollback-worker.sh of the newer release (its "previous"): the lock branch anchors that profile before start.
    await backToOld(1);
    const deviceId = (JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json).device_id as string;
    const late = await admin('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: 'Seller 4', platform: 'testmarket', platform_base_url: tm.url, external_handle: SELLERS[3]!.username });
    accounts.push(late.account_id);
    await remoteSignIn(late.account_id, SELLERS[3]!);
    expect(anchors()[late.account_id]).toBe('missing');
    const forward1 = await root('roll-forward-1-with-rollback-script', ['bash', `${APP}/releases/${newRelease}/ops/vm/rollback-worker.sh`]);
    expect(forward1.status, forward1.out.slice(-3000)).toBe(0);
    expect(forward1.out).toContain(`CREATED ${profileAnchorName(`${DATA}/profiles/${late.account_id}`)}`);
    expect(forward1.out).toContain('preflight: ready');
    expect(currentRelease()).toBe(newRelease);
    expect(anchors()[late.account_id]).toMatch(/^\d+ root:root 644 regular file$/);
    for (const id of accounts) await signedIn(id);

    // Round 2: back again, then forward with install-worker.sh: every anchor is reused as it is.
    await backToOld(2);
    const pinned = anchors();
    const forward2 = await install('roll-forward-2', newDir, NEW_TARBALL);
    expect(forward2.status, forward2.out.slice(-3000)).toBe(0);
    for (const id of accounts) expect(forward2.out).toContain(`EXISTS ${profileAnchorName(`${DATA}/profiles/${id}`)}`);
    expect(currentRelease()).toBe(newRelease);
    expect(anchors()).toEqual(pinned);
    for (const id of accounts) await signedIn(id);
  });

  it('an upgrade that fails after the switch rolls itself back to the release that was running', { timeout: 1_200_000 }, async () => {
    // A copy of this release with one deliberate fault that only shows after the switch: a socket open to everyone.
    const newRelease = path.basename(NEW_TARBALL, '.tar.gz');
    const work = mkdtempSync(path.join(tmpdir(), 'rehearsal-broken-'));
    const tree = path.join(work, 'tree');
    expect(spawnSync('mkdir', [tree]).status).toBe(0);
    expect(spawnSync('tar', ['-xzf', NEW_TARBALL, '-C', tree]).status).toBe(0);
    const socketUnit = path.join(tree, 'ops/vm/meta-lister-profile-anchor.socket');
    writeFileSync(socketUnit, readFileSync(socketUnit, 'utf8').replace('SocketMode=0660', 'SocketMode=0666'));
    const name = `${newRelease}-brokencopy`;
    const tarball = path.join(work, `${name}.tar.gz`);
    expect(spawnSync('tar', ['-czf', tarball, '-C', tree, '.']).status).toBe(0);
    const sum = spawnSync('sha256sum', [`${name}.tar.gz`], { cwd: work, encoding: 'utf8' }).stdout;
    writeFileSync(`${tarball}.sha256`, sum);
    const pinned = anchors();

    const failed = await install('upgrade-fails-after-switch', newDir, tarball);
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain('the provisioning socket has the wrong owner or mode');
    expect(failed.out).toContain(`Rolled back to ${newRelease}`);
    expect(currentRelease()).toBe(newRelease);
    expect(workerActive()).toBe(true);
    expect(rootOut('stat', '-c', '%U:%G %a', '/run/meta-lister-profile-anchor.sock')).toBe('root:meta-lister-worker 660');
    expect(anchors()).toEqual(pinned);
    for (const id of accounts) await signedIn(id);
  });

  it('an unsafe lock root stops an upgrade before anything is switched, and the running worker keeps working', { timeout: 1_200_000 }, async () => {
    const release = currentRelease();
    await root('loosen-lock-root', ['chmod', '0775', LOCKS]);
    try {
      const refused = await install('upgrade-refused', newDir, NEW_TARBALL);
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain('must be root:root with mode 0755');
      expect(currentRelease()).toBe(release);
      expect(workerActive()).toBe(true);
    } finally {
      await root('restore-lock-root', ['chmod', '0755', LOCKS]);
    }
    for (const id of accounts) await signedIn(id);
  });
  it('a reinstall that meets a look-alike profile stops before the switch and starts the worker it had stopped', { timeout: 1_200_000 }, async () => {
    // An account-id entry that is a symlink, not a profile (what a compromised worker could plant).
    const bogus = `${DATA}/profiles/acc_lookalike1`;
    await root('plant-lookalike', ['ln', '-s', '/etc', bogus]);
    try {
      const release = currentRelease();
      const refused = await install('reinstall-refused-lookalike', newDir, NEW_TARBALL);
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain('is the release running now: stopping the worker to install it again');
      expect(refused.out).toMatch(/FAILED acc_lookalike1: .*not a plain directory/);
      expect(refused.out).toContain('nothing was switched');
      expect(currentRelease()).toBe(release);
      await waitFor('worker active again', async () => workerActive(), 60_000);
      expect(rootOut('readlink', bogus)).toBe('/etc'); // left exactly as it was
      // The restarted worker names, at start-up, the entry it cannot use (it logs that a moment after systemd starts it).
      await waitFor('the start-up anchor report', async () =>
        /profile has no usable lock anchor[^\n]*acc_lookalike1/.test(rootOut('journalctl', '--no-pager', '-o', 'cat', '-u', 'meta-lister-worker.service')), 60_000);
      for (const id of accounts) await signedIn(id);
    } finally {
      await root('remove-lookalike', ['rm', '-f', bogus]);
    }
  });

  // ---- rel-6: the headed variant (docs/ops/HEADED_WORKER.md). Required here: a missing Xvfb FAILS, it never skips. ----
  it('headed: with 10-headed.conf the install asserts xvfb and passes the headed self-check; SYNC_INBOX runs headed on profiles made headless', { timeout: 1_200_000 }, async () => {
    const gate = headedGate();
    process.stdout.write(`HEADED TESTS: required=true (VM rehearsal${gate.requiredBy ? `, ${gate.requiredBy}` : ''})\n`);
    if (gate.xvfbVersion) process.stdout.write(`Xvfb -version: ${gate.xvfbVersion}\n`);
    expect(gate.impossible, 'HEADED TESTS are required in the VM rehearsal but impossible here').toBeNull();
    const shipped = `${APP}/current/ops/vm/meta-lister-worker.service.d/10-headed.conf`;
    expect((await root('headed-dropin-dir', ['install', '-d', '-m', '0755', HEADED_DROPIN_DIR])).status).toBe(0);
    expect((await root('headed-dropin-install', ['install', '-m', '0644', shipped, HEADED_DROPIN])).status).toBe(0);
    const since = epochNow();
    const installed = await install('headed-reinstall', newDir, NEW_TARBALL);
    expect(installed.status, installed.out.slice(-4000)).toBe(0);
    expect(installed.out).toMatch(/xvfb installed, Xvfb at \/\S+, [1-9]\d* font\(s\)/);
    expect(installed.out).toMatch(/headed self-check passed: display :\d+, \/\S+\/chrome-linux64\/chrome, no --headless, no CDP port/);
    expect(workerActive()).toBe(true);
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'DropInPaths', '--value')).toContain(HEADED_DROPIN);
    // The environment the running worker really has: the drop-in won over the base unit's META_LISTER_HEADLESS=true.
    const environ = rootOut('bash', '-c', "tr '\\0' '\\n' < /proc/$(systemctl show -p MainPID --value meta-lister-worker.service)/environ | grep -E '^META_LISTER_(BROWSER_MODE|HEADLESS)=' | sort");
    expect(environ.split('\n')).toEqual(['META_LISTER_BROWSER_MODE=headed', 'META_LISTER_HEADLESS=false']);
    for (const id of accounts) await signedIn(id); // every one of these profiles was created by a headless browser
    const journal = workerJournalSince(since);
    expect(journal).not.toContain('Refusing to start');
    expect(journal).not.toContain('headed browser identity unproven');
    const records = identities(journal);
    for (const id of accounts) expectHeadedIdentity(records, id);
    evidence.record('headed.sync-inbox', { accounts, identities: records.length });
  });

  it('headed: a new salesperson signs in remotely through the viewer while the worker is headed (pictures, READY, then VERIFIED)', { timeout: 900_000 }, async () => {
    const deviceId = (JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json).device_id as string;
    const account = await admin('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: 'Seller 5 (headed)', platform: 'testmarket', platform_base_url: tm.url, external_handle: SELLERS[4]!.username });
    accounts.push(account.account_id);
    const since = epochNow();
    const frames = await remoteSignIn(account.account_id, SELLERS[4]!, { minFrames: 1 });
    expect(frames).toBeGreaterThan(0);
    expect(anchors()[account.account_id]).toMatch(/^\d+ root:root 644 regular file$/);
    await signedIn(account.account_id);
    expectHeadedIdentity(identities(workerJournalSince(since)), account.account_id);
    evidence.record('headed.remote-sign-in', { account_id: account.account_id, frames });
  });

  it('headed rollback: an empty META_LISTER_HEADLESS= stops the worker once (exit 2, no restart loop); without the drop-in it launches headless again', { timeout: 1_200_000 }, async () => {
    // The pitfall HEADED_WORKER.md names, on the real unit: BROWSER_MODE_CONFLICT, exit 2, RestartPreventExitStatus=2.
    const broken = '[Service]\nEnvironment=META_LISTER_BROWSER_MODE=headed\nEnvironment=META_LISTER_HEADLESS=\n';
    expect((await root('headed-dropin-empty-headless', ['tee', HEADED_DROPIN], broken)).status).toBe(0);
    const sinceBroken = epochNow();
    await root('headed-broken-reload', ['systemctl', 'daemon-reload']);
    await root('headed-broken-restart', ['systemctl', 'restart', 'meta-lister-worker.service']);
    await waitFor('the worker to refuse to start', async () => /Refusing to start: BROWSER_MODE_CONFLICT/.test(workerJournalSince(sinceBroken)), 60_000);
    await sleep(15_000); // longer than RestartSec: a restart loop would show here
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'ExecMainStatus', '--value')).toBe('2');
    expect(workerActive()).toBe(false);
    expect(workerJournalSince(sinceBroken).match(/Refusing to start: BROWSER_MODE_CONFLICT/g)?.length).toBe(1);

    // The rollback exactly as HEADED_WORKER.md section 3 writes it.
    expect((await root('headed-dropin-remove', ['rm', HEADED_DROPIN])).status).toBe(0);
    const since = epochNow();
    expect((await root('headed-rollback', ['bash', '-c', 'systemctl daemon-reload && systemctl restart meta-lister-worker'])).status).toBe(0);
    await waitFor('worker active again', async () => workerActive(), 60_000);
    for (const id of accounts) await signedIn(id); // including the profile a headed browser created
    const journal = workerJournalSince(since);
    expect(journal).not.toContain('Refusing to start');
    expect(journal).not.toContain('headed browser identity');
    const xvfb = spawnSync('sudo', ['-n', 'pgrep', '-u', 'meta-lister-worker', 'Xvfb'], { encoding: 'utf8' });
    expect([xvfb.status, xvfb.stdout.trim()], 'no Xvfb as the worker user after the rollback').toEqual([1, '']);
    const environ = rootOut('bash', '-c', "tr '\\0' '\\n' < /proc/$(systemctl show -p MainPID --value meta-lister-worker.service)/environ | grep -E '^META_LISTER_(BROWSER_MODE|HEADLESS)=' | sort");
    expect(environ).toBe('META_LISTER_HEADLESS=true');
    evidence.record('headed.rollback', { accounts });
  });

  it('pairing again with this release pins the new device trust and passes both preflights', { timeout: 600_000 }, async () => {
    // Last: a re-pairing makes a new device, so the accounts above stay with the old one (RESCUE.md 'Pair again').
    await root('stop-for-repair', ['systemctl', 'stop', 'meta-lister-worker.service']);
    await root('identity-aside', ['mv', `${DATA}/identity.json`, `${DATA}/identity.json.before-repair`]);
    const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'rehearsal-box-2' });
    const paired = await root('pair-new', ['bash', `${APP}/current/ops/vm/pair-worker.sh`, '--cloud', server.url, '--code', code, '--name', 'rehearsal-box-2']);
    expect(paired.status, paired.out.slice(-3000)).toBe(0);
    expect(paired.out).toContain('device trust pinned');
    expect(paired.out).toContain('profile lock provisioning: ready');
    expect(paired.out).toContain('preflight: ready');
    const identity = JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json;
    const trust = JSON.parse(rootOut('cat', '/etc/meta-lister/device-trust.json')) as Json;
    expect(trust.device_id).toBe(identity.device_id);
    expect(trust.cloud_signing_public_key_pem).toBe(identity.cloud_signing_public_key_pem);
    expect(workerActive()).toBe(true);
  });
});


/*
 * REHEARSAL (GitHub runner), rel-3: compatibility, pilot TLS and the real-docker cloud upgrade.
 *
 * Block 2 wipes the box and runs the 6f6b6ea release's OWN compiled cloud (from the old tarball's dist) as a separate
 * process over HTTPS with a pilot CA made by scripts/pilot-ca.sh. The worker trusts that CA only through the unit
 * drop-in from scripts/pilot-vm-trust.sh. This branch's worker is installed over the 6f6b6ea worker against that cloud:
 * the sellers already signed in keep verifying, and a NEW sign-in fails closed because the old cloud sends no profile
 * grant. Once the same address serves this branch's cloud on the same data, the new sign-in works. The drop-in and the
 * CA are checked after install, upgrade, rollback and roll-forward.
 *
 * Block 3 sets up the pilot cloud in real docker the way deploy.sh leaves it. deploy.sh is taken from 5aaf233 (the
 * script the pilot machine ran) and builds the 6f6b6ea source. The block seeds the cloud like seed.sh, then upgrades it
 * with this branch's upgrade-cloud.sh three times over: a deliberately broken copy first (it rolls itself back), then
 * this branch (migrations applied, data kept, testmarket untouched), then rollback-cloud.sh. testmarket only.
 */

const PILOT_CA_DEST = '/etc/meta-lister/pilot-ca.crt';
const DROP_IN = '/etc/systemd/system/meta-lister-worker.service.d/pilot-ca.conf';
const DROP_IN_TEXT = `[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=${PILOT_CA_DEST}`;
const NEW_MIGRATIONS = ['0010_inventory', '0011_inventory_sync', '0012_listing_plans', '0013_pairing_code_id', '0020_ghl'];
const LABEL = 'REHEARSAL (GitHub runner)';

describe.runIf(enabled)("REHEARSAL (GitHub runner): this branch's worker against the 6f6b6ea cloud, over HTTPS with the pilot CA (testmarket only)", () => {
  const PORT = 18443;
  const PLATFORM = { email: 'rehearsal.platform@dreidas.test', password: 'rehearsal-platform-pass-1' };
  const DEALER = { email: 'rehearsal.dealer@dreidas.test', password: 'rehearsal-dealer-pass-1' };
  let tm2: TestmarketServer | undefined;
  let cloudData: string;
  let tlsDir: string;
  let ca: string;
  let caFile: string;
  let cloud: CloudProcess | undefined;
  let api: CloudApi;
  let dealershipId: string;
  let deviceId: string;
  let lateAccount: string;

  const startCloud = async (which: 'old' | 'new', bootstrap: boolean): Promise<CloudProcess> => {
    const env: Record<string, string> = {
      CLOUD_DATA_DIR: cloudData,
      CLOUD_HOST: '127.0.0.1',
      CLOUD_PORT: String(PORT),
      CLOUD_TLS_CERT_FILE: path.join(tlsDir, 'server.crt'),
      CLOUD_TLS_KEY_FILE: path.join(tlsDir, 'server.key'),
    };
    if (bootstrap) Object.assign(env, { BOOTSTRAP_ADMIN_EMAIL: PLATFORM.email, BOOTSTRAP_ADMIN_PASSWORD: PLATFORM.password });
    const started = await startCloudProcess(which === 'old' ? oldDir : newDir, env, path.join(evidence.dir, `cloud-${which}.log`));
    evidence.record(`cloud.${which}.listening`, { label: LABEL, url: started.url, tls: started.listening.tls, migrations_applied: started.listening.migrations_applied });
    return started;
  };

  /** A job that runs only signed in, over TLS: VERIFIED at attempt 1. */
  const tlsSignedIn = async (accountId: string): Promise<void> => {
    const r = await api.json('POST', `/v1/admin/accounts/${accountId}/sync-inbox`);
    const jobId = (r.job?.job_id ?? r.job_id) as string;
    const job = await waitFor(`inbox check ${jobId} over TLS`, async () => {
      const j = await api.json('GET', `/v1/admin/jobs/${jobId}`);
      if (['FAILED', 'UNKNOWN', 'CANCELLED'].includes(j.state)) throw new Error(`inbox check of ${accountId} ended ${j.state} (${j.failure_reason})`);
      return j.state === 'VERIFIED' ? j : null;
    }, 180_000);
    expect(job.attempt_no, accountId).toBe(1);
    evidence.record('tls.signed-in', { label: LABEL, account_id: accountId, job_id: jobId, step });
  };

  /** The pilot CA drop-in and the CA file, as root and systemd see them. */
  const expectTrust = (when: string): void => {
    expect(rootOut('cat', DROP_IN), `drop-in ${when}`).toBe(DROP_IN_TEXT);
    expect(rootOut('cat', PILOT_CA_DEST), `CA ${when}`).toBe(ca.trim());
    expect(rootOut('stat', '-c', '%U %a', PILOT_CA_DEST), `CA owner ${when}`).toBe('root 644');
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'Environment'), `unit env ${when}`).toContain(`NODE_EXTRA_CA_CERTS=${PILOT_CA_DEST}`);
    expect(rootOut('systemctl', 'show', 'meta-lister-worker.service', '-p', 'DropInPaths'), `drop-in paths ${when}`).toContain(DROP_IN);
    evidence.record('tls.trust', { label: LABEL, when, drop_in: DROP_IN, release: currentRelease() });
  };

  const startSignIn = async (accountId: string): Promise<void> => {
    const page = await api.page(`/admin/accounts/${accountId}/enroll`);
    expect(page.status, page.body.slice(0, 300)).toBe(200);
    const start = await api.form(`/admin/accounts/${accountId}/enroll`, { csrf: csrfOf(page.body) });
    expect(start.status, start.body.slice(0, 300)).toBe(303);
  };

  /** The owner's remote sign-in: the dashboard over HTTPS and the viewer over wss, both with the pilot CA. */
  const remoteSignInTls = async (accountId: string, seller: { username: string; password: string }): Promise<void> => {
    await startSignIn(accountId);
    const open = await api.page(`/admin/accounts/${accountId}/enroll`);
    const enrollmentId = enrollmentIdOf(open.body);
    expect(enrollmentId, 'an open sign-in on the enroll page').toBeTruthy();
    const ticket = await api.form(`/admin/enrollments/${enrollmentId}/ticket`, { csrf: csrfOf(open.body) });
    expect(ticket.status, ticket.body.slice(0, 300)).toBe(200);
    const viewer = await api.openViewer(enrollmentId!, (JSON.parse(ticket.body) as Json).ticket as string);
    try {
      await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 120_000);
      const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 60_000);
      const browser = await chromium.launch({ headless: true });
      let spot: { x: number; y: number };
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        await page.goto(`${tm2!.url}/login`);
        const box = (await page.locator('input[name=username]').boundingBox())!;
        spot = { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
      } finally {
        await browser.close();
      }
      viewer.click(spot.x, spot.y);
      viewer.type(seller.username);
      viewer.press('Tab');
      viewer.type(seller.password);
      viewer.press('Enter');
      await viewer.waitFor((m) => m.type === 'page' && m.loads > shown.loads, 60_000);
      viewer.send({ type: 'finish' });
      expect(await viewer.waitFor((m) => m.type === 'ended', 60_000)).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    } finally {
      await viewer.close();
    }
  };

  beforeAll(async () => {
    expect(OLD_TARBALL && NEW_TARBALL, 'REHEARSAL_OLD_TARBALL and REHEARSAL_NEW_TARBALL').toBeTruthy();
    expect(oldDir && newDir, 'the releases extracted by the first block').toBeTruthy();
    evidence = new Evidence('vm-rehearsal-compat-tls');
    step = 0;
    accounts.length = 0;
    // Wipe the box (block 1 left a paired worker). Node and the downloaded Chromium are kept: they are not part of what
    // is compared, and downloading them again only costs time.
    const wiped = await root('wipe-box', ['bash', '-c', [
      'systemctl stop meta-lister-worker.service meta-lister-profile-anchor.socket 2>/dev/null || true',
      'systemctl disable meta-lister-worker.service meta-lister-profile-anchor.socket 2>/dev/null || true',
      `rm -rf ${APP}/releases ${APP}/current ${APP}/previous ${DATA} ${LOCKS} /etc/meta-lister`,
      'rm -rf /etc/systemd/system/meta-lister-worker.service /etc/systemd/system/meta-lister-worker.service.d',
      'rm -f /etc/systemd/system/meta-lister-profile-anchor.socket /etc/systemd/system/meta-lister-profile-anchor@.service /run/meta-lister-profile-anchor.sock',
      // The inventory agent's unit, if block 1's release carried the agent (its worker drop-in went with the folder above).
      'systemctl disable --now meta-lister-inventory.service 2>/dev/null || true',
      'rm -rf /etc/systemd/system/meta-lister-inventory.service /etc/meta-lister-inventory /var/lib/meta-lister-inventory',
      'systemctl daemon-reload',
      'systemctl reset-failed 2>/dev/null || true',
    ].join('\n')]);
    expect(wiped.status, wiped.out).toBe(0);
    evidence.record('wipe', { label: LABEL, kept: ['/opt/node', `${APP}/ms-playwright`, 'the meta-lister-worker user'] });
    // Each release's own cloud runs from its tarball: production dependencies only, no install scripts.
    for (const [label, dir] of [['npm-ci-old', oldDir], ['npm-ci-new', newDir]] as const) {
      const ci = await run(label, 'bash', ['-c', `cd '${dir}' && npm ci --omit=dev --ignore-scripts --no-audit --no-fund`]);
      expect(ci.status, ci.out.slice(-2000)).toBe(0);
    }
    const work = mkdtempSync(path.join(tmpdir(), 'rehearsal-tls-'));
    cloudData = path.join(work, 'cloud-data');
    tlsDir = path.join(work, 'tls');
    const made = await run('pilot-ca', 'bash', [path.resolve('scripts/pilot-ca.sh'), tlsDir, '127.0.0.1']);
    expect(made.status, made.out).toBe(0);
    caFile = path.join(tlsDir, 'ca.crt');
    ca = readFileSync(caFile, 'utf8');
    const constraints = await run('pilot-ca-constraints', 'openssl', ['x509', '-in', caFile, '-noout', '-ext', 'nameConstraints']);
    expect(constraints.out, 'a name-constrained pilot CA').toContain('Permitted');
    tm2 = await createTestmarketServer({ controlToken: 'rehearsal-control-not-secret' });
    for (const seller of SELLERS) tm2.store.createUser(seller);
    cloud = await startCloud('old', true);
    expect(cloud.url).toBe(`https://127.0.0.1:${PORT}`);
    const platform = new CloudApi(cloud.url, ca);
    expect(await platform.login(PLATFORM.email, PLATFORM.password)).toBe(200);
    const tenant = await platform.json('POST', '/v1/admin/tenants', { name: 'Rehearsal Motors (TEST)' });
    const dealership = await platform.json('POST', '/v1/admin/dealerships', { tenant_id: tenant.tenant_id, name: 'Rehearsal Lot (TEST)' });
    dealershipId = dealership.dealership_id;
    await platform.json('POST', '/v1/admin/staff', { tenant_id: tenant.tenant_id, email: DEALER.email, role: 'tenant_admin', password: DEALER.password });
    api = new CloudApi(cloud.url, ca);
    expect(await api.login(DEALER.email, DEALER.password)).toBe(200);
    evidence.record('setup', { label: LABEL, old: path.basename(OLD_TARBALL), new: path.basename(NEW_TARBALL), cloud: cloud.url, testmarket: tm2.url, tenant_id: tenant.tenant_id, dealership_id: dealershipId });
  }, 900_000);

  afterAll(async () => {
    if (evidence) {
      await run('journal-worker', 'sudo', ['-n', 'journalctl', '--no-pager', '-o', 'short-iso', '-u', 'meta-lister-worker.service']);
      await run('journal-provisioning', 'sudo', ['-n', 'journalctl', '--no-pager', '-o', 'short-iso', '-u', 'meta-lister-profile-anchor@*', '-u', 'meta-lister-profile-anchor.socket']);
      evidence.writeSummary([
        `${LABEL}: 6f6b6ea cloud over HTTPS (pilot CA) -> 6f6b6ea worker paired through the drop-in -> this worker installed over it -> existing sellers VERIFIED, new sign-in PROFILE_LOCK_UNAVAILABLE -> this cloud on the same address and data -> new sign-in works -> rollback and roll-forward keep the trust.`,
      ]);
    }
    spawnSync('sudo', ['-n', 'systemctl', 'stop', 'meta-lister-worker.service']);
    spawnSync('sudo', ['-n', 'systemctl', 'disable', 'meta-lister-worker.service']);
    await cloud?.stop();
    await tm2?.close();
  });

  it('pilot TLS: the 6f6b6ea worker trusts the pilot CA only through the drop-in, pairs over HTTPS and signs in two TEST sellers', { timeout: 1_200_000 }, async () => {
    const installed = await install('tls-install-old', oldDir, OLD_TARBALL);
    expect(installed.status, installed.out.slice(-3000)).toBe(0);
    expect(currentRelease()).toBe(path.basename(OLD_TARBALL, '.tar.gz'));
    const trusted = await root('pilot-vm-trust', ['bash', path.resolve('scripts/pilot-vm-trust.sh'), caFile, cloud!.url]);
    expect(trusted.status, trusted.out).toBe(0);
    expect(trusted.out).toContain(`meta-lister-worker.service will start with NODE_EXTRA_CA_CERTS=${PILOT_CA_DEST}`);
    expect(trusted.out).toContain('cloud health: HTTP 200');
    // Without the CA the same address is refused: the trust comes from the pilot CA, not from a skipped check.
    const untrusted = await run('healthz-without-ca', 'curl', ['-sS', '--max-time', '10', `${cloud!.url}/healthz`]);
    expect(untrusted.status).not.toBe(0);
    const { code } = await api.json('POST', '/v1/admin/pairing-codes', { dealership_id: dealershipId, device_name: 'rehearsal-tls-box' });
    const paired = await root('tls-pair-old', ['bash', `${APP}/current/ops/vm/pair-worker.sh`, '--cloud', cloud!.url, '--code', code, '--name', 'rehearsal-tls-box']);
    expect(paired.status, paired.out.slice(-3000)).toBe(0);
    expectTrust('after the install and pairing of 6f6b6ea');
    deviceId = (JSON.parse(rootOut('cat', `${DATA}/identity.json`)) as Json).device_id as string;
    for (const [i, seller] of SELLERS.slice(0, 2).entries()) {
      const account = await api.json('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: `TLS Seller ${i + 1}`, platform: 'testmarket', platform_base_url: tm2!.url, external_handle: seller.username });
      accounts.push(account.account_id);
    }
    await remoteSignInTls(accounts[0]!, SELLERS[0]!);
    const fixture = await root('tls-fixture-signin-old', ['bash', `${APP}/current/ops/testing/enroll-test-account.sh`, '--account', accounts[1]!, '--base-url', tm2!.url, '--username', SELLERS[1]!.username], `${SELLERS[1]!.password}\n`);
    expect(fixture.status, fixture.out.slice(-2000)).toBe(0);
    await api.json('POST', `/v1/admin/accounts/${accounts[1]}/ready`);
    for (const id of accounts) await tlsSignedIn(id);
    evidence.record('tls.old.ready', { label: LABEL, release: currentRelease(), accounts, facts: profileFacts() });
  });

  it("compat: this branch's worker installed over the 6f6b6ea worker, still on the 6f6b6ea cloud: trust kept, both sellers VERIFIED", { timeout: 1_200_000 }, async () => {
    const before = profileFacts();
    const upgraded = await install('tls-upgrade-to-new', newDir, NEW_TARBALL);
    expect(upgraded.status, upgraded.out.slice(-4000)).toBe(0);
    for (const id of accounts) expect(upgraded.out).toContain(`CREATED ${profileAnchorName(`${DATA}/profiles/${id}`)} for ${DATA}/profiles/${id}`);
    expect(upgraded.out).toContain('device trust pinned');
    expect(upgraded.out).toContain('preflight: ready');
    expect(currentRelease()).toBe(path.basename(NEW_TARBALL, '.tar.gz'));
    for (const a of Object.values(anchors())) expect(a).toMatch(/^\d+ root:root 644 regular (empty )?file$/);
    expect(profileFacts()).toEqual(before);
    expectTrust('after the upgrade to this branch');
    expect(workerActive()).toBe(true);
    for (const id of accounts) await tlsSignedIn(id);
    evidence.record('compat.upgrade.done', { label: LABEL, cloud: '6f6b6ea', anchors: anchors() });
  });

  it('compat: a NEW sign-in on the 6f6b6ea cloud fails closed (PROFILE_LOCK_UNAVAILABLE): no profile folder, no anchor', { timeout: 600_000 }, async () => {
    const account = await api.json('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: 'TLS Seller 3', platform: 'testmarket', platform_base_url: tm2!.url, external_handle: SELLERS[2]!.username });
    lateAccount = account.account_id as string;
    const profile = `${DATA}/profiles/${lateAccount}`;
    const anchor = `${LOCKS}/${profileAnchorName(profile)}`;
    await startSignIn(lateAccount);
    const line = await waitFor('the worker refusing the sign-in', async () =>
      rootOut('journalctl', '--no-pager', '-o', 'cat', '-u', 'meta-lister-worker.service')
        .split('\n')
        .find((l) => l.includes('sign-in session could not run') && l.includes('PROFILE_LOCK_UNAVAILABLE')), 180_000);
    const page = await waitFor('the enroll page to show the sign-in ended', async () => {
      const p = await api.page(`/admin/accounts/${lateAccount}/enroll`);
      return enrollmentIdOf(p.body) === null && p.body.includes('The last sign-in') ? p.body : null;
    }, 120_000);
    expect(rootOut('bash', '-c', `test -e '${profile}' && echo present || echo absent`), 'profile folder').toBe('absent');
    expect(rootOut('bash', '-c', `test -e '${anchor}' && echo present || echo absent`), 'anchor').toBe('absent');
    const listed = ((await api.json('GET', '/v1/admin/accounts')) as Json[]).find((a) => a.account_id === lateAccount);
    expect(listed.status).not.toBe('ENROLLING');
    expect(listed.status).not.toBe('READY');
    expect(workerActive()).toBe(true);
    for (const id of accounts) await tlsSignedIn(id); // the refusal touched nobody else
    evidence.record('compat.new-signin.refused', {
      label: LABEL,
      cloud: '6f6b6ea',
      account_id: lateAccount,
      account_status: listed.status,
      journal: line,
      page_says: /The last sign-in[^<]*/.exec(page)?.[0],
      profile: 'absent',
      anchor: 'absent',
    });
  });

  it("compat: the same worker pointed at this branch's cloud (same address and data): the new sign-in works and gets its anchor", { timeout: 900_000 }, async () => {
    await cloud!.stop();
    cloud = await startCloud('new', false);
    expect(cloud.url).toBe(`https://127.0.0.1:${PORT}`);
    const applied = cloud.listening.migrations_applied as string[];
    expect(applied).toEqual(expect.arrayContaining(NEW_MIGRATIONS));
    expect(applied).not.toContain('0001_init');
    expect(applied).not.toContain('0002_enrollment');
    api.baseUrl = cloud.url;
    expect(await api.login(DEALER.email, DEALER.password)).toBe(200);
    for (const id of accounts) await tlsSignedIn(id); // the worker reconnected to the new cloud on its own
    await remoteSignInTls(lateAccount, SELLERS[2]!);
    accounts.push(lateAccount);
    expect(anchors()[lateAccount]).toMatch(/^\d+ root:root 644 regular (empty )?file$/);
    for (const id of accounts) await tlsSignedIn(id);
    expectTrust('after the cloud moved to this branch');
    evidence.record('compat.new-cloud.signin', { label: LABEL, migrations_applied: applied, account_id: lateAccount, anchors: anchors() });
  });

  it('pilot TLS: the drop-in and the CA survive a rollback and a roll-forward, and jobs keep verifying over TLS', { timeout: 1_800_000 }, async () => {
    const oldRelease = path.basename(OLD_TARBALL, '.tar.gz');
    const newRelease = path.basename(NEW_TARBALL, '.tar.gz');
    const back = await root('tls-rollback', ['bash', `${APP}/current/ops/vm/rollback-worker.sh`]);
    expect(back.status, back.out.slice(-3000)).toBe(0);
    expect(currentRelease()).toBe(oldRelease);
    expect(workerActive()).toBe(true);
    expectTrust('after the rollback to 6f6b6ea');
    for (const id of accounts) await tlsSignedIn(id);
    const forward = await install('tls-roll-forward', newDir, NEW_TARBALL);
    expect(forward.status, forward.out.slice(-3000)).toBe(0);
    expect(currentRelease()).toBe(newRelease);
    expect(workerActive()).toBe(true);
    expectTrust('after the roll-forward to this branch');
    for (const id of accounts) await tlsSignedIn(id);
  });
});

describe.runIf(enabled)("REHEARSAL (GitHub runner): the pilot cloud in real docker, upgraded with this branch's upgrade-cloud.sh (testmarket only)", () => {
  const OLD_SRC_COMMIT = '6f6b6ea';
  const DEPLOY_SCRIPT_COMMIT = '5aaf233'; // ops/pilot-linux/ does not exist at 6f6b6ea; this is the deploy.sh the pilot machine ran
  const BROKEN_COMMIT = 'bad0c0de'; // a made-up commit id for the deliberately broken copy
  const AFTER = { email: 'rehearsal.after-upgrade@dreidas.test', password: 'rehearsal-after-pass-1' };
  let ip: string;
  let pilotApi: string;
  let tmUrl: string;
  let pilotCa: string;
  let headSha: string;
  let tenantId: string;
  let dealerId: string;
  let tmCookie: string;
  let tmBefore: string;
  let goodUpgradeId: string;

  const git = (...args: string[]): string => {
    const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout;
  };
  /** `git archive <commit>` into a fresh folder under the pilot folder. */
  const archive = async (label: string, commit: string, rel: string): Promise<void> => {
    const r = await run(label, 'bash', ['-c', `set -euo pipefail; rm -rf '${PILOT}/${rel}'; mkdir -p '${PILOT}/${rel}'; git archive '${commit}' | tar -x -C '${PILOT}/${rel}'`]);
    expect(r.status, r.out).toBe(0);
  };
  const loginStatus = (email: string, password: string): Promise<number> => new CloudApi(pilotApi, pilotCa).login(email, password);
  const login = async (email: string, password: string): Promise<CloudApi> => {
    const a = new CloudApi(pilotApi, pilotCa);
    const status = await a.login(email, password);
    if (status !== 200) throw new Error(`login ${email} -> ${status}`);
    return a;
  };
  /** The seeded tenant and dealership are still there: the tenant admin logs in to the seeded tenant and gets a code. */
  const expectSeedKept = async (when: string): Promise<void> => {
    const dealer = await login(secret('PILOT_TENANT_ADMIN_EMAIL'), secret('PILOT_TENANT_ADMIN_PASSWORD'));
    expect(dealer.tenantId, when).toBe(tenantId);
    const { code } = await dealer.json('POST', '/v1/admin/pairing-codes', { dealership_id: dealerId, device_name: 'rehearsal-check' });
    expect(code, when).toBeTruthy();
  };
  const expectTestmarketUntouched = async (when: string): Promise<void> => {
    expect(testmarketState(), `testmarket id and start time ${when}`).toBe(tmBefore);
    expect(await testmarketMine(tmUrl, tmCookie), `testmarket cookie ${when}`).toBe(200);
  };

  beforeAll(async () => {
    evidence = new Evidence('vm-rehearsal-docker-cloud');
    step = 0;
    expect(spawnSync('docker', ['version'], { encoding: 'utf8' }).status, 'docker on the runner').toBe(0);
    const cron = ensureCrontab(path.join(tmpdir(), 'rehearsal-bin'));
    headSha = git('rev-parse', 'HEAD').trim();
    ip = lanIp();
    pilotApi = `https://${ip}:8443`;
    tmUrl = `http://${ip}:4100`;
    // A pilot folder from nothing on this throwaway runner.
    spawnSync('bash', ['-c', `docker rm -f ${CLOUD} ${TESTMARKET} >/dev/null 2>&1; rm -rf '${PILOT}'`]);
    await archive('src-6f6b6ea', OLD_SRC_COMMIT, 'src');
    writeFileSync(path.join(PILOT, 'deploy.sh'), git('show', `${DEPLOY_SCRIPT_COMMIT}:ops/pilot-linux/deploy.sh`));
    writeFileSync(path.join(PILOT, 'seed.sh'), git('show', `${DEPLOY_SCRIPT_COMMIT}:ops/pilot-linux/seed.sh`));
    evidence.record('setup', { label: LABEL, lan_ip: ip, head: headSha, src: OLD_SRC_COMMIT, deploy_sh_from: DEPLOY_SCRIPT_COMMIT, crontab: cron });
  }, 300_000);

  afterAll(async () => {
    if (evidence) {
      await run('docker-ps', 'docker', ['ps', '-a', '--filter', 'name=meta-lister']);
      await run('docker-images', 'docker', ['images', 'meta-lister-pilot']);
      await run('upgrade-history', 'bash', ['-c', `cat '${PILOT}/upgrade-history.log' 2>/dev/null || true`]);
      await run('cloud-log', 'docker', ['logs', '--tail', '200', CLOUD]);
      evidence.writeSummary([
        `${LABEL}: deploy.sh (6f6b6ea source) -> seed -> testmarket login -> a broken upgrade rolls itself back -> upgrade to this branch (migrations, data kept, testmarket untouched) -> rollback-cloud.sh.`,
      ]);
    }
    spawnSync('bash', ['-c', `docker rm -f ${CLOUD} ${TESTMARKET} >/dev/null 2>&1 || true`]);
  });

  it('deploys the 6f6b6ea pilot cloud with its testmarket as a first install, seeds it and signs a TEST user in to testmarket', { timeout: 1_200_000 }, async () => {
    const deployed = await run('deploy-6f6b6ea', 'bash', [path.join(PILOT, 'deploy.sh'), OLD_SRC_COMMIT, ip], undefined, 1_200_000);
    expect(deployed.status, deployed.out.slice(-3000)).toBe(0);
    expect(deployed.out).toContain(`image meta-lister-pilot:${OLD_SRC_COMMIT} built`);
    expect(cloudImage()).toBe(`meta-lister-pilot:${OLD_SRC_COMMIT}`);
    pilotCa = readFileSync(path.join(PILOT, 'data/tls/ca.crt'), 'utf8');
    const seeded = await run('seed', 'bash', [path.join(PILOT, 'seed.sh')], undefined, 600_000);
    expect(seeded.status, seeded.out.slice(-3000)).toBe(0);
    tenantId = /Tenant\s+(ten_\S+)/.exec(seeded.out)?.[1] ?? '';
    dealerId = /Dealership\s+(dlr_\S+)/.exec(seeded.out)?.[1] ?? '';
    expect(tenantId, seeded.out).toMatch(/^ten_/);
    expect(dealerId, seeded.out).toMatch(/^dlr_/);
    await expectSeedKept('after the seed');
    tmCookie = await testmarketLogin(tmUrl, 'sam.seller', secret('PILOT_TESTMARKET_PASSWORD'));
    expect(await testmarketMine(tmUrl, tmCookie)).toBe(200);
    expect(await testmarketMine(tmUrl, 'tm_sid=not-a-session')).not.toBe(200);
    tmBefore = testmarketState();
    expect(tmBefore).toMatch(/^[0-9a-f]{64} \S+$/);
    evidence.record('deployed', { label: LABEL, image: cloudImage(), tenant_id: tenantId, dealership_id: dealerId, testmarket: tmBefore });
  });

  it('an upgrade whose cloud never answers healthz rolls itself back: old image, pre-upgrade data, testmarket untouched', { timeout: 1_200_000 }, async () => {
    const sha7 = headSha.slice(0, 7);
    await archive('src-this-branch', 'HEAD', `src-${sha7}`);
    // A copy of this branch with one deliberate fault: /healthz answers 503 and leaves a marker in the data folder.
    const brokenRel = `src-${BROKEN_COMMIT.slice(0, 7)}`;
    await archive('src-broken', 'HEAD', brokenRel);
    const serverTs = path.join(PILOT, brokenRel, 'src/cloud/server.ts');
    const original = readFileSync(serverTs, 'utf8');
    const healthz = "router.get('/healthz', ({ res }) => sendJson(res, 200, { ok: true }));";
    expect(original, 'the healthz route to break').toContain(healthz);
    const broken =
      "router.get('/healthz', ({ res }) => { void import('node:fs').then((fs) => fs.writeFileSync(`${process.env['CLOUD_DATA_DIR'] ?? '/data'}/rehearsal-broken-healthz`, 'REHEARSAL broken copy\\n')); sendJson(res, 503, { ok: false }); });";
    writeFileSync(serverTs, original.replace(healthz, broken));
    expect(readFileSync(serverTs, 'utf8')).toContain('rehearsal-broken-healthz');
    const script = path.join(PILOT, `src-${sha7}`, 'ops/pilot-linux/upgrade-cloud.sh');
    const failed = await run('upgrade-broken', 'bash', [script, BROKEN_COMMIT], undefined, 1_200_000);
    expect(failed.status, failed.out.slice(-4000)).toBe(1);
    expect(failed.out).toContain('upgrade failed at healthz');
    expect(failed.out).toContain(`rolled back: ${CLOUD} runs meta-lister-pilot:${OLD_SRC_COMMIT} again on the pre-upgrade backup`);
    expect(cloudImage()).toBe(`meta-lister-pilot:${OLD_SRC_COMMIT}`);
    expect(inspect('{{.State.Running}}', CLOUD)).toBe('true');
    expect(pilotFile('data/rehearsal-broken-healthz'), 'the marker is not in the restored data').toBe(false);
    const failedDirs = failedDataDirs();
    expect(failedDirs).toHaveLength(1);
    expect(pilotFile(`${failedDirs[0]}/rehearsal-broken-healthz`), 'the marker is kept in data.failed-*').toBe(true);
    await expectSeedKept('after the automatic rollback');
    await expectTestmarketUntouched('after the automatic rollback');
    evidence.record('broken-upgrade.rolled-back', { label: LABEL, image: cloudImage(), failed_data: failedDirs[0], testmarket: testmarketState() });
  });

  it('upgrades the cloud to this branch: new image, migrations applied, data kept, testmarket the same container and start time, the cookie still works', { timeout: 1_200_000 }, async () => {
    const sha7 = headSha.slice(0, 7);
    const script = path.join(PILOT, `src-${sha7}`, 'ops/pilot-linux/upgrade-cloud.sh');
    const upgraded = await run('upgrade-to-this-branch', 'bash', [script, headSha], undefined, 1_200_000);
    expect(upgraded.status, upgraded.out.slice(-4000)).toBe(0);
    expect(upgraded.out).toContain('idle: no job CLAIMED or SENDING, no sign-in open');
    expect(upgraded.out).toContain(`${TESTMARKET} untouched (same container, same start time)`);
    expect(cloudImage()).toBe(`meta-lister-pilot:${sha7}`);
    goodUpgradeId = /The pre-upgrade backup is backups\/(pre-upgrade-[A-Za-z0-9._-]+?);/.exec(upgraded.out)?.[1] ?? '';
    expect(goodUpgradeId, upgraded.out.slice(-2000)).toMatch(new RegExp(`^pre-upgrade-\\d{8}-\\d{6}-${OLD_SRC_COMMIT}-to-${sha7}$`));
    const applied = JSON.parse(/migrations applied: (\[[^\]]*\])/.exec(upgraded.out)?.[1] ?? '[]') as string[];
    // Applied now, so the failed attempt's migrations did not stay in data/: the rollback restored the pre-upgrade data.
    expect(applied).toEqual(expect.arrayContaining(NEW_MIGRATIONS));
    expect(applied).not.toContain('0001_init');
    expect(applied).not.toContain('0002_enrollment');
    await expectSeedKept('after the upgrade');
    await expectTestmarketUntouched('after the upgrade');
    const platform = await login(secret('PILOT_ADMIN_EMAIL'), secret('PILOT_ADMIN_PASSWORD'));
    await platform.json('POST', '/v1/admin/staff', { tenant_id: tenantId, email: AFTER.email, role: 'operator', password: AFTER.password });
    expect(await loginStatus(AFTER.email, AFTER.password)).toBe(200);
    evidence.record('upgraded', { label: LABEL, image: cloudImage(), migrations_applied: applied, backup: goodUpgradeId, testmarket: testmarketState() });
  });

  it('rollback-cloud.sh after the good upgrade: the 6f6b6ea image on the pre-upgrade data, testmarket untouched', { timeout: 900_000 }, async () => {
    const script = path.join(PILOT, `src-${headSha.slice(0, 7)}`, 'ops/pilot-linux/rollback-cloud.sh');
    const back = await run('rollback-cloud', 'bash', [script, '--to', goodUpgradeId, '--yes-replace-data'], undefined, 900_000);
    expect(back.status, back.out.slice(-4000)).toBe(0);
    expect(back.out).toContain(`rolled back: ${CLOUD} runs meta-lister-pilot:${OLD_SRC_COMMIT} on backups/${goodUpgradeId}`);
    expect(cloudImage()).toBe(`meta-lister-pilot:${OLD_SRC_COMMIT}`);
    expect(failedDataDirs()).toHaveLength(2);
    expect(await loginStatus(AFTER.email, AFTER.password), 'staff made after the upgrade is not in the pre-upgrade data').toBe(401);
    await expectSeedKept('after rollback-cloud.sh');
    await expectTestmarketUntouched('after rollback-cloud.sh');
    evidence.record('rolled-back', { label: LABEL, image: cloudImage(), backup: goodUpgradeId, testmarket: testmarketState() });
  });
});
