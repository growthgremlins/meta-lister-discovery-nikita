import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { authenticateDevice, createPairingCode } from '../src/cloud/services/devices.js';
import { startEnrollment } from '../src/cloud/services/enrollment.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex, type KeyPairPem } from '../src/shared/crypto.js';
import { sendHtml, startHttpServer, type StartedServer } from '../src/shared/http.js';
import { createLogger, silentLogger, type Logger } from '../src/shared/log.js';
import {
  PROTOCOL_VERSION,
  type AccountTarget,
  type DeviceEnrollmentMessage,
  type EnrollmentRequest,
  type Heartbeat,
  type JobEnvelope,
  type SessionState,
} from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { GateNotPassedError } from '../src/worker/adapters/registry.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import {
  EnrollmentSession,
  protocolLoggingOn,
  runEnrollment,
  signInUrl,
  type EnrollmentLimits,
  type EnrollmentTransport,
} from '../src/worker/enrollment.js';
import type { ExecutorDeps } from '../src/worker/executor.js';
import type { DeviceIdentity } from '../src/worker/identity.js';
import { Journal } from '../src/worker/journal.js';
import type { PhotoCache } from '../src/worker/photos.js';
import { WorkerRunner } from '../src/worker/runner.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession } from './helpers/enrollment.js';

const CONTROL = 'enroll-worker-test-control';
/** TEST FIXTURE: a testmarket sign-in. Only this test types it, through the session's input path, like a person. */
const SELLER = { username: 'sam.seller', password: 'pw-sam-enroll-1' };

let tm: TestmarketServer;
let other: StartedServer;
let browsers: BrowserSupervisor;
let profiles: string;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(20);
  }
}

/** Stands in for the outbound stream: keeps what the session would send to the cloud. */
class FakeTransport implements EnrollmentTransport {
  readonly frames: Buffer[] = [];
  readonly controls: DeviceEnrollmentMessage[] = [];

  sendFrame(jpeg: Buffer): boolean {
    this.frames.push(jpeg);
    return true;
  }

  sendControl(message: DeviceEnrollmentMessage): void {
    this.controls.push(message);
  }

  lastLoads(): number {
    let loads = 0;
    for (const m of this.controls) if (m.type === 'page') loads = m.loads;
    return loads;
  }

  async waitForControl(match: (m: DeviceEnrollmentMessage) => boolean, since = 0, timeoutMs = 20_000): Promise<DeviceEnrollmentMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.controls.slice(since).find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no matching control message; got ${JSON.stringify(this.controls)}`);
      await sleep(50);
    }
  }

  async waitForFrames(count: number, timeoutMs = 20_000): Promise<void> {
    await until(() => this.frames.length >= count, timeoutMs);
  }
}

const account = (accountId: string): AccountTarget => ({
  account_id: accountId,
  platform: 'testmarket',
  platform_base_url: tm.url,
  expected_handle: SELLER.username,
});

const limits = (over: Partial<EnrollmentLimits> = {}): EnrollmentLimits => ({
  idleMs: 60_000,
  maxMs: 120_000,
  maxFps: 8,
  inputPerSecond: 40,
  inputBurst: 80,
  ...over,
});

async function open(accountId: string, over: Partial<EnrollmentLimits> = {}, logger: Logger = silentLogger) {
  const transport = new FakeTransport();
  const session = new EnrollmentSession({
    context: await browsers.context(accountId, { provision: true }), // this test plays the enrollment step
    account: account(accountId),
    adapter: testmarketAdapter,
    transport,
    limits: limits(over),
    logger,
  });
  await session.start();
  return { session, transport, page: session.currentPage! };
}

/** Where a person would click: the middle of an element, as a fraction of the picture. */
async function spot(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const box = (await page.locator(selector).boundingBox())!;
  const size = page.viewportSize()!;
  return { x: (box.x + box.width / 2) / size.width, y: (box.y + box.height / 2) / size.height };
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

beforeAll(async () => {
  tm = await createTestmarketServer({ controlToken: CONTROL });
  tm.store.createUser({ username: SELLER.username, password: SELLER.password });
  other = await startHttpServer(async (_req, res) => sendHtml(res, 200, '<h1>Another site</h1>'));
  profiles = mkdtempSync(path.join(tmpdir(), 'meta-lister-enroll-profiles-'));
  browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
});

afterAll(async () => {
  await browsers.closeAll();
  await other.close();
  await tm.close();
  rmSync(profiles, { recursive: true, force: true });
});

describe('sign-in session in a real browser', () => {
  it('opens the sign-in page, sends JPEG pictures while someone watches, and turns clicks and keys into real input', async () => {
    const logLines: string[] = [];
    const { session, transport, page } = await open('acc_enrolla', {}, createLogger({ svc: 'worker-test' }, (line) => logLines.push(line)));
    expect(page.url()).toBe(signInUrl(account('acc_enrolla')));
    expect(transport.frames).toHaveLength(0); // nobody watching yet: no pictures

    await session.handle({ type: 'viewer', connected: true });
    await transport.waitForFrames(1);
    expect([...transport.frames[0]!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    await transport.waitForControl((m) => m.type === 'page' && m.loads >= 1);
    const before = transport.lastLoads();

    const username = await spot(page, 'input[name=username]');
    await session.handle({ type: 'mouse', action: 'down', x: username.x, y: username.y, button: 'left', click_count: 1 });
    await session.handle({ type: 'mouse', action: 'up', x: username.x, y: username.y, button: 'left', click_count: 1 });
    await session.handle({ type: 'text', text: SELLER.username });
    await session.handle({ type: 'key', key: 'Tab', modifiers: 0 });
    await session.handle({ type: 'text', text: SELLER.password });
    expect(await page.inputValue('input[name=username]')).toBe(SELLER.username);
    expect(await page.inputValue('input[name=password]')).toBe(SELLER.password);

    const mark = transport.controls.length;
    await session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
    await transport.waitForControl((m) => m.type === 'page' && m.loads > before, mark);
    await page.waitForURL(/\/listings\/mine$/);

    const checkMark = transport.controls.length;
    await session.handle({ type: 'finish' });
    expect(await transport.waitForControl((m) => m.type === 'check', checkMark)).toEqual({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });

    // A security check belongs to the platform and is handled by the person; the session only reports it.
    const control = (on: boolean) =>
      fetch(`${tm.url}/__control/users/${SELLER.username}/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-control-token': CONTROL },
        body: JSON.stringify({ on }),
      });
    await control(true);
    const challengedMark = transport.controls.length;
    await session.handle({ type: 'finish' });
    expect(await transport.waitForControl((m) => m.type === 'check', challengedMark)).toMatchObject({ session_state: 'CHALLENGED' });
    await control(false);
    expect(session.lastSessionState).toBe('CHALLENGED');

    // #493: a testmarket sign-in has no show-list. Every page of the test app is shown, the signed-in one too: a viewer
    // who arrives now gets a picture of it at once, and the worker never sends a screen message.
    const framesBefore = transport.frames.length;
    await session.handle({ type: 'viewer', connected: true });
    await transport.waitForFrames(framesBefore + 1);
    expect(page.url()).toMatch(/\/listings\/mine$/);
    expect(transport.controls.filter((m) => (m.type as string) === 'screen')).toEqual([]);

    // The session logged its checks, and nothing the viewer typed.
    expect(logLines.filter((line) => line.includes('"msg":"sign-in check"'))).toHaveLength(2);
    expect(logLines.join('\n')).not.toContain(SELLER.password);
    expect(logLines.join('\n')).not.toContain(SELLER.username);

    const stopping = session.stop('TEST_DONE');
    expect(session.stop('AGAIN')).toBe(stopping); // one shared promise: whoever waits knows the tab is closed
    await stopping;
    expect(await session.done).toBe('TEST_DONE');
    expect(session.currentPage).toBeNull();
    expect(page.isClosed()).toBe(true);
    await browsers.close('acc_enrolla');
  });

  it('checks once for a burst of "I\'m signed in" presses, and again for a later press', async () => {
    const { session, transport } = await open('acc_enrollg');
    await Promise.all(Array.from({ length: 5 }, () => session.handle({ type: 'finish' })));
    await sleep(300);
    expect(transport.controls.filter((m) => m.type === 'check')).toHaveLength(1);
    await session.handle({ type: 'finish' });
    expect(transport.controls.filter((m) => m.type === 'check')).toHaveLength(2);
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrollg');
  });

  it('reports LOGGED_OUT when "I\'m signed in" is pressed too early, and stays open', async () => {
    const { session, transport } = await open('acc_enrollb');
    await session.handle({ type: 'finish' });
    expect(await transport.waitForControl((m) => m.type === 'check')).toEqual({ type: 'check', trigger: 'finish', session_state: 'LOGGED_OUT' });
    expect(session.currentPage).not.toBeNull();
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrollb');
  });

  it('keeps the tab on the platform: other sites are blocked, odd pages go back to sign-in, new windows are closed', async () => {
    const { session, transport, page } = await open('acc_enrollc');
    const start = signInUrl(account('acc_enrollc'));
    await page.evaluate((url) => {
      window.location.href = url;
    }, `${other.url}/elsewhere`);
    await transport.waitForControl((m) => m.type === 'page' && m.blocked >= 1);
    expect(page.url()).toBe(start);

    await page.goto('about:blank', { waitUntil: 'commit' }).catch(() => undefined);
    await page.waitForURL(start);
    expect(transport.controls.filter((m) => m.type === 'page').at(-1)).toMatchObject({ blocked: 2 });

    const popupClosed = new Promise<void>((resolve) => page.context().once('page', (popup) => popup.once('close', () => resolve())));
    await page.evaluate((url) => {
      window.open(url);
    }, start);
    await popupClosed;
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrollc');
  });

  it('ignores input it does not accept and limits the rate of what it does accept', async () => {
    const { session, page } = await open('acc_enrolld', { inputPerSecond: 1, inputBurst: 5 });
    const username = await spot(page, 'input[name=username]');
    await page.evaluate(() => {
      const w = window as unknown as { downs: number };
      w.downs = 0;
      document.addEventListener('mousedown', () => {
        w.downs++;
      });
    });
    await session.handle({ type: 'mouse', action: 'down', x: 7, y: 0.5, button: 'left' }); // off the picture
    await session.handle({ type: 'key', key: 'F12' });
    await session.handle({ type: 'text', text: 'line\nbreak' });
    await session.handle({ type: 'eval', code: 'alert(1)' });
    expect(await page.evaluate(() => (window as unknown as { downs: number }).downs)).toBe(0);
    expect(await page.inputValue('input[name=username]')).toBe('');

    await session.handle({ type: 'mouse', action: 'down', x: username.x, y: username.y, button: 'left', click_count: 1 });
    await session.handle({ type: 'mouse', action: 'up', x: username.x, y: username.y, button: 'left', click_count: 1 });
    for (let i = 0; i < 20; i++) await session.handle({ type: 'text', text: 'a' });
    const typed = (await page.inputValue('input[name=username]')).length;
    expect(typed).toBeGreaterThanOrEqual(3); // a burst of 5, two of them spent on the click
    expect(typed).toBeLessThanOrEqual(5); // a little refill at 1 per second, never the 20 sent
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrolld');
  });

  it('after a quiet spell, checks one last time and reports it as a timeout', async () => {
    const { session, transport } = await open('acc_enrolle', { idleMs: 1500 });
    expect(await transport.waitForControl((m) => m.type === 'check', 0, 15_000)).toEqual({ type: 'check', trigger: 'timeout', session_state: 'LOGGED_OUT' });
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrolle');
  });

  it('also ends at the maximum length even while the viewer keeps moving the mouse', async () => {
    const { session, transport, page } = await open('acc_enrollf', { maxMs: 2000 });
    const heading = await spot(page, 'h1');
    for (let i = 0; i < 10; i++) {
      await session.handle({ type: 'mouse', action: 'move', x: heading.x, y: heading.y, button: 'none', click_count: 0 });
      await sleep(250);
    }
    expect(await transport.waitForControl((m) => m.type === 'check', 0, 10_000)).toMatchObject({ trigger: 'timeout' });
    await session.stop('TEST_DONE');
    await browsers.close('acc_enrollf');
  });

  it('treats platforms without a sign-in path as an unpassed external gate', () => {
    expect(() =>
      signInUrl({ account_id: 'acc_x', platform: 'facebook_marketplace', platform_base_url: 'https://example.invalid', expected_handle: 'x' }),
    ).toThrow(GateNotPassedError);
  });
  it('refuses a testmarket web address that is not our own test app, and accepts a private one', () => {
    for (const address of ['https://www.facebook.com/marketplace', 'https://example.com']) {
      expect(() => signInUrl({ account_id: 'acc_x', platform: 'testmarket', platform_base_url: address, expected_handle: 'x' }), address).toThrow(GateNotPassedError);
    }
    expect(signInUrl({ account_id: 'acc_x', platform: 'testmarket', platform_base_url: 'http://192.168.1.20:4100', expected_handle: 'x' })).toBe('http://192.168.1.20:4100/login');
  });
});

describe('boundaries', () => {
  it('keeps the browser debugging protocol inside the worker process', () => {
    for (const file of tsFiles(path.resolve('src'))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/remote-debugging-port|remote-debugging-address|connectOverCDP/);
    }
    for (const file of tsFiles(path.resolve('src/cloud'))) expect(readFileSync(file, 'utf8'), file).not.toMatch(/from 'playwright'/);
    expect(readFileSync(path.resolve('src/worker/enrollment.ts'), 'utf8')).toContain('newCDPSession(');
  });
});

describe('cloud client stream token', () => {
  it('hands out a device token that stays the same until it is near expiry or a refresh is asked for, and reads sign-in requests', async () => {
    const t = await openTestCloud();
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'client-box' });
      const identity = await CloudClient.pair(server.url, code, { agentVersion: 'test' });
      const client = new CloudClient(identity);
      const token = await client.bearerToken();
      expect(await authenticateDevice(t.cloud, token)).toMatchObject({ deviceId: identity.device_id });
      expect(await client.bearerToken()).toBe(token);
      expect(await client.bearerToken(true)).not.toBe(token);

      const account = await createAccount(t.cloud, t.admin, {
        deviceId: identity.device_id,
        displayName: 'Sam',
        platform: 'testmarket',
        platformBaseUrl: 'http://127.0.0.1:1',
        externalHandle: 'sam',
      });
      const { enrollment } = await startEnrollment(t.cloud, t.admin, account.account_id);
      const beat = await client.heartbeat({ agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] });
      expect(beat.enrollments?.map((e) => e.enrollment_id)).toEqual([enrollment.enrollment_id]);
    } finally {
      await server.close();
      await t.close();
    }
  });
});

/** The cloud writes the ending a moment after the worker reports it, so poll for it. */
async function endedRow(t: TestCloud, enrollmentId: string): Promise<Row> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const row = (await t.cloud.db.one('SELECT state, end_reason FROM enrollment_sessions WHERE enrollment_id = $1', [enrollmentId]))!;
    if (!['REQUESTED', 'ACTIVE'].includes(row['state'])) return row;
    if (Date.now() > deadline) throw new Error(`sign-in ${enrollmentId} is still ${row['state']}`);
    await sleep(50);
  }
}

/** A browser supervisor that must never be asked for a browser. */
function refusingBrowsers(): { browsers: BrowserSupervisor; opened: () => number } {
  let opened = 0;
  const browsers = {
    context: async () => {
      opened++;
      throw new Error('no browser may open here');
    },
    state: () => 'STOPPED',
  } as unknown as BrowserSupervisor;
  return { browsers, opened: () => opened };
}

describe('sign-in stream to the cloud', () => {
  let t: TestCloud;
  let server: CloudServer;
  let dir: string;
  let streamBrowsers: BrowserSupervisor;
  let staff: DashboardSession;
  let boxes = 0;

  beforeAll(async () => {
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-stream-'));
    streamBrowsers = new BrowserSupervisor(path.join(dir, 'profiles'), { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });

  afterAll(async () => {
    await streamBrowsers.closeAll();
    await server.close();
    await t.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A newly paired dealership computer with one testmarket account and a requested sign-in, as its worker sees it. */
  async function requestedSignIn() {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: `stream-box-${++boxes}` });
    const identity = await CloudClient.pair(server.url, code, { agentVersion: 'test' });
    const client = new CloudClient(identity);
    const account = await createAccount(t.cloud, t.admin, {
      deviceId: identity.device_id,
      displayName: 'Sam',
      platform: 'testmarket',
      platformBaseUrl: tm.url,
      externalHandle: SELLER.username,
    });
    await startEnrollment(t.cloud, t.admin, account.account_id);
    const [request] = (await client.heartbeat({ agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] })).enrollments ?? [];
    const deps = {
      identity,
      client,
      browsers: streamBrowsers,
      logger: silentLogger,
      journal: {} as Journal,
      photos: {} as PhotoCache,
      evidenceDir: dir,
      leaseMarginMs: 0,
    } satisfies ExecutorDeps;
    return { accountId: account.account_id as string, request: request!, deps };
  }

  /** The dashboard viewer, connected and seeing the sign-in page. */
  async function watch(enrollmentId: string) {
    const viewer = await openViewer(server.url, enrollmentId, staff, await viewerTicket(server.url, enrollmentId, staff));
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 30_000);
    await viewer.waitForFrames(1);
    return viewer;
  }

  it('connects outbound, streams the sign-in page to a dashboard viewer, and has closed its tab when it returns after a cancel', async () => {
    const { accountId, request, deps } = await requestedSignIn();
    const running = runEnrollment(deps, request, new AbortController().signal, { env: {} });
    const viewer = await watch(request.enrollment_id);
    expect([...viewer.frames[0]!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const context = await streamBrowsers.context(accountId);
    const pagesDuring = context.pages().length;

    viewer.send({ type: 'cancel' });
    expect(await viewer.waitFor((m) => m.type === 'ended')).toMatchObject({ state: 'CANCELLED' });
    expect(await running).toBeNull(); // no session check ran
    expect(context.pages().length).toBe(pagesDuring - 1); // the sign-in tab is closed before runEnrollment returns
    expect(streamBrowsers.state(accountId)).toBe('RUNNING'); // the profile stays open for later jobs
    expect(await endedRow(t, request.enrollment_id)).toMatchObject({ state: 'CANCELLED' });
    await streamBrowsers.close(accountId);
  });

  it('ends the session as WORKER_STOPPING, with its tab closed, when the worker stops', async () => {
    const { accountId, request, deps } = await requestedSignIn();
    const stop = new AbortController();
    const running = runEnrollment(deps, request, stop.signal, { env: {} });
    const viewer = await watch(request.enrollment_id);
    const context = await streamBrowsers.context(accountId);
    const pagesDuring = context.pages().length;

    stop.abort();
    expect(await running).toBeNull();
    expect(context.pages().length).toBe(pagesDuring - 1);
    expect(await viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'FAILED', reason: 'WORKER_STOPPING' });
    expect(await endedRow(t, request.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'WORKER_STOPPING' });
    await streamBrowsers.close(accountId);
  });

  it('refuses a platform without a sign-in path before any browser opens, and tells the cloud why', async () => {
    const { request, deps } = await requestedSignIn();
    const refusing = refusingBrowsers();
    // The cloud refuses such a request first (Task 3). This checks the worker's own second guard.
    const marketplace = { ...request, account: { ...request.account, platform: 'facebook_marketplace' as const } };
    expect(await runEnrollment({ ...deps, browsers: refusing.browsers }, marketplace, new AbortController().signal, { env: {} })).toBeNull();
    expect(refusing.opened()).toBe(0);
    expect(await endedRow(t, request.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'EXTERNAL_GATE_NOT_PASSED' });
  });

  it('refuses to open a sign-in while Playwright protocol logging is on, before any browser opens', async () => {
    const { request, deps } = await requestedSignIn();
    const refusing = refusingBrowsers();
    const env = { DEBUG: 'pw:protocol' }; // what someone troubleshooting might set; it would print every typed key
    expect(await runEnrollment({ ...deps, browsers: refusing.browsers }, request, new AbortController().signal, { env })).toBeNull();
    expect(refusing.opened()).toBe(0);
    expect(await endedRow(t, request.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'DEBUG_LOGGING_ON' });
  });
});

describe('protocol logging guard', () => {
  it('spots every setting that would print browser-control messages, which carry typed keys', () => {
    expect(protocolLoggingOn({})).toBe(false);
    for (const DEBUG of ['pw:api', 'express:*,pw:browser', '-pw:protocol', 'pw', 'pw:browser*']) {
      expect(protocolLoggingOn({ DEBUG }), DEBUG).toBe(false);
    }
    for (const DEBUG of ['pw:protocol', 'pw:*', '*', 'pw:api pw:protocol', 'pw:prot*', 'p*']) {
      expect(protocolLoggingOn({ DEBUG }), DEBUG).toBe(true);
    }
    expect(protocolLoggingOn({ PWDEBUG: '1' })).toBe(true);
  });
});

/** A paired identity for device dev_r that trusts the given cloud key; nothing here talks to a real cloud. */
function fakeIdentity(cloudSigningPublicKeyPem: string): DeviceIdentity {
  return {
    device_id: 'dev_r',
    tenant_id: 'ten_r',
    dealership_id: 'dlr_r',
    cloud_url: 'http://127.0.0.1:1',
    private_key_pem: '',
    public_key_pem: '',
    cloud_signing_public_key_pem: cloudSigningPublicKeyPem,
    protocol_version: PROTOCOL_VERSION,
    paired_at: new Date().toISOString(),
  };
}

/** Browsers the runner may ask about but never really opens (the jobs here use a stand-in adapter). */
const fakeBrowsers = () =>
  ({ page: async () => ({}) as Page, state: () => 'STOPPED', assertOwnership: () => undefined, closeAll: async () => undefined }) as unknown as BrowserSupervisor;

const signInFor = (enrollmentId: string, accountId: string): EnrollmentRequest => ({
  enrollment_id: enrollmentId,
  account: { account_id: accountId, platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', expected_handle: 'x' },
  idle_seconds: 600,
  max_seconds: 1800,
});

/** A job envelope the worker will trust: signed with the test cloud key, for device dev_r. */
function envelopeFor(cloudKey: KeyPairPem, accountId: string): JobEnvelope {
  const payload = { account: { account_id: accountId, platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', expected_handle: 'x' } };
  const base = {
    envelope_version: 1 as const,
    job_id: 'job_r1',
    operation_id: 'op_r1',
    kind: 'SYNC_INBOX' as const,
    tenant_id: 'ten_r',
    dealership_id: 'dlr_r',
    device_id: 'dev_r',
    account_id: accountId,
    attempt_no: 1,
    payload,
    payload_hash: sha256Hex(canonicalJson(payload)),
  };
  const lease = signLease(defaultConfig(cloudKey), {
    job_id: base.job_id,
    attempt_no: 1,
    device_id: 'dev_r',
    account_id: accountId,
    operation_id: 'op_r1',
    payload_hash: base.payload_hash,
    issued_at: '2026-11-06T10:00:00.000Z',
    expires_at: '2026-11-06T10:01:00.000Z',
  });
  return { ...base, lease };
}

describe('worker runner one controller per account', () => {
  it("never claims for an account with a pending or running sign-in, starts the sign-in only after that account's job is done, then reports what the sign-in saw", async () => {
    const cloudKey = generateEd25519();
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-runner-'));
    let enrollments: EnrollmentRequest[] = [];
    let queued: JobEnvelope | null = envelopeFor(cloudKey, 'acc_ra');
    const claims: string[][] = [];
    const beats: Heartbeat[] = [];
    const client = {
      heartbeat: async (body: Heartbeat) => {
        beats.push(body);
        return {
          server_time: new Date().toISOString(),
          accounts: [
            { account_id: 'acc_ra', platform: 'testmarket', status: 'READY' },
            { account_id: 'acc_rb', platform: 'testmarket', status: 'READY' },
          ],
          enrollments,
        };
      },
      claim: async (ids: string[]) => {
        claims.push(ids);
        const job = queued && ids.includes(queued.account_id) ? queued : null;
        if (job) queued = null;
        return { job };
      },
      complete: async () => ({ state: 'QUEUED' }),
      events: async () => ({ accepted: 1 }),
    } as unknown as CloudClient;

    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    // The job's session check waits until the test lets it go, so the job is "running" for as long as we need.
    const slowAdapter = {
      ...testmarketAdapter,
      checkSession: async () => {
        await jobGate;
        return 'LOGGED_OUT' as const;
      },
    };

    const started: string[] = [];
    let endSession!: (state: SessionState | null) => void;
    const fakeRunEnrollment = (_deps: unknown, req: EnrollmentRequest, signal: AbortSignal) => {
      started.push(req.enrollment_id);
      return new Promise<SessionState | null>((resolve) => {
        endSession = resolve;
        signal.addEventListener('abort', () => resolve(null));
      });
    };

    const runner = new WorkerRunner(
      {
        identity: fakeIdentity(cloudKey.publicKeyPem),
        journal: new Journal(path.join(dir, 'journal.db')),
        client,
        browsers: fakeBrowsers(),
        photos: {} as PhotoCache,
        logger: silentLogger,
        evidenceDir: path.join(dir, 'evidence'),
        leaseMarginMs: 0,
        adapterFor: () => slowAdapter,
        runEnrollment: fakeRunEnrollment,
      },
      { pollMs: 20, heartbeatMs: 40, maxConcurrent: 2, agentVersion: 'test' },
    );
    const reported = (since: number) => beats.slice(since).map((b) => b.accounts.find((a) => a.account_id === 'acc_ra')?.session_state);
    await runner.start();
    try {
      // 1. The job for acc_ra is claimed and is running (held at its session check).
      await until(() => queued === null);
      // 2. The cloud asks for a sign-in on acc_ra while that job runs: the runner waits for the job.
      enrollments = [signInFor('enr_r1', 'acc_ra')];
      await sleep(300);
      expect(started).toEqual([]);
      // 3. The job ends (its check saw LOGGED_OUT); only then does the sign-in start, and nothing is claimed for acc_ra while it runs.
      releaseJob();
      await until(() => started.length === 1);
      expect(started).toEqual(['enr_r1']);
      const during = claims.length;
      await sleep(300);
      const later = claims.slice(during);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((ids) => !ids.includes('acc_ra') && ids.includes('acc_rb'))).toBe(true);
      expect(started).toEqual(['enr_r1']); // listed again by every heartbeat, never started twice
      expect(reported(0)).toContain('LOGGED_OUT'); // what the job's check saw
      // 4. The sign-in ends LOGGED_IN and the cloud no longer lists it: acc_ra is offered for claims again, and the
      //    heartbeat reports the sign-in's answer instead of the job's old LOGGED_OUT.
      enrollments = [];
      const beatsBefore = beats.length;
      endSession('LOGGED_IN');
      await until(() => claims.slice(during).some((ids) => ids.includes('acc_ra')));
      await until(() => reported(beatsBefore).includes('LOGGED_IN'));
    } finally {
      await runner.stop(2_000);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens one sign-in at a time on this computer', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-runner-'));
    let enrollments = [signInFor('enr_s1', 'acc_sa'), signInFor('enr_s2', 'acc_sb')];
    const client = {
      heartbeat: async () => ({
        server_time: new Date().toISOString(),
        accounts: [
          { account_id: 'acc_sa', platform: 'testmarket', status: 'ENROLLING' },
          { account_id: 'acc_sb', platform: 'testmarket', status: 'ENROLLING' },
        ],
        enrollments,
      }),
      claim: async () => ({ job: null }),
      complete: async () => ({ state: 'QUEUED' }),
      events: async () => ({ accepted: 1 }),
    } as unknown as CloudClient;
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const fakeRunEnrollment = (_deps: unknown, req: EnrollmentRequest, signal: AbortSignal) => {
      started.push(req.enrollment_id);
      return new Promise<SessionState | null>((resolve) => {
        finish.set(req.enrollment_id, () => resolve('LOGGED_IN'));
        signal.addEventListener('abort', () => resolve(null));
      });
    };
    const runner = new WorkerRunner(
      {
        identity: fakeIdentity(generateEd25519().publicKeyPem),
        journal: new Journal(path.join(dir, 'journal.db')),
        client,
        browsers: fakeBrowsers(),
        photos: {} as PhotoCache,
        logger: silentLogger,
        evidenceDir: path.join(dir, 'evidence'),
        leaseMarginMs: 0,
        runEnrollment: fakeRunEnrollment,
      },
      { pollMs: 20, heartbeatMs: 40, maxConcurrent: 2, agentVersion: 'test' },
    );
    await runner.start();
    try {
      await until(() => started.length === 1);
      await sleep(300);
      expect(started).toEqual(['enr_s1']); // the second waits while the first is open
      enrollments = enrollments.slice(1); // the cloud stops listing the first one
      finish.get('enr_s1')!();
      await until(() => started.length === 2);
      expect(started).toEqual(['enr_s1', 'enr_s2']);
    } finally {
      await runner.stop(2_000);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
