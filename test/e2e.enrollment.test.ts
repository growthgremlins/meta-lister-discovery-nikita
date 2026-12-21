import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { chromium, type BrowserContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { inboxSchedulerPrincipal, listingPlannerPrincipal, systemRequestListingCreate, systemRequestScheduledInboxSync } from '../src/cloud/services/jobs.js';
import { createLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, signInPathFor, type EnrollmentRequest, type SessionState } from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import type { BrowserSupervisor } from '../src/worker/browser.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import { runEnrollment } from '../src/worker/enrollment.js';
import type { ExecutorDeps } from '../src/worker/executor.js';
import type { Journal } from '../src/worker/journal.js';
import type { PhotoCache } from '../src/worker/photos.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  fakeLaunchArgs,
  isFakeOrLocal,
  mapFakeFacebook,
  startFakeFacebook,
  type FakeFacebook,
  type FakeFacebookMapping,
} from './fixtures/facebook-fake/server.js';
import { addTestVehicle, openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { solidPng } from './helpers/png.js';
import { killTree, sleep } from './helpers/stack.js';

/**
 * Acceptance gate B, end to end on the owned test app. Staff start a remote sign-in on the dashboard; the salesperson
 * (this test, through the viewer socket only) signs in to their own browser in the worker process; the account becomes
 * READY; a CREATE_LISTING job then runs in that profile. Results say nothing about Facebook Marketplace.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const execFileAsync = promisify(execFile);
const CONTROL_TOKEN = 'e2e-enroll-control-token-not-secret';
/** TEST FIXTURE: the salesperson's own testmarket sign-in. Only this test types it, through the viewer, like a person. */
const SALESPERSON = { username: 'riley.sales', password: 'e2e-riley-password-7' };
const VIN = '1M8GDM9AXKP043901';
const WORKER = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts')];

let evidence: Evidence;
let tm: TestmarketServer;
let t: TestCloud;
let server: CloudServer;
let worker: ChildProcess | null = null;
let adminToken: string;
let dataDir: string;
let accountId: string;
let staff: DashboardSession;
const cloudLog: string[] = [];
/** Everything this test process prints while it runs. Plan C's dashboard pages log to stdout through their own logger. */
const processOutput: string[] = [];
let restoreOutput: () => void = () => undefined;

/** Copies what this process writes to stdout and stderr (and still writes it), so the privacy check covers it too. */
function captureProcessOutput(): () => void {
  const streams: NodeJS.WriteStream[] = [process.stdout, process.stderr];
  const originals = streams.map((stream) => stream.write);
  streams.forEach((stream, i) => {
    stream.write = function (chunk: unknown, ...rest: unknown[]): boolean {
      processOutput.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
      return Reflect.apply(originals[i]!, stream, [chunk, ...rest]) as boolean;
    } as typeof stream.write;
  });
  return () =>
    streams.forEach((stream, i) => {
      stream.write = originals[i]!;
    });
}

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

const accountRow = async () => (await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [accountId]))!;

function startWorker(): void {
  const log = createWriteStream(path.join(evidence.dir, 'worker-1.log'));
  const child = spawn(process.execPath, [...WORKER, 'run', '--data-dir', dataDir, '--headless', 'true'], {
    cwd: process.cwd(),
    env: { ...process.env, META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '500', META_LISTER_LEASE_MARGIN_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32', // own process group on Linux so killTree can take the browsers too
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
  await Promise.race([exited, sleep(20_000)]);
  if (child.exitCode === null) killTree(child.pid!);
}

async function waitForJob(jobId: string, wanted: string, timeoutMs = 60_000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let job: Json;
  while (Date.now() < deadline) {
    job = await admin('GET', `/v1/admin/jobs/${jobId}`);
    if (job.state === wanted) return job;
    if (['FAILED', 'UNKNOWN', 'CANCELLED'].includes(job.state)) break;
    await sleep(200);
  }
  throw new Error(`job ${jobId} is ${job?.state} (${job?.failure_reason}), wanted ${wanted}`);
}

/** Where a person would click: the username box on the same sign-in page, drawn at the worker browser's size. */
async function usernameSpot(): Promise<{ x: number; y: number }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${tm.url}/login`);
    const box = (await page.locator('input[name=username]').boundingBox())!;
    return { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
  } finally {
    await browser.close();
  }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) out.push(...filesUnder(full));
    else if (info.isFile()) out.push(full);
  }
  return out;
}

/** Rows in Chromium's own password store for this profile (read from a copy, after the browser has closed). */
function savedPasswords(loginDataFile: string): number {
  if (!existsSync(loginDataFile)) return 0;
  const copy = path.join(tmpdir(), `meta-lister-login-data-${process.pid}-${Date.now()}.db`);
  copyFileSync(loginDataFile, copy);
  const db = new DatabaseSync(copy);
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM logins').get() as { n: number } | undefined)?.n ?? 0);
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  restoreOutput = captureProcessOutput();
  evidence = new Evidence('enrollment');
  tm = await createTestmarketServer({ controlToken: CONTROL_TOKEN });
  tm.store.createUser({ username: SALESPERSON.username, password: SALESPERSON.password });
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 250, logger: createLogger({ svc: 'cloud' }, (line) => cloudLog.push(line)) });
  const login = await fetch(`${server.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
  });
  adminToken = ((await login.json()) as Json).token;
  dataDir = path.join(evidence.dir, 'worker-data');
  mkdirSync(dataDir, { recursive: true });
  const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'e2e-enroll-box' });
  // Straight to the cloud: the sign-in stream is a WebSocket, which the test fault proxy does not carry.
  await execFileAsync(process.execPath, [...WORKER, 'pair', '--cloud', server.url, '--code', code, '--data-dir', dataDir, '--name', 'e2e-enroll-box'], {
    cwd: process.cwd(),
  });
  const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json;
  const account = await admin('POST', '/v1/admin/accounts', {
    device_id: identity.device_id,
    display_name: 'Riley Sales',
    platform: 'testmarket',
    platform_base_url: tm.url,
    external_handle: SALESPERSON.username,
  });
  accountId = account.account_id;
  staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  evidence.record('setup.done', { device_id: identity.device_id, account_id: accountId });
  startWorker();
});

afterAll(async () => {
  await stopWorker();
  evidence?.writeSummary([
    'Flow: dashboard "Start sign-in" -> worker opens the account browser -> salesperson signs in through pictures, clicks and keys -> "I\'m signed in" -> READY -> CREATE_LISTING verified in that profile.',
  ]);
  await server?.close();
  await t?.close();
  await tm?.close();
  restoreOutput();
});

describe('remote sign-in, end to end on testmarket', () => {
  it('lets the salesperson sign in from the dashboard, then runs a listing job in that same browser', { timeout: 180_000 }, async () => {
    // 0. A new account: nobody has signed in, so no job would be handed out for it.
    expect(await accountRow()).toMatchObject({ status: 'PENDING_ENROLLMENT' });

    // 1. Staff press "Start sign-in" on the dashboard (a form post carrying the page's CSRF value).
    const start = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: staff.csrf }).toString(),
    });
    expect(start.status).toBe(303);
    const session = (await t.cloud.db.one('SELECT enrollment_id, state FROM enrollment_sessions WHERE account_id = $1', [accountId]))!;
    expect(session['state']).toBe('REQUESTED');
    expect((await accountRow()).status).toBe('ENROLLING');
    const enrollmentId = session['enrollment_id'] as string;
    evidence.record('enrollment.requested', { enrollment_id: enrollmentId });

    // 2. From here the test is the salesperson at the dashboard: it sees only pictures and sends only clicks and keys.
    const viewer = await openViewer(server.url, enrollmentId, staff, await viewerTicket(server.url, enrollmentId, staff));
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 60_000);
    const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 30_000);
    await viewer.waitForFrames(1);
    expect([...viewer.frames[0]!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const spot = await usernameSpot();
    viewer.click(spot.x, spot.y);
    viewer.type(SALESPERSON.username);
    viewer.press('Tab');
    viewer.type(SALESPERSON.password);
    viewer.press('Enter');
    await viewer.waitFor((m) => m.type === 'page' && m.loads > shown.loads, 30_000);
    viewer.send({ type: 'finish' });
    expect(await viewer.waitFor((m) => m.type === 'ended', 30_000)).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    expect(await accountRow()).toMatchObject({ status: 'READY', status_reason: null });
    evidence.gate('B-remote-sign-in', 'Salesperson signed in to their own worker browser through the dashboard screen (pictures out, clicks and keys in)', true, {
      enrollment_id: enrollmentId,
      pictures_seen: viewer.frames.length,
      viewer_messages: viewer.messages,
    });
    await viewer.close();

    // 3. The sign-in is real: a CREATE_LISTING job now runs in that browser profile and is verified on testmarket.
    const vehicle = await admin('POST', '/v1/admin/vehicles', {
      dealership_id: t.dealershipId,
      vin: VIN,
      stock_number: 'E2001',
      year: 2022,
      make: 'Honda',
      model: 'Accord',
      trim: 'EX',
      mileage: 18500,
      price_cents: 2_699_500,
      description: 'Dealer-supplied description.',
      photos: [{ content_type: 'image/png', data_base64: solidPng(32, 24, [40, 120, 200]).toString('base64') }],
    });
    const created = await admin('POST', '/v1/admin/listings', { account_id: accountId, vehicle_id: vehicle.vehicle_id });
    const job = await waitForJob(created.job.job_id, 'VERIFIED');
    const truth = tm.store.snapshot();
    const listings = truth.listings.filter((l) => l.vin === VIN);
    expect(listings).toHaveLength(1);
    expect(truth.users.find((u) => u.userId === listings[0]!.ownerUserId)?.username).toBe(SALESPERSON.username);
    expect(job.attempt_no).toBe(1);
    evidence.gate('B-session-used', 'CREATE_LISTING verified on testmarket from the profile the salesperson signed in to', true, {
      job_id: job.job_id,
      external_listing_id: listings[0]!.listingId,
    });

    // 4. Nothing kept the password: database, cloud log, this process's output, every file the run wrote, and the
    //    browser's password store.
    await stopWorker();
    const secret = SALESPERSON.password;
    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      expect(JSON.stringify(await t.cloud.db.query(`SELECT * FROM ${table_name}`)), `table ${table_name}`).not.toContain(secret);
    }
    expect(cloudLog.join('\n')).not.toContain(secret);
    expect(processOutput.join('')).not.toContain(secret);
    const utf8 = Buffer.from(secret, 'utf8');
    const utf16 = Buffer.from(secret, 'utf16le');
    const files = filesUnder(evidence.dir);
    expect(files.length).toBeGreaterThan(10);
    const holding = files.filter((file) => {
      const bytes = readFileSync(file);
      return bytes.includes(utf8) || bytes.includes(utf16);
    });
    expect(holding).toEqual([]);
    expect(savedPasswords(path.join(dataDir, 'profiles', accountId, 'Default', 'Login Data'))).toBe(0);
    evidence.gate('B-privacy', 'Password found nowhere: database, cloud log, this test process output, worker files and logs, browser password store', true, {
      files_checked: files.length,
    });
  });
});

/*
 * Task sgn-1, end to end. SIMULATED: every Facebook page comes from the local fake (test/fixtures/facebook-fake),
 * served as https://www.facebook.com only inside browsers this test launches (a host mapping in their launch arguments;
 * every other name fails to resolve). Nothing contacts the real facebook.com or any Meta host, and nothing here says
 * how the real site behaves. The worker side runs in this process (runEnrollment, as the runner calls it) because the
 * worker's own browser launcher has no place for the test-only host mapping; the browser is a persistent profile
 * folder, as the real worker keeps one, so a browser restart is part of the proof.
 */
describe('Facebook sign-in and session check, end to end on the local fake (SIMULATED)', () => {
  const ON = { META_LISTER_FACEBOOK_SIGN_IN: 'enabled' };
  const VIEWPORT = { width: 1280, height: 900 };
  let fake: FakeFacebook;
  let fb: TestCloud;
  let fbServer: CloudServer;
  let fbToken: string;
  let fbStaff: DashboardSession;
  let fbAccountId: string;
  let deps: ExecutorDeps;
  let heartbeat: () => Promise<EnrollmentRequest[]>;
  let context: BrowserContext | null = null;
  let loginsAfterSignIn = -1;
  const profileDirs: string[] = [];
  const mappings: FakeFacebookMapping[] = [];
  const fbCloudLog: string[] = [];
  const workerLog: string[] = [];

  /** Opens (or reopens) the account's browser on a profile folder, with the test-only host mapping. */
  async function openProfile(dir: string): Promise<BrowserContext> {
    if (!profileDirs.includes(dir)) profileDirs.push(dir);
    context = await chromium.launchPersistentContext(dir, { headless: true, args: fakeLaunchArgs(fake), ...FAKE_CONTEXT_OPTIONS, viewport: VIEWPORT });
    mappings.push(await mapFakeFacebook(context));
    return context;
  }

  async function closeProfile(): Promise<void> {
    const open = context;
    context = null;
    await open?.close();
  }

  const fbAccount = async () => (await fb.cloud.db.one('SELECT status, status_reason, external_handle FROM accounts WHERE account_id = $1', [fbAccountId]))!;

  async function fbAdmin(method: string, p: string, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(fbServer.url + p, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fbToken}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  }

  /** Staff ask for a session check over HTTP; the worker picks it up from its heartbeat and answers it. */
  async function sessionCheck(): Promise<{ status: number; body: Json; ran: SessionState | null }> {
    const asked = fbAdmin('POST', `/v1/admin/accounts/${fbAccountId}/session-check`, { wait_seconds: 60 });
    const deadline = Date.now() + 20_000;
    let request: EnrollmentRequest | undefined;
    while (!(request = (await heartbeat()).find((r) => r.mode === 'session_check'))) {
      if (Date.now() > deadline) throw new Error('the session check never reached the worker');
      await sleep(100);
    }
    const ran = await runEnrollment(deps, request, new AbortController().signal, { env: ON });
    return { ...(await asked), ran };
  }

  /** Where a person would click: the email box on the fake sign-in page, drawn at the worker browser's size. */
  async function emailSpot(): Promise<{ x: number; y: number }> {
    const browser = await chromium.launch({ headless: true, args: fakeLaunchArgs(fake) });
    try {
      const page = await browser.newPage({ ...FAKE_CONTEXT_OPTIONS, viewport: VIEWPORT });
      mappings.push(await mapFakeFacebook(page.context()));
      await page.goto(`https://www.facebook.com${signInPathFor('facebook_marketplace', { facebookSignIn: true })}`);
      const box = (await page.locator('#email').boundingBox())!;
      return { x: (box.x + box.width / 2) / VIEWPORT.width, y: (box.y + box.height / 2) / VIEWPORT.height };
    } finally {
      await browser.close();
    }
  }

  beforeAll(async () => {
    fake = await startFakeFacebook();
    fb = await openTestCloud({ facebookSignIn: true });
    fbServer = await startCloudServer({ cloud: fb.cloud, reaperIntervalMs: 250, logger: createLogger({ svc: 'cloud' }, (line) => fbCloudLog.push(line)) });
    const login = await fetch(`${fbServer.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
    });
    fbToken = ((await login.json()) as Json).token;
    fbStaff = await dashboardSession(fb.cloud, 'ops@dreidas.test', 'admin-pass-1');
    const { code } = await createPairingCode(fb.cloud, fb.admin, { dealershipId: fb.dealershipId, deviceName: 'e2e-fb-box' });
    const identity = await CloudClient.pair(fbServer.url, code, { agentVersion: 'test' });
    const client = new CloudClient(identity);
    heartbeat = async () => (await client.heartbeat({ agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] })).enrollments ?? [];
    await heartbeat(); // the box is online
    deps = {
      identity,
      client,
      // The account's browser is whichever profile this test has open; the worker's own supervisor stays out.
      browsers: {
        context: async () => {
          if (!context) throw new Error('no account browser is open');
          return context;
        },
        state: () => 'RUNNING',
      } as unknown as BrowserSupervisor,
      logger: createLogger({ svc: 'worker' }, (line) => workerLog.push(line)),
      journal: {} as Journal,
      photos: {} as PhotoCache,
      evidenceDir: path.join(evidence.dir, 'fb-worker'),
      leaseMarginMs: 0,
    };
    // The staff paste the salesperson's profile address; the cloud keeps only the vanity name.
    const created = await fbAdmin('POST', '/v1/admin/accounts', {
      device_id: identity.device_id,
      display_name: 'Jane Seller',
      platform: 'facebook_marketplace',
      platform_base_url: 'https://www.facebook.com',
      external_handle: `https://www.facebook.com/${FAKE_FB_USER.vanity}/`,
    });
    expect(created.status).toBe(201);
    fbAccountId = created.body.account_id;
    evidence.record('facebook.setup.done', { device_id: identity.device_id, account_id: fbAccountId, label: 'SIMULATED' });
  });

  afterAll(async () => {
    await closeProfile();
    await fbServer?.close();
    await fb?.close();
    await fake?.close();
  });

  it('signs in through the dashboard viewer, checks LOGGED_IN over HTTP, and is still LOGGED_IN after a browser restart', { timeout: 240_000 }, async () => {
    expect(await fbAccount()).toMatchObject({ status: 'PENDING_ENROLLMENT', external_handle: FAKE_FB_USER.vanity });

    // 1. Staff press "Start sign-in" (the dashboard's form post). Both ends have the setting on.
    const start = await fetch(`${fbServer.url}/admin/accounts/${fbAccountId}/enroll`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: fbStaff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: fbStaff.csrf }).toString(),
    });
    expect(start.status).toBe(303);
    const [request] = await heartbeat();
    expect(request).toMatchObject({ account: { account_id: fbAccountId, platform: 'facebook_marketplace' } });
    expect(request!.mode).toBeUndefined(); // an ordinary sign-in
    const enrollmentId = request!.enrollment_id;

    // 2. The worker opens the account's browser; the salesperson, through the viewer only, types their own sign-in.
    await openProfile(path.join(evidence.dir, 'fb-profile'));
    const run = runEnrollment(deps, request!, new AbortController().signal, { env: ON });
    const viewer = await openViewer(fbServer.url, enrollmentId, fbStaff, await viewerTicket(fbServer.url, enrollmentId, fbStaff));
    try {
      await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 60_000);
      const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 30_000);
      await viewer.waitForFrames(1);
      const spot = await emailSpot();
      viewer.click(spot.x, spot.y);
      viewer.type(FAKE_FB_USER.email);
      viewer.press('Tab');
      viewer.type(FAKE_FB_USER.password);
      viewer.press('Enter');
      await viewer.waitFor((m) => m.type === 'page' && m.loads > shown.loads, 30_000);
      expect(fake.signedIn).toBe(true);
      viewer.send({ type: 'finish' });
      expect(await viewer.waitFor((m) => m.type === 'ended', 30_000)).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
      evidence.gate('FB-remote-sign-in', 'SIMULATED: salesperson signed in to the fake Facebook in their own profile through the dashboard screen', true, {
        enrollment_id: enrollmentId,
        pictures_seen: viewer.frames.length,
      });
    } finally {
      await viewer.close();
    }
    expect(await run).toBe('LOGGED_IN');
    expect(await fbAccount()).toMatchObject({ status: 'READY', status_reason: null });
    loginsAfterSignIn = fake.logins;

    // 3. A session check over the admin endpoint: /me lands on the expected profile, so READY stays.
    const first = await sessionCheck();
    expect(first.ran).toBe('LOGGED_IN');
    expect(first).toMatchObject({ status: 200, body: { state: 'COMPLETED', session_state: 'LOGGED_IN', account_status: 'READY' } });

    // 4. The browser restarts on the same profile folder (SIMULATED stand-in for a service restart): still LOGGED_IN,
    //    and nobody typed anything again.
    await closeProfile();
    await openProfile(path.join(evidence.dir, 'fb-profile'));
    const again = await sessionCheck();
    expect(again.ran).toBe('LOGGED_IN');
    expect(again).toMatchObject({ status: 200, body: { state: 'COMPLETED', session_state: 'LOGGED_IN', account_status: 'READY' } });
    expect(fake.logins).toBe(loginsAfterSignIn);
    evidence.gate('FB-restart-proof', 'SIMULATED: session check LOGGED_IN before and after a browser restart on the same profile folder', true, {
      checks: [first.body, again.body],
    });
    await closeProfile();
  });

  it('still gives a READY Facebook account no listing or inbox work (O01/O02)', async () => {
    expect((await fbAccount()).status).toBe('READY');
    const vehicle = await addTestVehicle(fb);
    await expect(
      fb.cloud.db.tx((tx) => systemRequestListingCreate(tx, listingPlannerPrincipal(fb.tenantId, fb.dealershipId), { accountId: fbAccountId, vehicleId: vehicle['vehicle_id'] })),
    ).rejects.toMatchObject({ status: 409, code: 'PLATFORM_NOT_OPEN' });
    expect(
      await fb.cloud.db.tx((tx) =>
        systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(fb.tenantId, fb.dealershipId), {
          accountId: fbAccountId,
          notRequestedSince: new Date(0).toISOString(),
          onlineWithinSeconds: 600,
        }),
      ),
    ).toEqual({ skipped: 'NOT_READY', created: false });
    expect(await fb.cloud.db.query('SELECT 1 FROM jobs WHERE account_id = $1', [fbAccountId])).toEqual([]);
  });

  it('a profile without the session is not LOGGED_IN, and the account leaves READY', { timeout: 60_000 }, async () => {
    await openProfile(path.join(evidence.dir, 'fb-profile-empty'));
    try {
      const check = await sessionCheck();
      expect(check.ran).toBe('LOGGED_OUT');
      expect(check).toMatchObject({ status: 200, body: { state: 'FAILED', session_state: 'LOGGED_OUT' } });
      expect((await fbAccount()).status).not.toBe('READY');
    } finally {
      await closeProfile();
    }
  });

  it('kept the password nowhere and let no request leave this machine', async () => {
    await closeProfile();
    const secret = FAKE_FB_USER.password;
    const tables = await fb.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      expect(JSON.stringify(await fb.cloud.db.query(`SELECT * FROM ${table_name}`)), `table ${table_name}`).not.toContain(secret);
    }
    expect(workerLog.join('\n')).toContain('LOGGED_IN'); // the worker log really was captured
    for (const log of [fbCloudLog.join('\n'), workerLog.join('\n')]) {
      expect(log).not.toContain(secret);
      expect(log).not.toContain(FAKE_FB_USER.email);
    }
    expect(processOutput.join('')).not.toContain(secret);
    const utf8 = Buffer.from(secret, 'utf8');
    const utf16 = Buffer.from(secret, 'utf16le');
    const files = filesUnder(evidence.dir);
    expect(files.filter((file) => file.includes('fb-profile')).length).toBeGreaterThan(10);
    expect(
      files.filter((file) => {
        const bytes = readFileSync(file);
        return bytes.includes(utf8) || bytes.includes(utf16);
      }),
    ).toEqual([]);
    for (const dir of profileDirs) expect(savedPasswords(path.join(dir, 'Default', 'Login Data'))).toBe(0);

    // Only this machine and the fake answered, and no request for any other host was even made.
    expect(mappings.length).toBeGreaterThanOrEqual(4);
    for (const mapping of mappings) {
      expect(mapping.leaks).toEqual([]);
      expect(mapping.answered.filter((u) => !isFakeOrLocal(u))).toEqual([]);
      expect(mapping.requests.filter((u) => !isFakeOrLocal(u))).toEqual([]);
    }
    evidence.gate('FB-privacy', 'SIMULATED: fake password found nowhere (database, logs, test output, profile and evidence files, password store); no request left this machine', true, {
      files_checked: files.length,
    });
  });
});
