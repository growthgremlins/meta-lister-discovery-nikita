import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DASHBOARD_COOKIE } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { createLogger } from '../src/shared/log.js';
import {
  CloudToDeviceSchema,
  DeviceEnrollmentMessageSchema,
  EXTENSION_ACTIVATION_SETTING,
  extensionActivationSetting,
  extensionActivationUrlProblem,
  PROTOCOL_VERSION,
  ViewerMessageSchema,
  type AccountTarget,
  type DeviceEnrollmentMessage,
  type EnrollmentRequest,
} from '../src/shared/protocol.js';
import { facebookAdapter } from '../src/worker/adapters/facebook.js';
import type { BrowserSupervisor } from '../src/worker/browser.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import { EnrollmentSession, runEnrollment, signInPageAllowed, type EnrollmentLimits, type EnrollmentTransport } from '../src/worker/enrollment.js';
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
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession, type SocketPeer } from './helpers/enrollment.js';

/*
 * Task sgn-3: the sign-in viewer can open one pinned extension activation page in the sign-in tab, so the salesperson
 * types their own access key there. SIMULATED: the extension here is a tiny fake this test writes itself (a fixed
 * manifest key gives it a fixed id), and every Facebook page comes from the local fake in test/fixtures/facebook-fake.
 * Nothing here loads, runs or says anything about the real Dreidas Market Lister extension (a Cycle 3 item, NOT RUN),
 * and nothing contacts facebook.com, a Meta host or any other outside host.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const FB_ON = { META_LISTER_FACEBOOK_SIGN_IN: 'enabled' };
const FB_LOGIN = 'https://www.facebook.com/login/';
const PAGE_PATH = 'src/bridge/activate.html';
/** TEST FIXTURE: a made-up access key. Only the viewer types it, like a person, into the fake activation page. */
const ACCESS_KEY = 'DREIDAS-TEST-KEY-7Q4Z-NOT-REAL-91XK';
const VIEWPORT = { width: 1280, height: 900 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** sgn-4: the two navigation kinds have their own budget of one move per two seconds; waiting this long refills it. */
const NAV_REFILL_MS = 2_200;
/** A short log line about a dropped move: it names the kind only, never an address. */
const NAV_DROPPED = 'sign-in navigation dropped';

/** Records every page.goto the session asks of this tab (test only); an optional gate holds each one until released. */
function countGotos(p: Page, gate?: Promise<void>): string[] {
  const calls: string[] = [];
  const original = p.goto.bind(p);
  p.goto = (async (url: string, options?: Parameters<Page['goto']>[1]) => {
    calls.push(url);
    if (gate) await gate;
    return original(url, options);
  }) as Page['goto'];
  return calls;
}

/** Ten navigation messages, the two kinds mixed, as from ten fast clicks. */
const tenNavigations = () => Array.from({ length: 10 }, (_, i) => ({ type: i % 2 === 0 ? 'open_activation' : 'back_to_sign_in' }));

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(25);
  }
}

/** Chrome's extension id for a manifest key: the first 32 hex digits of the key's SHA-256, written with a-p. */
function extensionIdFor(der: Buffer): string {
  return [...createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/** Writes a tiny unpacked extension with a fixed key, so its id is known before Chrome loads it. */
function writeFakeExtension(dir: string, name: string): string {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  mkdirSync(path.join(dir, 'src', 'bridge'), { recursive: true });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version: '1.0.0', key: der.toString('base64') }));
  // A password box over the whole page, so a click anywhere on the picture lands in it.
  const page = (title: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0">` +
    `<p id="title">${title}</p><input id="key" type="password" autocomplete="off" ` +
    `style="position:fixed;left:0;top:0;width:100vw;height:100vh;font-size:40px;border:0"></body></html>`;
  writeFileSync(path.join(dir, PAGE_PATH), page(`${name} activation`));
  writeFileSync(path.join(dir, 'src', 'bridge', 'other.html'), page(`${name} other page`));
  return extensionIdFor(der);
}

class FakeTransport implements EnrollmentTransport {
  readonly controls: DeviceEnrollmentMessage[] = [];
  /** Where the tab was each time a picture went out. */
  readonly frameUrls: string[] = [];
  constructor(private readonly page: () => Page | null) {}
  sendFrame(): boolean {
    this.frameUrls.push(this.page()?.url() ?? '');
    return true;
  }
  sendControl(message: DeviceEnrollmentMessage): void {
    this.controls.push(message);
  }
  blocked(): number {
    let blocked = 0;
    for (const m of this.controls) if (m.type === 'page') blocked = m.blocked;
    return blocked;
  }
}

const fbAccount = (over: Partial<AccountTarget> = {}): AccountTarget => ({
  account_id: 'acc_fb_ext',
  platform: 'facebook_marketplace',
  platform_base_url: 'https://www.facebook.com',
  expected_handle: FAKE_FB_USER.vanity,
  ...over,
});

const limits: EnrollmentLimits = { idleMs: 60_000, maxMs: 120_000, maxFps: 8, inputPerSecond: 40, inputBurst: 80 };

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
  const copy = path.join(tmpdir(), `meta-lister-ext-login-data-${process.pid}-${Date.now()}.db`);
  copyFileSync(loginDataFile, copy);
  const db = new DatabaseSync(copy);
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM logins').get() as { n: number } | undefined)?.n ?? 0);
  } finally {
    db.close();
    rmSync(copy, { force: true });
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

let root: string;
let profileDir: string;
let fake: FakeFacebook;
let context: BrowserContext;
let mapping: FakeFacebookMapping;
let idA: string;
let idB: string;
let URL_A: string;
let URL_B: string;
const processOutput: string[] = [];
let restoreOutput: () => void = () => undefined;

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

beforeAll(async () => {
  restoreOutput = captureProcessOutput();
  root = mkdtempSync(path.join(tmpdir(), 'meta-lister-ext-activation-'));
  profileDir = path.join(root, 'profile');
  const extA = path.join(root, 'ext-a');
  const extB = path.join(root, 'ext-b');
  idA = writeFakeExtension(extA, 'fake-a');
  idB = writeFakeExtension(extB, 'fake-b');
  URL_A = `chrome-extension://${idA}/${PAGE_PATH}`;
  URL_B = `chrome-extension://${idB}/${PAGE_PATH}`;
  fake = await startFakeFacebook();
  // TEST ONLY: two fake extensions in the account's browser. Chromium's own headless mode loads unpacked extensions.
  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    channel: 'chromium',
    args: [...fakeLaunchArgs(fake), `--disable-extensions-except=${extA},${extB}`, `--load-extension=${extA},${extB}`],
    ...FAKE_CONTEXT_OPTIONS,
    viewport: VIEWPORT,
  });
  mapping = await mapFakeFacebook(context);
}, 60_000);

afterAll(async () => {
  restoreOutput();
  await context?.close();
  await fake?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('the setting', () => {
  const ID = 'abcdefghijklmnopabcdefghijklmnop';

  it('is off when absent and accepts exactly chrome-extension://<32 letters a-p>/<path>.html', () => {
    expect(EXTENSION_ACTIVATION_SETTING).toBe('META_LISTER_EXTENSION_ACTIVATION_URL');
    expect(extensionActivationSetting({})).toEqual({ url: null, problem: null });
    for (const good of [
      `chrome-extension://${ID}/${PAGE_PATH}`,
      `chrome-extension://${ID}/activate.html`,
      `chrome-extension://${ID}/a/b_c/d-e/Page_1.html`,
    ]) {
      expect(extensionActivationUrlProblem(good), good).toBeNull();
      expect(extensionActivationSetting({ [EXTENSION_ACTIVATION_SETTING]: good })).toEqual({ url: good, problem: null });
    }
  });

  it.each([
    ['empty', ''],
    ['wrong id length', `chrome-extension://${ID.slice(1)}/${PAGE_PATH}`],
    ['id too long', `chrome-extension://${ID}a/${PAGE_PATH}`],
    ['letters outside a-p', `chrome-extension://${ID.slice(1)}q/${PAGE_PATH}`],
    ['upper-case id', `chrome-extension://${ID.toUpperCase()}/${PAGE_PATH}`],
    ['dot dot', `chrome-extension://${ID}/src/../activate.html`],
    ['empty segment', `chrome-extension://${ID}/src//bridge/activate.html`],
    ['leading empty segment', `chrome-extension://${ID}//activate.html`],
    ['query', `chrome-extension://${ID}/${PAGE_PATH}?x=1`],
    ['empty query', `chrome-extension://${ID}/${PAGE_PATH}?`],
    ['fragment', `chrome-extension://${ID}/${PAGE_PATH}#x`],
    ['percent-encoding', `chrome-extension://${ID}/src/bridge/act%69vate.html`],
    ['not .html', `chrome-extension://${ID}/src/bridge/activate.js`],
    ['.htm', `chrome-extension://${ID}/src/bridge/activate.htm`],
    ['dot in a folder', `chrome-extension://${ID}/src.v1/activate.html`],
    ['two dots in the name', `chrome-extension://${ID}/src/activate.min.html`],
    ['only .html', `chrome-extension://${ID}/.html`],
    ['no path', `chrome-extension://${ID}/`],
    ['trailing slash', `chrome-extension://${ID}/${PAGE_PATH}/`],
    ['backslash', `chrome-extension://${ID}/src\\activate.html`],
    ['space', `chrome-extension://${ID}/src/acti vate.html`],
    ['another scheme', `https://${ID}/${PAGE_PATH}`],
    ['chrome://', 'chrome://settings/activate.html'],
    ['a port', `chrome-extension://${ID}:1/${PAGE_PATH}`],
    ['user info', `chrome-extension://u@${ID}/${PAGE_PATH}`],
    ['leading space', ` chrome-extension://${ID}/${PAGE_PATH}`],
    ['trailing newline', `chrome-extension://${ID}/${PAGE_PATH}\n`],
  ])('refuses %s', (_name, bad) => {
    expect(extensionActivationUrlProblem(bad)).not.toBeNull();
    expect(extensionActivationSetting({ [EXTENSION_ACTIVATION_SETTING]: bad })).toMatchObject({ url: null, problem: expect.any(String) });
  });
});

describe('the new viewer messages', () => {
  it('are two plain kinds with no fields, both ways through the relay, and the worker can report the feature', () => {
    for (const type of ['open_activation', 'back_to_sign_in']) {
      expect(ViewerMessageSchema.parse({ type })).toEqual({ type });
      expect(CloudToDeviceSchema.parse({ type })).toEqual({ type });
      // No address travels with them: the worker's own setting is the only target.
      expect(ViewerMessageSchema.safeParse({ type, url: 'chrome-extension://x/y.html' }).success).toBe(false);
      expect(CloudToDeviceSchema.safeParse({ type, url: 'chrome://settings' }).success).toBe(false);
    }
    expect(DeviceEnrollmentMessageSchema.parse({ type: 'features', extension_activation: true })).toEqual({ type: 'features', extension_activation: true });
    expect(DeviceEnrollmentMessageSchema.safeParse({ type: 'features', extension_activation: true, url: 'x' }).success).toBe(false);
    // The old "ready" stays exactly as it was, so an older cloud still understands a new worker.
    expect(DeviceEnrollmentMessageSchema.safeParse({ type: 'ready', extension_activation: true }).success).toBe(false);
  });
});

describe('the navigation guard admits exactly one extension page', () => {
  const ID = 'abcdefghijklmnopabcdefghijklmnop';
  const URL = `chrome-extension://${ID}/${PAGE_PATH}`;
  const origins = new Set(['https://www.facebook.com']);

  it('admits the configured page and the Facebook origin, and nothing else', () => {
    expect(signInPageAllowed(URL, origins, URL)).toBe(true);
    expect(signInPageAllowed(FB_LOGIN, origins, URL)).toBe(true);
    expect(signInPageAllowed('chrome-error://chromewebdata/', origins, URL)).toBe(true);
    // Without the setting the same page is blocked.
    expect(signInPageAllowed(URL, origins, null)).toBe(false);
  });

  it.each([
    ['one letter of the id changed', `chrome-extension://${ID.slice(0, -1)}o/${PAGE_PATH}`],
    ['another extension at the same path', `chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/${PAGE_PATH}`],
    ['another page of the same extension', `chrome-extension://${ID}/src/bridge/other.html`],
    ['the path in other case', `chrome-extension://${ID}/src/bridge/Activate.html`],
    ['a longer path', `chrome-extension://${ID}/x/${PAGE_PATH}`],
    ['a shorter path', `chrome-extension://${ID}/activate.html`],
    ['the extension root', `chrome-extension://${ID}/`],
    ['with a query', `${URL}?key=1`],
    ['with a fragment', `${URL}#x`],
    ['with an empty fragment', `${URL}#`],
    ['a trailing slash', `${URL}/`],
    ['percent-encoded', `chrome-extension://${ID}/src/bridge/act%69vate.html`],
    ['chrome://settings', 'chrome://settings/'],
    ['chrome://extensions', 'chrome://extensions/'],
    ['chrome://version', 'chrome://version/'],
    ['the same path over https', `https://${ID}/${PAGE_PATH}`],
    ['about:blank', 'about:blank'],
  ])('blocks %s', (_name, url) => {
    expect(signInPageAllowed(url, origins, URL)).toBe(false);
  });
});

describe('in the account browser, with two fake extensions loaded (SIMULATED)', () => {
  let transport: FakeTransport;
  let session: EnrollmentSession;
  let page: Page;
  const lines: string[] = [];

  function open(extensionActivationUrl: string | null, account = fbAccount(), sessionLimits: EnrollmentLimits = limits): EnrollmentSession {
    transport = new FakeTransport(() => session?.currentPage ?? null);
    return new EnrollmentSession({
      context,
      account,
      adapter: facebookAdapter,
      transport,
      limits: sessionLimits,
      logger: createLogger({ svc: 'ext-test' }, (line) => lines.push(line)),
      facebookSignIn: true,
      extensionActivationUrl,
    });
  }

  async function startWith(extensionActivationUrl: string | null, sessionLimits: EnrollmentLimits = limits): Promise<void> {
    session = open(extensionActivationUrl, fbAccount(), sessionLimits);
    await session.start();
    page = session.currentPage!;
    await session.handle({ type: 'viewer', connected: true });
  }

  /** The test itself moves the tab (standing in for a link, a script or another program), then waits for the guard. */
  async function forceTo(url: string): Promise<void> {
    const before = transport.blocked();
    await page.goto(url, { timeout: 10_000 }).catch(() => undefined);
    await until(() => transport.blocked() > before);
    await until(() => page.url() === FB_LOGIN);
  }

  afterEach(async () => {
    await session?.stop('TEST_OVER');
  });

  it('with the setting absent: no feature, the new kinds do nothing, and the extension page is blocked', async () => {
    await startWith(null);
    expect(session.extensionActivation).toBe(false);
    await session.handle({ type: 'open_activation' });
    await session.handle({ type: 'back_to_sign_in' });
    await sleep(300);
    expect(page.url()).toBe(FB_LOGIN);
    await forceTo(URL_A);
    expect(transport.frameUrls.filter((u) => u.startsWith('chrome-extension://'))).toEqual([]);
  });

  it('is on only for a Facebook sign-in, never for testmarket or a session check', () => {
    expect(open(URL_A).extensionActivation).toBe(true);
    const testmarket = fbAccount({ platform: 'testmarket', platform_base_url: 'http://127.0.0.1:9' });
    expect(open(URL_A, testmarket).extensionActivation).toBe(false);
    const check = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport: new FakeTransport(() => null),
      limits,
      logger: createLogger({ svc: 'ext-test' }, (line) => lines.push(line)),
      facebookSignIn: true,
      extensionActivationUrl: URL_A,
      mode: 'session_check',
    });
    expect(check.extensionActivation).toBe(false);
    // A malformed value never turns it on, even when handed straight to the session.
    expect(open(`${URL_A}?x=1`).extensionActivation).toBe(false);
  });

  it('opens exactly the configured page, takes typing there, and goes back to Facebook sign-in', async () => {
    await startWith(URL_A);
    expect(session.extensionActivation).toBe(true);
    await session.handle({ type: 'open_activation' });
    await until(() => page.url() === URL_A);
    expect(await page.textContent('#title')).toBe('fake-a activation');
    const framesBefore = transport.frameUrls.length;
    await session.handle({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await session.handle({ type: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await session.handle({ type: 'text', text: ACCESS_KEY });
    expect(await page.inputValue('#key')).toBe(ACCESS_KEY);
    await until(() => transport.frameUrls.slice(framesBefore).includes(URL_A)); // the viewer sees the page
    await sleep(NAV_REFILL_MS); // a person types a key for longer than the navigation budget's two seconds (sgn-4)
    await session.handle({ type: 'back_to_sign_in' });
    await until(() => page.url() === FB_LOGIN);
    expect(transport.blocked()).toBe(0);
    // Every picture showed Facebook (the fake) or the one configured page.
    for (const url of transport.frameUrls) expect(url === URL_A || url.startsWith('https://www.facebook.com/'), url).toBe(true);
    expect(lines.join('\n')).not.toContain(ACCESS_KEY);
  });

  it.each([
    ['another extension at the same path', () => URL_B],
    ['another page of the same extension', () => `chrome-extension://${idA}/src/bridge/other.html`],
    ['the configured page with a query', () => `${URL_A}?key=1`],
    ['the configured page with a fragment', () => `${URL_A}#x`],
  ])('blocks %s and sends the tab back to sign-in', async (_name, target) => {
    await startWith(URL_A);
    await forceTo(target());
    for (const url of transport.frameUrls) expect(url === URL_A || url.startsWith('https://www.facebook.com/'), url).toBe(true);
  });

  it('ten rapid open_activation or back_to_sign_in messages cause at most one or two page loads (sgn-4)', async () => {
    await startWith(URL_A);
    const gotos = countGotos(page);
    const linesBefore = lines.length;
    // Ten clicks in one go: the first moves the tab, the rest find it moving or the budget spent, and are dropped.
    await Promise.all(tenNavigations().map((msg) => session.handle(msg)));
    expect(gotos).toEqual([URL_A]);
    // Ten more, each sent only after the previous one was handled: nothing is pending, so only the budget holds them.
    for (const msg of tenNavigations()) await session.handle(msg);
    // Dropped, not queued: nothing moves later either.
    await sleep(500);
    expect(gotos.length).toBeLessThanOrEqual(2);
    const dropped = lines.slice(linesBefore).filter((line) => line.includes(NAV_DROPPED));
    expect(dropped.length).toBeGreaterThanOrEqual(1);
    for (const line of dropped) {
      expect(line).not.toContain(idA);
      expect(line).not.toContain('chrome-extension');
      expect(line).not.toContain('facebook.com');
      expect(line).not.toContain(ACCESS_KEY);
    }
  });

  it('drops a navigation sent while one is pending, without queueing it, and takes the next one after (sgn-4)', async () => {
    // A roomy budget here, so only the pending move can be the reason for the drop.
    await startWith(URL_A, { ...limits, navigationPerSecond: 100, navigationBurst: 100 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gotos = countGotos(page, gate);
    const linesBefore = lines.length;
    const first = session.handle({ type: 'open_activation' });
    await until(() => gotos.length === 1);
    void session.handle({ type: 'back_to_sign_in' });
    void session.handle({ type: 'open_activation' });
    await sleep(200);
    expect(gotos).toEqual([URL_A]);
    release();
    await first;
    expect(page.url()).toBe(URL_A);
    await sleep(300);
    expect(gotos).toEqual([URL_A]); // the two repeats were dropped, not run after the first
    const dropped = lines.slice(linesBefore).filter((line) => line.includes(NAV_DROPPED));
    expect(dropped.length).toBeGreaterThanOrEqual(1);
    expect(dropped.join('\n')).toContain('pending');
    expect(dropped.join('\n')).not.toContain('chrome-extension');
    // Once the move has finished, the next one is taken.
    await session.handle({ type: 'back_to_sign_in' });
    expect(gotos).toEqual([URL_A, FB_LOGIN]);
    await until(() => page.url() === FB_LOGIN);
  });

  it('keeps typing and clicks on the general budget: a repeat "Open the Dreidas extension" mid-key changes nothing (sgn-4)', async () => {
    // A navigation budget that does not refill during the test, so the result never depends on this machine's speed.
    await startWith(URL_A, { ...limits, navigationPerSecond: 0.01, navigationBurst: 1 });
    await session.handle({ type: 'open_activation' });
    await until(() => page.url() === URL_A);
    const gotos = countGotos(page);
    await session.handle({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await session.handle({ type: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    // Half the key, ten navigation clicks, the other half: one character per message, all in one go.
    const key = ACCESS_KEY + ACCESS_KEY;
    const half = Math.floor(key.length / 2);
    const typed = (part: string) => [...part].map((text) => ({ type: 'text', text }));
    const started = Date.now();
    await Promise.all([...typed(key.slice(0, half)), ...tenNavigations(), ...typed(key.slice(half))].map((msg) => session.handle(msg)));
    expect(gotos).toEqual([]);
    expect(page.url()).toBe(URL_A);
    expect(await page.inputValue('#key')).toBe(key); // every character landed, none was wiped or skipped
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(lines.join('\n')).not.toContain(ACCESS_KEY);
  });

  it('blocks a move from the configured page to another page of the same extension', async () => {
    await startWith(URL_A);
    await session.handle({ type: 'open_activation' });
    await until(() => page.url() === URL_A);
    const before = transport.blocked();
    await page.evaluate(() => {
      location.href = 'other.html';
    });
    await until(() => transport.blocked() > before);
    await until(() => page.url() === FB_LOGIN);
  });

  it('never shows a chrome:// page', async () => {
    await startWith(URL_A);
    for (const target of ['chrome://version/', 'chrome://settings/', 'chrome://extensions/']) {
      await page.goto(target, { timeout: 10_000 }).catch(() => undefined);
      await sleep(300);
      expect(page.url().startsWith('chrome://'), page.url()).toBe(false);
    }
    expect(transport.frameUrls.filter((u) => u.startsWith('chrome://'))).toEqual([]);
  });

  it('let no request leave this machine', () => {
    expect(mapping.leaks).toEqual([]);
    expect(mapping.answered.filter((u) => !isFakeOrLocal(u) && !u.startsWith('chrome-extension://'))).toEqual([]);
  });
});

describe('end to end through the cloud relay and the dashboard viewer (SIMULATED)', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;
  let accountId: string;
  let deps: ExecutorDeps;
  let heartbeat: () => Promise<EnrollmentRequest[]>;
  let dashboard: Browser;
  const cloudLog: string[] = [];
  const workerLog: string[] = [];

  beforeAll(async () => {
    t = await openTestCloud({ facebookSignIn: true });
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    server = await startCloudServer({
      cloud: t.cloud,
      port,
      host: '127.0.0.1',
      reaperIntervalMs: 250,
      logger: createLogger({ svc: 'cloud' }, (line) => cloudLog.push(line)),
      // TEST ONLY: plain http to loopback, so the link page can be fetched here.
      remoteSignIn: { origin, allowLoopbackHttp: true },
    });
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'ext-box' });
    const identity = await CloudClient.pair(server.url, code, { agentVersion: 'test' });
    const client = new CloudClient(identity);
    heartbeat = async () => (await client.heartbeat({ agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] })).enrollments ?? [];
    await heartbeat();
    deps = {
      identity,
      client,
      browsers: { context: async () => context, state: () => 'RUNNING' } as unknown as BrowserSupervisor,
      logger: createLogger({ svc: 'worker' }, (line) => workerLog.push(line)),
      journal: {} as Journal,
      photos: {} as PhotoCache,
      evidenceDir: path.join(root, 'worker-evidence'),
      leaseMarginMs: 0,
    };
    const login = await fetch(`${server.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
    });
    const token = ((await login.json()) as Json).token;
    const created = await fetch(`${server.url}/v1/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        device_id: identity.device_id,
        display_name: 'Jane Seller',
        platform: 'facebook_marketplace',
        platform_base_url: 'https://www.facebook.com',
        external_handle: FAKE_FB_USER.vanity,
      }),
    });
    expect(created.status).toBe(201);
    accountId = ((await created.json()) as Json).account_id;
    dashboard = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await dashboard?.close();
    await server?.close();
    await t?.close();
  });

  /** Staff press "Start sign-in"; the worker picks the request up from its heartbeat. */
  async function startSignIn(): Promise<EnrollmentRequest> {
    const start = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: staff.csrf }).toString(),
    });
    expect(start.status).toBe(303);
    const deadline = Date.now() + 20_000;
    let request: EnrollmentRequest | undefined;
    while (!(request = (await heartbeat()).find((r) => r.account.account_id === accountId))) {
      if (Date.now() > deadline) throw new Error('the sign-in never reached the worker');
      await sleep(100);
    }
    return request;
  }

  async function staffPage(): Promise<Page> {
    const browserContext = await dashboard.newContext({ viewport: { width: 1400, height: 1200 } });
    await browserContext.addCookies([{ name: DASHBOARD_COOKIE, value: encodeURIComponent(staff.sessionToken), url: server.url }]);
    const page = await browserContext.newPage();
    await page.goto(`${server.url}/admin/accounts/${accountId}/enroll`);
    return page;
  }

  const signInTab = () => context.pages().find((p) => p.url() === FB_LOGIN || p.url() === URL_A);

  it('shows "Open the Dreidas extension", opens exactly that page, takes the key and comes back', { timeout: 120_000 }, async () => {
    const request = await startSignIn();
    const run = runEnrollment(deps, request, new AbortController().signal, { env: { ...FB_ON, [EXTENSION_ACTIVATION_SETTING]: URL_A } });
    const page = await staffPage();
    try {
      const openButton = page.locator('[data-testid=enroll-extension]');
      const backButton = page.locator('[data-testid=enroll-sign-in-start]');
      await openButton.waitFor({ state: 'visible', timeout: 60_000 });
      expect(await openButton.textContent()).toBe('Open the Dreidas extension');
      await openButton.click();
      await until(() => signInTab()?.url() === URL_A, 30_000);
      // The salesperson clicks the picture and types the key, like a person, in the dashboard page.
      await page.locator('#enroll-screen').click({ position: { x: 300, y: 300 } });
      await page.keyboard.type(ACCESS_KEY, { delay: 5 });
      await until(async () => (await signInTab()!.inputValue('#key')) === ACCESS_KEY, 30_000);
      await sleep(NAV_REFILL_MS); // the relay's navigation budget allows one move per two seconds (sgn-4)
      await backButton.click();
      await until(() => signInTab()?.url() === FB_LOGIN, 30_000);
      await page.locator('[data-testid=enroll-cancel]').click();
    } finally {
      await page.context().close();
    }
    expect(await run).toBeNull();
    expect(workerLog.join('\n')).not.toMatch(/extension activation setting refused/);
  });

  it('the relay gives the two navigation kinds their own small budget: repeats are dropped with "slow down" (sgn-4)', { timeout: 120_000 }, async () => {
    const request = await startSignIn();
    const run = runEnrollment(deps, request, new AbortController().signal, { env: { ...FB_ON, [EXTENSION_ACTIVATION_SETTING]: URL_A } });
    const viewer = await openViewer(server.url, request.enrollment_id, staff, await viewerTicket(server.url, request.enrollment_id, staff));
    try {
      await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY' && m.extension_activation === true, 60_000);
      const tab = signInTab()!;
      const moves: string[] = [];
      tab.on('framenavigated', (frame) => {
        if (frame === tab.mainFrame()) moves.push(frame.url());
      });
      const cloudBefore = cloudLog.length;
      const since = viewer.messages.length;
      for (const msg of tenNavigations()) viewer.send(msg);
      await viewer.waitFor((m) => m.type === 'status' && m.code === 'SLOW_DOWN', 10_000, since);
      await until(() => tab.url() === URL_A, 30_000);
      await sleep(1_000);
      expect(moves.length).toBeGreaterThanOrEqual(1);
      expect(moves.length).toBeLessThanOrEqual(2);
      const dropped = cloudLog.slice(cloudBefore).filter((line) => line.includes(NAV_DROPPED));
      expect(dropped.length).toBeGreaterThanOrEqual(1);
      for (const line of dropped) {
        expect(line).not.toContain('chrome-extension');
        expect(line).not.toContain('facebook.com');
      }
      // Typing through the relay is not slowed: one character per message, all of them land.
      viewer.send({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
      viewer.send({ type: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
      for (const text of ACCESS_KEY) viewer.send({ type: 'text', text });
      await until(async () => (await tab.inputValue('#key')) === ACCESS_KEY, 30_000);
    } finally {
      // Ends the sign-in even when a check above failed, so the next test starts from a free account.
      viewer.send({ type: 'cancel' });
      await viewer.waitFor((m) => m.type === 'ended', 30_000).finally(() => viewer.close());
    }
    await run;
  });

  it('with the setting absent: no button, and the relay drops the new kinds', { timeout: 120_000 }, async () => {
    const request = await startSignIn();
    const run = runEnrollment(deps, request, new AbortController().signal, { env: FB_ON });
    let viewer: SocketPeer | undefined;
    try {
      const page = await staffPage();
      try {
        await page.locator('#enroll-status', { hasText: 'Ready.' }).waitFor({ timeout: 60_000 });
        await sleep(300);
        expect(await page.locator('[data-testid=enroll-extension]').isVisible()).toBe(false);
        expect(await page.locator('[data-testid=enroll-sign-in-start]').isVisible()).toBe(false);
      } finally {
        await page.context().close();
      }
      viewer = await openViewer(server.url, request.enrollment_id, staff, await viewerTicket(server.url, request.enrollment_id, staff));
      const ready = await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 30_000);
      expect(ready.extension_activation).toBeUndefined();
      viewer.send({ type: 'open_activation' });
      await sleep(800);
      expect(signInTab()?.url()).toBe(FB_LOGIN);
    } finally {
      // Ends the sign-in even when a check above failed, so the next test starts from a free account.
      viewer ??= await openViewer(server.url, request.enrollment_id, staff, await viewerTicket(server.url, request.enrollment_id, staff));
      const open = viewer;
      open.send({ type: 'cancel' });
      await open.waitFor((m) => m.type === 'ended', 30_000).finally(() => open.close());
    }
    await run;
  });

  it('refuses a malformed setting with a clear log line and runs the sign-in without the feature', { timeout: 120_000 }, async () => {
    const request = await startSignIn();
    const bad = `chrome-extension://${idA}/src/../activate.html`;
    const run = runEnrollment(deps, request, new AbortController().signal, { env: { ...FB_ON, [EXTENSION_ACTIVATION_SETTING]: bad } });
    const viewer = await openViewer(server.url, request.enrollment_id, staff, await viewerTicket(server.url, request.enrollment_id, staff));
    try {
      const ready = await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 60_000);
      expect(ready.extension_activation).toBeUndefined();
      viewer.send({ type: 'open_activation' });
      await sleep(800);
      expect(signInTab()?.url()).toBe(FB_LOGIN);
      viewer.send({ type: 'cancel' });
      await viewer.waitFor((m) => m.type === 'ended', 30_000);
    } finally {
      await viewer.close();
    }
    await run;
    const refused = workerLog.filter((line) => line.includes('extension activation setting refused'));
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(refused.join('\n')).toContain(EXTENSION_ACTIVATION_SETTING);
  });

  it('has the same two buttons, hidden until the worker reports the feature, on the one-time link page', async () => {
    const res = await fetch(`${server.url}/remote-sign-in`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/<button type="button" id="link-extension" data-testid="link-extension" hidden>Open the Dreidas extension<\/button>/);
    expect(html).toMatch(/<button type="button" id="link-sign-in-start" data-testid="link-sign-in-start" hidden>Back to Facebook sign-in<\/button>/);
  });

  it('kept the typed access key nowhere outside the profile', async () => {
    expect(workerLog.join('\n')).toContain('sign-in session open'); // the worker log really was captured
    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    expect(tables.length).toBeGreaterThan(5);
    for (const { table_name } of tables) {
      expect(JSON.stringify(await t.cloud.db.query(`SELECT * FROM ${table_name}`)), `table ${table_name}`).not.toContain(ACCESS_KEY);
    }
    for (const log of [cloudLog.join('\n'), workerLog.join('\n'), processOutput.join('')]) expect(log).not.toContain(ACCESS_KEY);
    await context.close(); // flushes the profile; afterAll's close is then a no-op
    const utf8 = Buffer.from(ACCESS_KEY, 'utf8');
    const utf16 = Buffer.from(ACCESS_KEY, 'utf16le');
    const files = filesUnder(root).filter((file) => !file.startsWith(profileDir + path.sep));
    expect(files.length).toBeGreaterThan(3);
    expect(
      files.filter((file) => {
        const bytes = readFileSync(file);
        return bytes.includes(utf8) || bytes.includes(utf16);
      }),
    ).toEqual([]);
    expect(savedPasswords(path.join(profileDir, 'Default', 'Login Data'))).toBe(0);
  });
});
