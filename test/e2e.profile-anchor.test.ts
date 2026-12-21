import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isProfileLocked, profileAnchorName } from '../src/infrastructure/runtime/profile_lock.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createLogger } from '../src/shared/log.js';
import { signB64 } from '../src/shared/crypto.js';
import { profileGrantText } from '../src/shared/signing.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { findProfileProcesses } from '../src/infrastructure/runtime/process_reconciliation.js';
import { askAnchorHelper } from '../src/worker/profile_anchor.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { fixtureSignIn } from './helpers/enroll.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { requirePrivilegedOrSkip, sudo } from './helpers/lock-root.js';
import { killTree, sleep } from './helpers/stack.js';

/**
 * Cycle 1 deployment, end to end under real systemd (Linux, passwordless sudo, systemd as PID 1: GitHub's runners).
 * The shipped units ops/vm/meta-lister-profile-anchor.{socket,@service} are installed as runtime units with only the
 * paths, the unit names and the socket group swapped for this run; root's provisioning tool runs from a root-owned copy
 * of the compiled release code; the worker is the real worker process on the kernel profile guard. testmarket only.
 *
 * Proves: (1) enrollment of a new account gets the correct protected anchor from root; (2) its browser runs inside a
 * confirmed exclusive lease; (3) its session survives a worker restart; (4) a second worker cannot take the active
 * profile; (5) simultaneous provisioning cannot replace the held anchor; (6) unsafe permissions and symlinks fail closed;
 * (7) missing provisioning fails with an actionable error and nothing created; (8) an account enrolled before this
 * release keeps its profile data and login state after the upgrade step anchored it.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const onLinux = process.platform === 'linux';
/**
 * Only on a throwaway CI runner (or with DREIDAS_SYSTEMD_TESTS=1 on a machine set aside for it): this test installs
 * runtime systemd units with sudo, which must never happen on a real box such as the G10 VM, which also has sudo.
 */
function systemdUsable(): boolean {
  if (process.env['GITHUB_ACTIONS'] !== 'true' && process.env['DREIDAS_SYSTEMD_TESTS'] !== '1') return false;
  if (!onLinux || !requirePrivilegedOrSkip()) return false;
  if (!existsSync('/run/systemd/system')) return false;
  return spawnSync('sudo', ['-n', 'systemctl', 'is-system-running'], { encoding: 'utf8' }).stdout.trim() !== 'offline';
}
const usable = systemdUsable();
if (!usable && onLinux && process.env['DREIDAS_REQUIRE_SYSTEMD_TESTS'] === '1') {
  throw new Error('the systemd provisioning test is required here (DREIDAS_REQUIRE_SYSTEMD_TESTS=1) but systemd or sudo is not usable');
}

const CONTROL_TOKEN = 'e2e-anchor-control-token-not-secret';
const TAG = randomBytes(5).toString('hex');
const UNIT = `mlpa-${TAG}`;
const LOCK_ROOT = `/run/mlpa-locks-${TAG}`;
const TRUST_DIR = `/run/mlpa-trust-${TAG}`;
const TRUST_FILE = `${TRUST_DIR}/device-trust.json`;
const APP = `/run/mlpa-app-${TAG}`;
const SOCKET = `/run/${UNIT}.sock`;
const BASE = `/srv/mlpa-${TAG}`; // not under /home or /tmp: the service runs with ProtectHome=yes and PrivateTmp=yes
const DATA = `${BASE}/data`;
const PROFILES = `${DATA}/profiles`;
const WORKER = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts')];
/** TEST FIXTURES: testmarket users only. */
const OLD_SELLER = { username: 'olive.before', password: 'e2e-olive-password-3' };
const NEW_SELLER = { username: 'nina.new', password: 'e2e-nina-password-5' };
const LATER_SELLER = { username: 'lars.later', password: 'e2e-lars-password-8' };

const execFileAsync = promisify(execFile);
let evidence: Evidence;
let tm: TestmarketServer;
let t: TestCloud;
let server: CloudServer;
let staff: DashboardSession;
let adminToken: string;
let deviceId: string;
let worker: ChildProcess | null = null;
let workerRuns = 0;
let workerLog = '';

function unitFrom(template: string, swaps: [string, string][]): string {
  let text = readFileSync(template, 'utf8');
  for (const [from, to] of swaps) {
    const count = text.split(from).length - 1;
    if (count !== 1) throw new Error(`${template}: expected exactly one "${from}", found ${count}`);
    text = text.replace(from, to);
  }
  return text;
}

function sudoWrite(file: string, text: string): void {
  const r = spawnSync('sudo', ['-n', 'tee', file], { input: text, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sudo tee ${file}: ${r.stderr}`);
}

const anchorTool = (...args: string[]) =>
  spawnSync(
    'sudo',
    ['-n', 'env', `META_LISTER_ANCHOR_LOCK_ROOT=${LOCK_ROOT}`, `META_LISTER_ANCHOR_PROFILES_DIR=${PROFILES}`, `META_LISTER_ANCHOR_TRUST_FILE=${TRUST_FILE}`,
      `META_LISTER_ANCHOR_WORKER_USER=${userInfo().username}`, process.execPath, `${APP}/current/dist/ops/profile-anchor.js`, ...args],
    { encoding: 'utf8' },
  );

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

function startWorker(): void {
  workerLog = path.join(evidence.dir, `worker-${++workerRuns}.log`);
  const log = createWriteStream(workerLog);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DREIDAS_LOCK_ROOT: LOCK_ROOT,
    META_LISTER_PROFILE_ANCHOR_SOCKET: SOCKET,
    META_LISTER_POLL_MS: '150',
    META_LISTER_HEARTBEAT_MS: '500',
    META_LISTER_LEASE_MARGIN_MS: '500',
  };
  delete env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS']; // the kernel guard, as deployed
  const child = spawn(process.execPath, [...WORKER, 'run', '--data-dir', DATA, '--headless', 'true'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: true,
  });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  worker = child;
}

async function stopWorker(): Promise<void> {
  const child = worker;
  if (!child) return;
  worker = null;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.send({ cmd: 'stop' });
  await Promise.race([exited, sleep(30_000)]);
  if (child.exitCode === null) killTree(child.pid!);
}

const readLog = () => (existsSync(workerLog) ? readFileSync(workerLog, 'utf8') : '');

// The worker tells the cloud a sign-in failed before it writes the log line, and the line then travels a pipe to the
// file, so right after the enrollment ends the log can still be a moment behind. Allow a short grace period, then assert.
async function expectLogMatch(pattern: RegExp): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!pattern.test(readLog()) && Date.now() < deadline) await sleep(100);
  expect(readLog()).toMatch(pattern);
}

async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function newAccount(display: string, handle: string): Promise<string> {
  const account = await admin('POST', '/v1/admin/accounts', { device_id: deviceId, display_name: display, platform: 'testmarket', platform_base_url: tm.url, external_handle: handle });
  return account.account_id as string;
}

/** A job that only runs signed in: VERIFIED means the account's browser session is the salesperson's. */
async function inboxCheckVerified(accountId: string): Promise<Json> {
  const r = await admin('POST', `/v1/admin/accounts/${accountId}/sync-inbox`);
  const jobId = (r.job?.job_id ?? r.job_id) as string;
  return waitFor(`inbox check of ${accountId} VERIFIED`, async () => {
    const job = await admin('GET', `/v1/admin/jobs/${jobId}`);
    if (['FAILED', 'UNKNOWN', 'CANCELLED'].includes(job.state)) throw new Error(`job ${jobId} ended ${job.state} (${job.failure_reason})`);
    return job.state === 'VERIFIED' ? job : null;
  }, 90_000);
}

async function startEnrollment(accountId: string): Promise<string> {
  const start = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: staff.csrf }).toString(),
  });
  expect(start.status).toBe(303);
  const row = await t.cloud.db.one("SELECT enrollment_id FROM enrollment_sessions WHERE account_id = $1 AND state IN ('REQUESTED', 'ACTIVE')", [accountId]);
  return row!['enrollment_id'] as string;
}

async function enrollmentEnd(enrollmentId: string): Promise<{ state: string; end_reason: string | null }> {
  return waitFor(`enrollment ${enrollmentId} to end`, async () => {
    const row = await t.cloud.db.one('SELECT state, end_reason FROM enrollment_sessions WHERE enrollment_id = $1', [enrollmentId]);
    return ['COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED'].includes(row!['state']) ? (row as { state: string; end_reason: string | null }) : null;
  }, 90_000);
}

/** The salesperson signs in through the dashboard's picture-only screen (the test sends only clicks and keys). */
async function signInRemotely(enrollmentId: string, seller: { username: string; password: string }): Promise<void> {
  const viewer = await openViewer(server.url, enrollmentId, staff, await viewerTicket(server.url, enrollmentId, staff));
  try {
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 60_000);
    const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 30_000);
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
    await viewer.waitFor((m) => m.type === 'page' && m.loads > shown.loads, 30_000);
    viewer.send({ type: 'finish' });
    expect(await viewer.waitFor((m) => m.type === 'ended', 30_000)).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
  } finally {
    await viewer.close();
  }
}

/** The process holding the profile's anchor open on fd 3 (the kernel lock holder), and its ancestors. */
function anchorHolderChain(anchor: string): number[] {
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    try {
      if (readlinkSync(`/proc/${pid}/fd/3`) !== anchor) continue;
    } catch {
      continue;
    }
    const chain = [Number(pid)];
    for (let p = Number(pid); p > 1; ) {
      const stat = readFileSync(`/proc/${p}/stat`, 'utf8');
      p = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      chain.push(p);
    }
    return chain;
  }
  return [];
}

const contend = (file: string) => spawnSync('flock', ['-n', '-E', '73', file, 'true']).status;

function treeHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = lstatSync(full);
      hash.update(`${path.relative(dir, full)}|${st.isDirectory() ? 'd' : 'f'}|${st.size}|${st.mtimeMs}\n`);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) hash.update(readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

describe.runIf(usable)('lock-anchor provisioning under systemd, with the real worker (testmarket only)', () => {
  let oldAccount: string;
  let newAccountId: string;

  beforeAll(async () => {
    evidence = new Evidence('profile-anchor-systemd');
    // Root-owned copy of the compiled code root runs (the release's dist), so root never runs code a user can change.
    const build = path.join(buildDir(), 'dist');
    await execFileAsync(process.execPath, [path.resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', build, '--sourceMap', 'false'], { cwd: process.cwd() });
    // The production layout: a release folder reached through a relative "current" symlink, as the units start it
    // (a plain path hid a main-module check that never matched through the symlink; the CI rehearsal found it).
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', LOCK_ROOT, TRUST_DIR, APP, `${APP}/releases`, `${APP}/releases/r1`);
    sudo('cp', '-r', build, `${APP}/releases/r1/dist`);
    sudoWrite(`${APP}/releases/r1/package.json`, '{"type":"module"}\n');
    sudo('ln', '-s', 'releases/r1', `${APP}/current`);
    sudo('chown', '-R', 'root:root', APP);
    sudo('chmod', '-R', 'u=rwX,go=rX', APP);
    sudo('install', '-d', '-o', userInfo().username, '-m', '0700', BASE);
    mkdirSync(DATA, { mode: 0o700 });

    const group = spawnSync('id', ['-gn'], { encoding: 'utf8' }).stdout.trim();
    const socketUnit = unitFrom('ops/vm/meta-lister-profile-anchor.socket', [
      ['ListenStream=/run/meta-lister-profile-anchor.sock', `ListenStream=${SOCKET}`],
      ['SocketGroup=meta-lister-worker', `SocketGroup=${group}`],
    ]);
    const serviceUnit = unitFrom('ops/vm/meta-lister-profile-anchor@.service', [
      ['ExecStart=/usr/local/bin/node /opt/meta-lister-platform/current/dist/ops/profile-anchor.js serve %i', `ExecStart=${process.execPath} ${APP}/current/dist/ops/profile-anchor.js serve %i`],
      [
        'ReadWritePaths=/var/lib/meta-lister-profile-locks',
        [
          `ReadWritePaths=${LOCK_ROOT}`,
          `Environment=META_LISTER_ANCHOR_LOCK_ROOT=${LOCK_ROOT}`,
          `Environment=META_LISTER_ANCHOR_PROFILES_DIR=${PROFILES}`,
          `Environment=META_LISTER_ANCHOR_TRUST_FILE=${TRUST_FILE}`,
          `Environment=META_LISTER_ANCHOR_WORKER_USER=${userInfo().username}`,
        ].join('\n'),
      ],
    ]);
    sudoWrite(`/run/systemd/system/${UNIT}.socket`, socketUnit);
    sudoWrite(`/run/systemd/system/${UNIT}@.service`, serviceUnit);
    sudo('systemctl', 'daemon-reload');
    sudo('systemctl', 'start', `${UNIT}.socket`);
    const sock = statSync(SOCKET);
    evidence.record('setup.units', { socket: SOCKET, mode: (sock.mode & 0o777).toString(8), uid: sock.uid, socketUnit, serviceUnit });

    tm = await createTestmarketServer({ controlToken: CONTROL_TOKEN });
    tm.store.createUser(OLD_SELLER);
    tm.store.createUser(NEW_SELLER);
    tm.store.createUser(LATER_SELLER);
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 250, logger: createLogger({ svc: 'cloud' }, () => undefined) });
    const login = await fetch(`${server.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
    });
    adminToken = ((await login.json()) as Json).token;
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'e2e-anchor-box' });
    await execFileAsync(process.execPath, [...WORKER, 'pair', '--cloud', server.url, '--code', code, '--data-dir', DATA, '--name', 'e2e-anchor-box'], { cwd: process.cwd() });
    deviceId = (JSON.parse(readFileSync(`${DATA}/identity.json`, 'utf8')) as Json).device_id;
    // What pair-worker.sh does right after pairing.
    const pinned = anchorTool('pin-trust', '--identity', `${DATA}/identity.json`, '--replace');
    expect(pinned.status, pinned.stderr).toBe(0);
    expect(pinned.stdout).toContain('device trust pinned'); // a tool that did nothing would exit 0 too
  }, 240_000);

  afterAll(async () => {
    await stopWorker();
    const journal = spawnSync('sudo', ['-n', 'journalctl', '--no-pager', '-o', 'cat', '-u', `${UNIT}@*`], { encoding: 'utf8' }).stdout;
    if (evidence) writeFileSync(path.join(evidence.dir, 'provisioning-journal.txt'), journal);
    spawnSync('sudo', ['-n', 'systemctl', 'stop', `${UNIT}.socket`]);
    spawnSync('sudo', ['-n', 'rm', '-f', `/run/systemd/system/${UNIT}.socket`, `/run/systemd/system/${UNIT}@.service`]);
    spawnSync('sudo', ['-n', 'systemctl', 'daemon-reload']);
    spawnSync('sudo', ['-n', 'rm', '-rf', '--one-file-system', LOCK_ROOT, TRUST_DIR, APP, BASE]);
    evidence?.writeSummary(['Real systemd socket activation, root provisioning tool from a root-owned copy of dist, real worker on the kernel guard; testmarket only.']);
    await server?.close();
    await t?.close();
    await tm?.close();
  });

  it('(8) an account enrolled before this release keeps its profile and login after the upgrade step anchored it', { timeout: 180_000 }, async () => {
    oldAccount = await newAccount('Olive Before', OLD_SELLER.username);
    const profile = `${PROFILES}/${oldAccount}`;
    mkdirSync(profile, { recursive: true, mode: 0o700 }); // as the old release did at its sign-in: no anchor
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    try {
      await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), tm.url, OLD_SELLER.username, OLD_SELLER.password);
    } finally {
      await context.close();
    }
    await admin('POST', `/v1/admin/accounts/${oldAccount}/ready`);
    const before = treeHash(profile);
    // The upgrade (install-worker.sh step 7): root anchors every existing profile, only looking at it.
    const upgrade = anchorTool('provision-existing');
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.stdout).toContain(`CREATED ${profileAnchorName(profile)} for ${profile}`);
    expect(treeHash(profile)).toBe(before);
    const check = anchorTool('check');
    expect(check.status, `${check.stdout}${check.stderr}`).toBe(0);
    expect(check.stdout).toContain('profile lock provisioning: ready');

    startWorker();
    const job = await inboxCheckVerified(oldAccount);
    expect(job.attempt_no).toBe(1);
    expect(readLog()).not.toContain('PROFILE LOCKS ARE OFF');
    expect(readLog()).not.toContain('no usable lock anchor');
    evidence.gate('8-existing-account', 'Account enrolled before the upgrade: profile unchanged by the anchor step, session still signed in (job VERIFIED on the kernel guard)', true, { account_id: oldAccount, job_id: job.job_id });
  });

  it('(1, 2) enrolling a new account gets root to create its protected anchor, and its browser runs inside a confirmed exclusive lease', { timeout: 240_000 }, async () => {
    newAccountId = await newAccount('Nina New', NEW_SELLER.username);
    const profile = `${PROFILES}/${newAccountId}`;
    const anchor = path.join(LOCK_ROOT, profileAnchorName(profile));
    expect(existsSync(anchor)).toBe(false);
    const enrollmentId = await startEnrollment(newAccountId);
    await signInRemotely(enrollmentId, NEW_SELLER);
    expect(await enrollmentEnd(enrollmentId)).toMatchObject({ state: 'COMPLETED' });

    const st = lstatSync(anchor);
    expect(st.isFile()).toBe(true);
    expect([st.uid, st.gid, st.mode & 0o7777]).toEqual([0, 0, 0o644]);
    expect(readFileSync(anchor, 'utf8')).toBe(`meta-lister profile lock anchor v1\nprofile ${profile}\n`);
    expect(lstatSync(profile).isDirectory()).toBe(true);
    expect(readLog()).toContain('lock anchor provisioned by root for a new profile');
    const journal = spawnSync('sudo', ['-n', 'journalctl', '--no-pager', '-o', 'cat', '-u', `${UNIT}@*`], { encoding: 'utf8' }).stdout;
    expect(journal).toContain(`peer_uid=${process.getuid!()} CREATED ${profileAnchorName(profile)} for ${profile}`);

    // The browser is still open after the sign-in: the worker's lock helper holds the anchor exclusively.
    const chain = anchorHolderChain(anchor);
    expect(chain, 'a lock holder below the worker process').toContain(worker!.pid);
    expect(await isProfileLocked(profile, { anchorRoot: LOCK_ROOT })).toBe(true);
    expect(contend(anchor)).toBe(73);
    expect(contend(profile)).toBe(73);
    const seen = await findProfileProcesses(profile);
    expect(seen.result, 'the browser runs on the profile, under the lease').toBe('LOCKED');
    expect(seen.processes.length).toBeGreaterThan(0);
    // Nobody outside the worker's group may even connect to root's socket.
    const stranger = spawnSync('sudo', ['-n', '-u', 'nobody', process.execPath, '-e',
      `require('net').connect(${JSON.stringify(SOCKET)}).on('error', (e) => { console.log(e.code); process.exit(0); }).on('connect', () => { console.log('CONNECTED'); process.exit(0); })`], { encoding: 'utf8' });
    expect(stranger.stdout.trim()).toBe('EACCES');
    const job = await inboxCheckVerified(newAccountId);
    evidence.gate('1-2-new-enrollment', 'New account: root created the root-owned 0644 anchor for the canonical profile path during sign-in; browser ran inside the worker-held exclusive lease', true, {
      account_id: newAccountId,
      anchor: path.basename(anchor),
      holder_chain: chain,
      job_id: job.job_id,
    });
  });

  it('(4) a second worker cannot take the active profile', { timeout: 60_000 }, async () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.resolve('test/fixtures/supervisor-worker.mjs'), PROFILES, newAccountId, LOCK_ROOT], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 45_000,
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('"ready":true');
    expect(`${r.stderr}`).toContain('PROFILE_BUSY');
    expect(await isProfileLocked(`${PROFILES}/${newAccountId}`, { anchorRoot: LOCK_ROOT })).toBe(true);
    evidence.gate('4-second-worker', 'A second worker process with the kernel guard was refused (PROFILE_BUSY) while the first held the profile', true, {});
  });

  it('(5) simultaneous provisioning through the real socket cannot replace the held anchor', { timeout: 60_000 }, async () => {
    const profile = `${PROFILES}/${newAccountId}`;
    const anchor = path.join(LOCK_ROOT, profileAnchorName(profile));
    const before = statSync(anchor);
    const grant = signB64(t.cloud.config.signingKey.privateKeyPem, profileGrantText({ tenant_id: t.tenantId, dealership_id: t.dealershipId, device_id: deviceId, account_id: newAccountId }));
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => askAnchorHelper(SOCKET, { v: 1, op: 'provision', account_id: newAccountId, grant }).catch((e: unknown) => ({ error: String(e) }))),
    );
    const results = answers.map((a: Json) => a.result ?? a.code ?? a.error);
    // As many at once as the socket serves (MaxConnections=4; beyond that systemd closes them unanswered).
    expect(results, JSON.stringify(results)).toEqual(['EXISTS', 'EXISTS', 'EXISTS', 'EXISTS']);
    const after = statSync(anchor);
    expect([after.ino, after.mtimeMs, after.ctimeMs]).toEqual([before.ino, before.mtimeMs, before.ctimeMs]);
    expect(contend(anchor)).toBe(73); // still held by the same worker
    expect(anchorHolderChain(anchor)).toContain(worker!.pid);
    evidence.gate('5-concurrent', 'Simultaneous provisioning requests for the held anchor: each EXISTS or closed unanswered at the socket limit; inode and times unchanged, lock still held', true, { results });
  });

  it('(3) the new session survives a worker restart', { timeout: 180_000 }, async () => {
    await stopWorker();
    expect(contend(path.join(LOCK_ROOT, profileAnchorName(`${PROFILES}/${newAccountId}`)))).toBe(0); // released on a clean stop
    startWorker();
    const job = await inboxCheckVerified(newAccountId);
    const again = await inboxCheckVerified(oldAccount);
    expect([job.attempt_no, again.attempt_no]).toEqual([1, 1]);
    evidence.gate('3-restart', 'Both sessions still signed in after a worker restart (jobs VERIFIED)', true, { new_job: job.job_id, old_job: again.job_id });
  });

  it('(6) unsafe permissions and symlink attacks fail closed: no anchor, no profile, the sign-in says why', { timeout: 180_000 }, async () => {
    // A symlink planted where the new profile will go.
    const planted = await newAccount('Sym Link', 'sym.link');
    symlinkSync('/etc', `${PROFILES}/${planted}`);
    const e1 = await startEnrollment(planted);
    expect(await enrollmentEnd(e1)).toMatchObject({ state: 'FAILED', end_reason: 'PROFILE_LOCK_UNAVAILABLE' });
    expect(existsSync(path.join(LOCK_ROOT, profileAnchorName(`${PROFILES}/${planted}`)))).toBe(false);
    await expectLogMatch(/root refused to provision the lock anchor: UNSAFE_PROFILE/);
    rmSync(`${PROFILES}/${planted}`);

    // The lock root opened up to group write.
    const loose = await newAccount('Loose Root', 'loose.root');
    sudo('chmod', '0775', LOCK_ROOT);
    try {
      const e2 = await startEnrollment(loose);
      expect(await enrollmentEnd(e2)).toMatchObject({ state: 'FAILED', end_reason: 'PROFILE_LOCK_UNAVAILABLE' });
      expect(existsSync(`${PROFILES}/${loose}`)).toBe(false);
      await expectLogMatch(/root refused to provision the lock anchor: UNSAFE_LOCK_ROOT/);
      expect(existsSync(path.join(LOCK_ROOT, profileAnchorName(`${PROFILES}/${loose}`)))).toBe(false);
    } finally {
      sudo('chmod', '0755', LOCK_ROOT);
    }
    evidence.gate('6-unsafe', 'Symlinked profile path and group-writable lock root: enrollment FAILED PROFILE_LOCK_UNAVAILABLE, nothing created', true, {});
  });

  it('(7) without the provisioning socket the sign-in fails with an actionable error, and works once it is back', { timeout: 240_000 }, async () => {
    const later = await newAccount('Later Seller', LATER_SELLER.username);
    sudo('systemctl', 'stop', `${UNIT}.socket`);
    try {
      const e1 = await startEnrollment(later);
      expect(await enrollmentEnd(e1)).toMatchObject({ state: 'FAILED', end_reason: 'PROFILE_LOCK_UNAVAILABLE' });
      expect(existsSync(`${PROFILES}/${later}`)).toBe(false);
      await expectLogMatch(/lock-anchor provisioning is unavailable: the provisioning socket .* does not exist.*meta-lister-profile-anchor\.socket/);
      // The worker's own preflight (what install-worker.sh runs before a start) says the same.
      const env: NodeJS.ProcessEnv = { ...process.env, DREIDAS_LOCK_ROOT: LOCK_ROOT, META_LISTER_PROFILE_ANCHOR_SOCKET: SOCKET };
      delete env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS'];
      const preflight = spawnSync(process.execPath, [...WORKER, 'preflight', '--data-dir', DATA], { cwd: process.cwd(), env, encoding: 'utf8' });
      expect(preflight.status).toBe(1);
      expect(preflight.stderr).toMatch(/PROBLEM: provisioning: the provisioning socket .* does not exist/);
    } finally {
      sudo('systemctl', 'start', `${UNIT}.socket`);
    }
    // Fixed: the same account's next sign-in provisions and completes (interrupted enrollment is simply run again).
    const e2 = await startEnrollment(later);
    await signInRemotely(e2, LATER_SELLER);
    expect(await enrollmentEnd(e2)).toMatchObject({ state: 'COMPLETED' });
    expect(lstatSync(path.join(LOCK_ROOT, profileAnchorName(`${PROFILES}/${later}`))).uid).toBe(0);
    evidence.gate('7-missing-provisioning', 'Socket stopped: FAILED PROFILE_LOCK_UNAVAILABLE with an actionable log line and no profile; after restart the next sign-in completed', true, {});
  });
});

function buildDir(): string {
  const dir = path.join(tmpdir(), `meta-lister-anchor-build-${TAG}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
