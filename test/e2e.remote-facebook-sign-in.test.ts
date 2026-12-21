import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNED_IN_SCREEN } from '../src/cloud/dashboard/words.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { remoteSignInOriginProblem } from '../src/cloud/services/sign-in-links.js';
import { createLogger } from '../src/shared/log.js';
import { facebookSignInEnabled } from '../src/shared/protocol.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_TWO_FACTOR_PATH,
  fakeLaunchArgs,
  startFakeFacebook,
  throwawayCertificate,
  type FakeFacebook,
  type FakeUser,
} from './fixtures/facebook-fake/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { killTree, sleep } from './helpers/stack.js';
import { startPathLimitedProxy, type PathLimitedProxy } from './tools/path-limited-proxy.js';

/**
 * Task e2e-3, end to end with real processes on this PC. SIMULATED: every result here is about local fakes, never about
 * Facebook, Tailscale or a real dealership box.
 *
 *  - The cloud runs with META_LISTER_FACEBOOK_SIGN_IN=enabled and META_LISTER_REMOTE_SIGN_IN_ORIGIN set to a made-up
 *    public origin (PUBLIC_ORIGIN). That origin is served by test/tools/path-limited-proxy.ts, which stands in for the
 *    planned Tailscale Funnel exposure (NOT RUN; Funnel stays off): only /remote-sign-in/ reaches the cloud.
 *  - The worker is the real worker process (src/worker/main.ts), paired with the cloud, with
 *    META_LISTER_FACEBOOK_SIGN_IN=enabled. Its own, unchanged browser launcher gets the test-only host mapping from
 *    test/fixtures/facebook-fake/worker-preload.ts: www.facebook.com is the local fake, every other name resolves to
 *    nothing. No request can reach the real facebook.com, any Meta host or Tailscale.
 *  - The salesperson is a second Playwright browser that knows only PUBLIC_ORIGIN (every other name resolves to
 *    nothing there too). It never opens the staff origin.
 *
 * Every password, code and profile id below is a TEST FIXTURE for the local fake; nothing is a real credential.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const execFileAsync = promisify(execFile);
const PUBLIC_HOST = 'dreidas-signin.fake-tailnet.test';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
/** The cloud's settings as the pilot sets them in its environment (src/cloud/main.ts reads the same names). */
const CLOUD_SETTINGS = { META_LISTER_FACEBOOK_SIGN_IN: 'enabled', META_LISTER_REMOTE_SIGN_IN_ORIGIN: PUBLIC_ORIGIN };
const NODE = ['--disable-warning=ExperimentalWarning', '--import', 'tsx'];
const WORKER_MAIN = path.resolve('src/worker/main.ts');
const PRELOAD = pathToFileURL(path.resolve('test/fixtures/facebook-fake/worker-preload.ts')).href;
const VIEWPORT = { width: 1280, height: 900 };
/** Between keys, under the relay's input limit (ENROLLMENT_INPUT_RATE, 40 a second with a key down and up each). */
const TYPING_DELAY_MS = 100;
const NOT_VALID = 'This link does not work.';
const NOT_SIGNED_IN_YET = 'You are not signed in yet';
const DONE = 'Done. You are signed in.';
const CANCELLED = 'Sign-in was cancelled.';
const LINK_ENDED = 'This link has ended.';

/** TEST FIXTURE people the fake knows. */
const JANE: FakeUser = {
  email: 'jane.remote@example.test',
  password: 'TEST-fbfake-pw-Jr7Qx2',
  vanity: 'jane.remote.42',
  id: '100077700011122',
  twoFactorCode: '73915048',
};
/** Signs in fine, but is not who the second account expects. */
const MIA: FakeUser = { email: 'mia.other@example.test', password: 'TEST-fbfake-pw-Mo3Lp8', vanity: 'mia.other.77', id: '100077700033344' };
/** The right password leads to a security check, and /me keeps answering with it. */
const CASEY: FakeUser = {
  email: 'casey.check@example.test',
  password: 'TEST-fbfake-pw-Cc6Tn1',
  vanity: 'casey.check.55',
  id: '100077700055566',
  checkpoint: true,
};
/** The handle the wrong-profile account expects: a person who never signs in here. */
const EXPECTED_BUT_ABSENT = 'bob.expected.11';
/** The handle of the account used for the expired-link and cancel cases; nobody signs in there. */
const DANA = 'dana.later.66';

let evidence: Evidence;
let fake: FakeFacebook;
let t: TestCloud;
let server: CloudServer;
let proxy: PathLimitedProxy;
let salesBrowser: Browser | null = null;
let worker: ChildProcess | null = null;
let workerRuns = 0;
let adminToken: string;
let staff: DashboardSession;
let dataDir: string;
let preloadLog: string;
let deviceId: string;
const accounts: Record<'jane' | 'wrong' | 'check' | 'later', string> = { jane: '', wrong: '', check: '', later: '' };
const cloudLog: string[] = [];
const processOutput: string[] = [];
/** Link tokens and binding secrets the salesperson's browser held. Only for the privacy scan at the end. */
const linkSecrets: string[] = [];
/** Origin and path (no query, no fragment) of every request the salesperson's browser made, and those it was refused. */
const salespersonRequests: string[] = [];
const salespersonRefused: string[] = [];
let restoreOutput: () => void = () => undefined;
let spots: { email: { x: number; y: number }; code: { x: number; y: number } };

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

async function admin(method: string, p: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(server.url + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

/** A dashboard form post by staff, on the staff origin (never through the proxy). */
const dashboardPost = (p: string, fields: Record<string, string> = {}) =>
  fetch(server.url + p, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: staff.csrf, ...fields }).toString(),
  });

const accountRow = async (accountId: string) =>
  (await t.cloud.db.one('SELECT status, status_reason, external_handle FROM accounts WHERE account_id = $1', [accountId]))!;

const enrollmentOf = async (accountId: string) =>
  (await t.cloud.db.one("SELECT enrollment_id, state, end_reason FROM enrollment_sessions WHERE account_id = $1 AND enrollment_id NOT LIKE 'chk_%' ORDER BY created_at DESC LIMIT 1", [
    accountId,
  ]))!;

const auditActions = async (target: string): Promise<{ action: string; data: Json }[]> =>
  (await t.cloud.db.query('SELECT action, data FROM audit_events WHERE target = $1 ORDER BY at, audit_id', [target])) as { action: string; data: Json }[];

function startWorker(): ChildProcess {
  workerRuns++;
  const log = createWriteStream(path.join(evidence.dir, `worker-${workerRuns}.log`));
  const child = spawn(process.execPath, [...NODE, '--import', PRELOAD, WORKER_MAIN, 'run', '--data-dir', dataDir, '--headless', 'true'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      META_LISTER_FACEBOOK_SIGN_IN: 'enabled',
      DREIDAS_TEST_FAKE_FB_PORT: String(fake.port),
      DREIDAS_TEST_PRELOAD_LOG: preloadLog,
      META_LISTER_POLL_MS: '150',
      META_LISTER_HEARTBEAT_MS: '500',
      META_LISTER_LEASE_MARGIN_MS: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32',
  });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  worker = child;
  return child;
}

/** Asks the worker to stop as the service manager would, and waits for the process to be gone. */
async function stopWorker(): Promise<number | null> {
  const child = worker;
  if (!child) return null;
  worker = null;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  if (child.exitCode === null) {
    child.send({ cmd: 'stop' });
    await Promise.race([exited, sleep(30_000)]);
  }
  if (child.exitCode === null && child.signalCode === null) {
    killTree(child.pid!);
    await Promise.race([exited, sleep(5_000)]);
  }
  return child.exitCode;
}

/** For beforeAll, where expect.poll is not allowed. */
async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

const preloadLines = () => (existsSync(preloadLog) ? readFileSync(preloadLog, 'utf8').split('\n').filter(Boolean) : []);

/** Where a person would click on the fake's pages, as a share of the worker browser's size. */
async function fakeSpots(): Promise<typeof spots> {
  const helper = await chromium.launch({ headless: true, args: fakeLaunchArgs(fake) });
  try {
    const page = await helper.newPage({ ...FAKE_CONTEXT_OPTIONS, viewport: VIEWPORT });
    const at = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      return { x: (box.x + box.width / 2) / VIEWPORT.width, y: (box.y + box.height / 2) / VIEWPORT.height };
    };
    await page.goto('https://www.facebook.com/login/');
    const email = await at('#email');
    await page.goto(`https://www.facebook.com${FAKE_TWO_FACTOR_PATH}`);
    const code = await at('#approvals_code');
    return { email, code };
  } finally {
    await helper.close();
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

interface Secret {
  /** What the secret is, for a finding. A finding never holds the secret itself. */
  readonly label: string;
  readonly value: string;
  /** Typed through the relay, so it travels one key (or a short run) per message, never whole. */
  readonly typed: boolean;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** The last word of a value ("relay key T" -> "T", 'relay {"type":"text","text":"T"}' -> "T"), quotes and brackets off. */
const lastWord = (text: string) =>
  (text.split(/[\s=:,;]+/).filter(Boolean).at(-1) ?? '').replace(/^["'`{[(]+/, '').replace(/["'`}\])]+$/, '');

/** Every text value of a JSON value with its field path; text that is itself JSON is opened too. Numbers are not text. */
function textFields(value: unknown, at: string, add: (field: string, text: string) => void, depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string') {
    add(at || '(value)', value);
    const inner = /^\s*[[{]/.test(value) ? parseJson(value) : undefined;
    if (inner !== null && typeof inner === 'object') textFields(inner, `${at}(json)`, add, depth + 1);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) textFields(item, Array.isArray(value) ? `${at}[]` : at ? `${at}.${key}` : key, add, depth + 1);
  }
}

/**
 * Where a secret shows in a run of log lines or table rows (one JSON object or plain text per line), by place and label
 * only, never the secret itself. Any secret whole on one line is a finding. A typed secret reaches the worker one key at a
 * time through the relay ({"type":"text","text":"T"}), so a leak of it can be spread over many lines with no line
 * holding it whole. So for each field (its JSON path, or "plain line" for a line that is not JSON) this joins that
 * field's text values line after line, and joins the last word of each value too (a message such as "relay key T"); it
 * also joins every second value of each run (a key logged on both down and up). A typed secret in any join is a finding.
 */
function secretTraces(source: string, lines: readonly string[], secrets: readonly Secret[]): string[] {
  const found = new Set<string>();
  const runs = new Map<string, string[]>();
  const add = (field: string, text: string) => {
    for (const [name, part] of [
      [field, text],
      [`${field} (last word)`, lastWord(text)],
    ] as const) {
      const run = runs.get(name) ?? [];
      run.push(part);
      runs.set(name, run);
    }
  };
  lines.forEach((line, index) => {
    for (const secret of secrets) if (line.includes(secret.value)) found.add(`${source} line ${index + 1}: ${secret.label}`);
    const parsed = parseJson(line);
    if (parsed !== null && typeof parsed === 'object') textFields(parsed, '', add);
    else if (line.trim()) add('plain line', line.trim());
  });
  const typed = secrets.filter((secret) => secret.typed);
  for (const [field, run] of runs) {
    const joins = [run, run.filter((_, i) => i % 2 === 0), run.filter((_, i) => i % 2 === 1)].map((parts) => parts.join(''));
    for (const secret of typed) if (joins.some((join) => join.includes(secret.value))) found.add(`${source} field ${field}: ${secret.label}, spread over lines`);
  }
  return [...found];
}

/** A raw request through the proxy, as an outside browser would send it: Host is the public name, TLS SNI too. */
function throughProxy(
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string; upgraded: boolean }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port: proxy.port,
      method,
      path: rawPath,
      servername: PUBLIC_HOST,
      rejectUnauthorized: false, // TEST ONLY: the proxy's throwaway certificate
      headers: { host: PUBLIC_HOST, ...headers },
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), upgraded: false }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, body: '', upgraded: true });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The subject name (CN) of the certificate a local TLS server really serves for a name. TEST ONLY: throwaway certificates. */
function servedCertificateName(port: number, servername: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false }, () => {
      const name = socket.getPeerCertificate().subject?.CN;
      socket.end();
      resolve(String(name));
    });
    socket.on('error', reject);
  });
}

const statusText = (page: Page) => page.locator('#link-status').innerText();

interface LinkView {
  context: BrowserContext;
  page: Page;
  errors: string[];
  /** Pictures (binary WebSocket messages) the page received. */
  pictures: () => number;
  /** The screen messages (#493) the page received, in order: false is hidden, true is shown again. */
  screens: () => boolean[];
  /** WebSockets the page opened, and how many of them closed. */
  sockets: () => { opened: number; closed: number };
  token: string;
}

/** The salesperson opens a link in a fresh browser window that knows only the public origin. */
async function openLink(url: string): Promise<LinkView> {
  const context = await salesBrowser!.newContext({ viewport: { width: 1400, height: 1200 }, ignoreHTTPSErrors: true });
  await context.route('**/*', (route, request) => {
    const u = new URL(request.url());
    salespersonRequests.push(`${u.origin}${u.pathname}`);
    if (u.origin === PUBLIC_ORIGIN) return route.continue();
    salespersonRefused.push(`${u.origin}${u.pathname}`);
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  let pictures = 0;
  const screens: boolean[] = [];
  let opened = 0;
  let closed = 0;
  page.on('websocket', (ws) => {
    opened++;
    const u = new URL(ws.url());
    salespersonRequests.push(`${u.protocol}//${u.host}${u.pathname}`);
    ws.on('framereceived', (frame) => {
      if (typeof frame.payload !== 'string') {
        pictures++;
        return;
      }
      const message = JSON.parse(frame.payload) as { type?: string; shown?: boolean };
      if (message.type === 'screen') screens.push(message.shown === true);
    });
    ws.on('close', () => closed++);
  });
  const token = url.split('#')[1] ?? '';
  linkSecrets.push(token);
  await page.goto(url);
  return { context, page, errors, pictures: () => pictures, screens: () => [...screens], sockets: () => ({ opened, closed }), token };
}

/** Waits for the live screen, keeps the binding secret for the privacy scan, and checks the picture is a real picture. */
async function waitForScreen(view: LinkView, label: string): Promise<void> {
  await expect.poll(() => statusText(view.page), { timeout: 120_000, interval: 250 }).toContain('Ready.');
  expect(await view.page.getByTestId('link-account').innerText()).toBe(label);
  expect(new URL(view.page.url()).hash).toBe('');
  const binding = await view.page.evaluate(() => sessionStorage.getItem('dreidas-remote-sign-in-binding'));
  expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
  linkSecrets.push(binding!);
  await expect.poll(() => view.pictures(), { timeout: 30_000, interval: 250 }).toBeGreaterThan(0);
  await expect.poll(() => canvasColours(view.page), { timeout: 30_000, interval: 500 }).toBeGreaterThan(2);
}

/** How many different colours a sample of the link page's canvas holds: more than a blank screen when a frame is drawn. */
const canvasColours = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.getElementById('link-screen') as HTMLCanvasElement;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set<number>();
    for (let i = 0; i < data.length; i += 4 * 61) seen.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
    return seen.size;
  });

/**
 * #493: the tab has left Facebook's sign-in pages, so the box hid the screen. The link page shows the signed-in words
 * in the picture's place, the last picture is wiped, no picture arrives, and "I'm signed in" is still there to press.
 * The fake's news feed is really open in the box meanwhile. Returns the pictures seen so far.
 */
async function expectHiddenScreen(view: LinkView): Promise<number> {
  const cover = view.page.getByTestId('link-cover');
  await expect.poll(() => cover.isVisible(), { timeout: 60_000, interval: 200 }).toBe(true);
  expect(await cover.innerText()).toBe(SIGNED_IN_SCREEN);
  expect(await view.page.locator('#link-screen').isVisible()).toBe(false);
  expect(await canvasColours(view.page)).toBeLessThanOrEqual(1); // wiped, not just covered
  expect(view.screens().at(-1)).toBe(false);
  expect(fake.hits).toContain('GET /'); // the feed did open in the box, out of sight
  const seen = view.pictures();
  await sleep(1_500);
  expect(view.pictures()).toBe(seen); // not one picture of it reaches the page
  expect(await view.page.getByTestId('link-finish').isEnabled()).toBe(true);
  return seen;
}

/** Clicks a spot of the live picture (shares of the worker browser's size), as the salesperson would. */
async function clickPicture(view: LinkView, spot: { x: number; y: number }): Promise<void> {
  const box = (await view.page.locator('#link-screen').boundingBox())!;
  await view.page.mouse.click(box.x + spot.x * box.width, box.y + spot.y * box.height);
}

/** Types the email and password into the picture of the fake sign-in page and submits. */
async function typeSignIn(view: LinkView, who: FakeUser): Promise<void> {
  await clickPicture(view, spots.email);
  await view.page.keyboard.type(who.email, { delay: TYPING_DELAY_MS });
  await view.page.keyboard.press('Tab');
  await view.page.keyboard.type(who.password, { delay: TYPING_DELAY_MS });
  await view.page.keyboard.press('Enter');
}

/** One press of "I'm signed in"; the page's status line once the worker's check answered. */
async function pressFinish(view: LinkView): Promise<string> {
  await expect.poll(() => view.page.getByTestId('link-finish').isEnabled(), { timeout: 30_000, interval: 200 }).toBe(true);
  await view.page.getByTestId('link-finish').click();
  await expect.poll(() => statusText(view.page), { timeout: 40_000, interval: 250 }).not.toContain('Checking that you are signed in');
  return statusText(view.page);
}

/** Staff start a sign-in on the dashboard and make the link; the salesperson's URL. */
async function startSignInWithLink(accountId: string): Promise<string> {
  expect((await dashboardPost(`/admin/accounts/${accountId}/enroll`)).status).toBe(303);
  expect((await accountRow(accountId)).status).toBe('ENROLLING');
  return makeLink(accountId);
}

async function makeLink(accountId: string): Promise<string> {
  const made = await dashboardPost(`/admin/accounts/${accountId}/remote-sign-in-link`, { authorized_by: 'Test owner, dealer principal (e2e-3)' });
  expect(made.status).toBe(200);
  const url = /data-testid="remote-link-url" readonly size="80" value="([^"]+)"/.exec(await made.text())?.[1];
  expect(url).toMatch(new RegExp(`^${PUBLIC_ORIGIN.replace(/[.:/]/g, '\\$&')}/remote-sign-in/#[A-Za-z0-9_-]{43}$`));
  return url!;
}

async function sessionCheck(accountId: string): Promise<{ status: number; body: Json }> {
  return admin('POST', `/v1/admin/accounts/${accountId}/session-check`, { wait_seconds: 90 });
}

async function addFacebookAccount(name: string, handle: string): Promise<string> {
  const created = await admin('POST', '/v1/admin/accounts', {
    device_id: deviceId,
    display_name: name,
    platform: 'facebook_marketplace',
    platform_base_url: 'https://www.facebook.com',
    // The staff paste the salesperson's profile address; the cloud keeps only the vanity name.
    external_handle: `https://www.facebook.com/${handle}/`,
  });
  expect(created.status).toBe(201);
  expect(await accountRow(created.body.account_id)).toMatchObject({ status: 'PENDING_ENROLLMENT', external_handle: handle });
  return created.body.account_id as string;
}

beforeAll(async () => {
  restoreOutput = captureProcessOutput();
  evidence = new Evidence('remote-facebook-sign-in');
  evidence.record('label', { result: 'SIMULATED', note: 'local fakes only; nothing about Facebook, Tailscale or a real box' });
  fake = await startFakeFacebook({ users: [JANE, MIA, CASEY] });

  // The cloud with the two settings, as src/cloud/main.ts would read them from its environment.
  expect(remoteSignInOriginProblem(CLOUD_SETTINGS.META_LISTER_REMOTE_SIGN_IN_ORIGIN)).toBeNull();
  t = await openTestCloud({ facebookSignIn: facebookSignInEnabled(CLOUD_SETTINGS) });
  server = await startCloudServer({
    cloud: t.cloud,
    host: '127.0.0.1',
    reaperIntervalMs: 250,
    logger: createLogger({ svc: 'cloud' }, (line) => cloudLog.push(line)),
    remoteSignIn: { origin: CLOUD_SETTINGS.META_LISTER_REMOTE_SIGN_IN_ORIGIN },
  });
  proxy = await startPathLimitedProxy({ upstream: server.url, tls: await throwawayCertificate(PUBLIC_HOST) });

  const login = await fetch(`${server.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
  });
  adminToken = ((await login.json()) as Json).token;
  staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');

  dataDir = path.join(evidence.dir, 'worker-data');
  mkdirSync(dataDir, { recursive: true });
  preloadLog = path.join(evidence.dir, 'worker-preload.log');
  const { body: pairing } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'e2e3-fb-box' });
  await execFileAsync(process.execPath, [...NODE, WORKER_MAIN, 'pair', '--cloud', server.url, '--code', pairing.code, '--data-dir', dataDir, '--name', 'e2e3-fb-box'], {
    cwd: process.cwd(),
  });
  deviceId = (JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json).device_id;

  accounts.jane = await addFacebookAccount('Jane Remote', JANE.vanity);
  accounts.wrong = await addFacebookAccount('Bob Expected', EXPECTED_BUT_ABSENT);
  accounts.check = await addFacebookAccount('Casey Check', CASEY.vanity);
  accounts.later = await addFacebookAccount('Dana Later', DANA);

  spots = await fakeSpots();
  // The salesperson's browser knows one name, the public origin, and it points at the proxy. Nothing else resolves.
  salesBrowser = await chromium.launch({ headless: true, args: [`--host-resolver-rules=MAP ${PUBLIC_HOST} 127.0.0.1:${proxy.port}, MAP * ~NOTFOUND`] });

  const first = startWorker();
  await waitFor(() => preloadLines().includes(`${first.pid} loaded`), 60_000, 'the first worker to load the preload');
  evidence.record('setup.done', { device_id: deviceId, accounts, public_origin: PUBLIC_ORIGIN, proxy: proxy.url, label: 'SIMULATED' });
}, 180_000);

afterAll(async () => {
  await salesBrowser?.close();
  await stopWorker();
  evidence?.writeSummary([
    'Result label: SIMULATED. Local fake Facebook, local path-limited proxy in place of Tailscale Funnel (NOT RUN), real cloud and worker processes on this PC.',
    'Flow: staff start sign-in -> one-time link -> the salesperson opens it through the proxy only -> pictures, typed TEST password, fake two-factor code -> "I\'m signed in" -> READY only on LOGGED_IN as the expected profile.',
  ]);
  await proxy?.close();
  await server?.close();
  await t?.close();
  await fake?.close();
  restoreOutput();
});

describe('remote Facebook sign-in through the path-limited proxy, end to end on the local fake (SIMULATED)', () => {
  it('signs the salesperson in through the link: pictures, typed password, two-factor code; then the screen is hidden (#493), I\'m signed in runs the check, and READY comes only from its LOGGED_IN as the expected profile', { timeout: 300_000 }, async () => {
    const accountId = accounts.jane;
    const url = await startSignInWithLink(accountId);
    const view = await openLink(url);
    await waitForScreen(view, 'Jane Remote');
    const enrollmentId = (await enrollmentOf(accountId))['enrollment_id'] as string;
    // The page shows the account's label and the screen, nothing about staff, dealership or ids.
    const body = await view.page.locator('body').innerText();
    for (const hidden of ['ops@dreidas.test', 'Test Motors A', 'Test Tenant A', JANE.vanity, accountId, deviceId]) expect(body).not.toContain(hidden);
    expect(await view.page.locator('a').count()).toBe(0);

    // The same link in a second browser gets nothing; staff get no screen while the salesperson is on it.
    const second = await openLink(url);
    await expect.poll(() => statusText(second.page), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    expect(second.pictures()).toBe(0);
    await second.context.close();
    expect((await dashboardPost(`/admin/enrollments/${enrollmentId}/ticket`)).status).toBe(409);

    // Email and TEST password, typed into the picture; the fake asks for a code.
    const loginsBefore = fake.logins;
    const hitsBefore = fake.hits.length;
    await typeSignIn(view, JANE);
    await expect.poll(() => fake.hits.slice(hitsBefore).includes(`GET ${FAKE_TWO_FACTOR_PATH}`), { timeout: 30_000, interval: 200 }).toBe(true);
    expect(fake.logins).toBe(loginsBefore + 1);
    expect(fake.signedIn).toBe(false);

    // "I'm signed in" on the code page: the worker's /me check lands on the code page, so not READY.
    const early = await pressFinish(view);
    expect(early).toContain(NOT_SIGNED_IN_YET);
    expect(fake.meAnswers.at(-1)).toBe('two_step');
    expect(await accountRow(accountId)).toMatchObject({ status: 'ENROLLING' });
    expect((await auditActions(enrollmentId)).filter((a) => a.action === 'ENROLLMENT_NOT_SIGNED_IN_YET').map((a) => a.data)).toEqual([
      { session_state: 'CHALLENGED' },
    ]);

    // The fake two-factor code, typed into the picture.
    await clickPicture(view, spots.code);
    await view.page.keyboard.type(JANE.twoFactorCode!, { delay: TYPING_DELAY_MS });
    await view.page.keyboard.press('Enter');
    await expect.poll(() => fake.signedIn, { timeout: 30_000, interval: 200 }).toBe(true);
    expect(fake.codeTries).toBe(1);

    // #493: signed in, the fake sends the tab to its news feed, and the box hides the screen. Hiding is not READY.
    await expectHiddenScreen(view);
    expect(await accountRow(accountId)).toMatchObject({ status: 'ENROLLING' });
    expect((await auditActions(enrollmentId)).map((a) => a.action)).not.toContain('ENROLLMENT_COMPLETED');

    // "I'm signed in" on the hidden screen runs the real session check; only its LOGGED_IN makes the account READY.
    const checksBefore = fake.meAnswers.length;
    let status = '';
    for (let attempt = 0; attempt < 6 && !status.includes(DONE); attempt++) {
      status = await pressFinish(view);
      if (!status.includes(DONE)) await sleep(1_500);
    }
    expect(status).toContain(DONE);
    // READY came from a check that saw the expected profile: /me sent the browser to Jane's own vanity address.
    expect(fake.meAnswers.at(-1)).toBe(JANE.vanity);
    expect(fake.meAnswers.length).toBeGreaterThan(checksBefore); // the check really ran after the screen was hidden
    expect(view.screens()).toEqual([false]); // hidden from the sign-in on, until the check passed
    expect(await accountRow(accountId)).toMatchObject({ status: 'READY', status_reason: null });
    const actions = (await auditActions(enrollmentId)).map((a) => a.action);
    expect(actions.indexOf('ENROLLMENT_COMPLETED')).toBeGreaterThan(actions.indexOf('ENROLLMENT_NOT_SIGNED_IN_YET'));
    expect(await view.page.evaluate(() => sessionStorage.length)).toBe(0);
    expect(view.errors.filter((e) => !e.includes('WebSocket'))).toEqual([]);

    // The link is over with the sign-in.
    const later = await openLink(url);
    await expect.poll(() => statusText(later.page), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    await later.context.close();
    await view.context.close();
    evidence.gate('e2e3-link-sign-in', 'SIMULATED: salesperson signed in to the fake Facebook through the path-limited proxy: pictures, typed TEST password, fake two-factor, screen hidden once past sign-in (#493), READY only on the check\'s LOGGED_IN as the expected profile', true, {
      enrollment_id: enrollmentId,
      pictures_seen: view.pictures(),
      screens: view.screens(),
      me_answers: [...fake.meAnswers],
    });
  });

  it('answers 404 at the proxy for every staff path, and the cloud never sees them', { timeout: 60_000 }, async () => {
    const forwardedBefore = proxy.forwarded.length;
    const staffPaths: [string, string][] = [
      ['GET', '/'],
      ['GET', '/healthz'],
      ['GET', '/admin/login'],
      ['POST', '/admin/login'],
      ['GET', '/admin/accounts'],
      ['GET', `/admin/accounts/${accounts.jane}`],
      ['POST', `/admin/accounts/${accounts.jane}/remote-sign-in-link`],
      ['GET', '/admin/enrollments/x/view'],
      ['POST', '/v1/admin/login'],
      ['GET', '/v1/admin/accounts'],
      ['POST', '/v1/heartbeat'],
      ['POST', '/v1/devices/pair'],
      ['GET', '/remote-sign-in'],
      ['GET', '/remote-sign-in/../healthz'],
      ['GET', '/remote-sign-in/%2e%2e/healthz'],
      ['GET', '/remote-sign-in/%2E%2E/admin/login'],
      ['GET', '/remote-sign-in/..%2fhealthz'],
      ['GET', '/remote-sign-in%2f..%2fhealthz'],
      ['GET', '/remote-sign-in/..\\healthz'],
      ['GET', '//127.0.0.1/healthz'],
      ['GET', 'http://127.0.0.1/healthz'],
      ['GET', '/REMOTE-SIGN-IN/'],
    ];
    for (const [method, p] of staffPaths) {
      const answer = await throughProxy(method, p, { origin: PUBLIC_ORIGIN, 'content-type': 'application/json' }, method === 'POST' ? '{}' : undefined);
      expect({ method, p, status: answer.status, body: answer.body }).toEqual({ method, p, status: 404, body: 'Not found\n' });
    }
    // WebSocket upgrades to the staff viewer and the device stream are refused too.
    for (const p of ['/admin/enrollments/enr_abc/view', '/v1/device/enrollments/enr_abc/stream', '/remote-sign-in/../v1/device/enrollments/enr_abc/stream']) {
      const answer = await throughProxy('GET', p, {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        origin: PUBLIC_ORIGIN,
      });
      expect({ p, status: answer.status, upgraded: answer.upgraded }).toEqual({ p, status: 404, upgraded: false });
    }
    // None of those reached the cloud.
    expect(proxy.forwarded.length).toBe(forwardedBefore);

    // Controls: the same staff paths do answer on the staff origin (so the 404s above are the proxy's own), and the
    // link page and redeem do pass through the proxy.
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
    expect((await fetch(`${server.url}/admin/login`)).status).toBe(200);
    expect((await fetch(`${server.url}/v1/admin/accounts`)).status).toBe(401);
    const page = await throughProxy('GET', '/remote-sign-in/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('id="link-screen"');
    const wrongOrigin = await throughProxy('POST', '/remote-sign-in/redeem', { origin: 'https://elsewhere.example', 'content-type': 'application/json' }, '{}');
    expect({ status: wrongOrigin.status, body: JSON.parse(wrongOrigin.body) }).toEqual({ status: 403, body: { error: 'BAD_ORIGIN' } });
    expect(proxy.forwarded.slice(forwardedBefore)).toEqual(['GET /remote-sign-in/', 'POST /remote-sign-in/redeem']);
    evidence.gate('e2e3-proxy-404', 'SIMULATED: through the path-limited proxy every staff path (and every spelling tried) answers 404; only /remote-sign-in/ passes', true, {
      refused: staffPaths.length + 3,
    });
  });

  it('serves throwaway certificates that say they are test fixtures; the fake www.facebook.com says it is not Facebook', { timeout: 30_000 }, async () => {
    expect(await servedCertificateName(fake.port, 'www.facebook.com')).toBe('www.facebook.com (TEST FIXTURE, not Facebook)');
    expect(await servedCertificateName(proxy.port, PUBLIC_HOST)).toBe(`${PUBLIC_HOST} (TEST FIXTURE)`);
  });

  it('never makes an account READY when a different profile signs in: the screen is hidden, the check fails (WRONG_ACCOUNT), and the screen shows again (#493)', { timeout: 240_000 }, async () => {
    const accountId = accounts.wrong;
    const view = await openLink(await startSignInWithLink(accountId));
    await waitForScreen(view, 'Bob Expected');
    const enrollmentId = (await enrollmentOf(accountId))['enrollment_id'] as string;
    const loginsBefore = fake.logins;
    await typeSignIn(view, MIA);
    await expect.poll(() => fake.logins, { timeout: 30_000, interval: 200 }).toBe(loginsBefore + 1);
    const hiddenAt = await expectHiddenScreen(view); // #493: past the sign-in, so hidden

    // Pressed until the check sees the profile that is signed in: Mia's, not the expected one.
    let status = '';
    for (let attempt = 0; attempt < 6 && fake.meAnswers.at(-1) !== MIA.vanity; attempt++) {
      status = await pressFinish(view);
      if (fake.meAnswers.at(-1) !== MIA.vanity) await sleep(1_000);
    }
    expect(fake.meAnswers.at(-1)).toBe(MIA.vanity);
    expect(status).toContain(NOT_SIGNED_IN_YET);
    expect(await accountRow(accountId)).toMatchObject({ status: 'ENROLLING' });
    // #493: the check failed, so the screen comes back: the cover goes, pictures of the tab arrive again, and the
    // salesperson can put it right (here: sign out of the other profile).
    await expect.poll(() => view.page.getByTestId('link-cover').isVisible(), { timeout: 30_000, interval: 200 }).toBe(false);
    expect(await view.page.locator('#link-screen').isVisible()).toBe(true);
    await expect.poll(() => view.pictures(), { timeout: 30_000, interval: 250 }).toBeGreaterThan(hiddenAt);
    await expect.poll(() => canvasColours(view.page), { timeout: 30_000, interval: 500 }).toBeGreaterThan(2);
    expect(view.screens()).toEqual([false, true]);
    expect((await auditActions(enrollmentId)).map((a) => a.data)).toContainEqual({ session_state: 'WRONG_ACCOUNT' });

    // The salesperson gives up: the sign-in ends, the account needs attention, never READY.
    await view.page.getByTestId('link-cancel').click();
    await expect.poll(() => statusText(view.page), { timeout: 30_000, interval: 250 }).toContain(CANCELLED);
    expect(await enrollmentOf(accountId)).toMatchObject({ state: 'CANCELLED' });
    expect(await accountRow(accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
    const everReady = await t.cloud.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action = 'ENROLLMENT_COMPLETED' AND data->>'account_id' = $1", [accountId]);
    expect(everReady!['n']).toBe(0);
    await view.context.close();
    evidence.gate('e2e3-wrong-profile', 'SIMULATED: a sign-in as another profile is hidden, its check is WRONG_ACCOUNT, the screen shows again (#493), and it is never READY', true, {
      enrollment_id: enrollmentId,
      screens: view.screens(),
    });
  });

  it('pauses the account on a security check: never READY, and a session check leaves it in the security state', { timeout: 300_000 }, async () => {
    const accountId = accounts.check;
    const view = await openLink(await startSignInWithLink(accountId));
    await waitForScreen(view, 'Casey Check');
    const enrollmentId = (await enrollmentOf(accountId))['enrollment_id'] as string;
    const hitsBefore = fake.hits.length;
    await typeSignIn(view, CASEY);
    await expect.poll(() => fake.hits.slice(hitsBefore).some((h) => h.startsWith('GET /checkpoint/')), { timeout: 30_000, interval: 200 }).toBe(true);

    const status = await pressFinish(view);
    expect(status).toContain(NOT_SIGNED_IN_YET);
    expect(fake.meAnswers.at(-1)).toBe('checkpoint');
    expect(await accountRow(accountId)).toMatchObject({ status: 'ENROLLING' });
    expect((await auditActions(enrollmentId)).map((a) => a.data)).toContainEqual({ session_state: 'CHALLENGED' });

    // A person handles a security check (M10): the salesperson ends the sign-in, then staff ask for a session check.
    await view.page.getByTestId('link-cancel').click();
    await expect.poll(() => statusText(view.page), { timeout: 30_000, interval: 250 }).toContain(CANCELLED);
    await view.context.close();
    const check = await sessionCheck(accountId);
    expect(check).toMatchObject({
      status: 200,
      body: { state: 'FAILED', reason: 'CHALLENGED', session_state: 'CHALLENGED', account_status: 'NEEDS_ATTENTION', account_status_reason: 'CHALLENGED' },
    });
    expect(fake.meAnswers.at(-1)).toBe('checkpoint');
    // Nothing ever answered the security check: no form was posted to it.
    expect(fake.hits.filter((h) => h.startsWith('POST /checkpoint'))).toEqual([]);
    expect(await accountRow(accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'CHALLENGED' });
    evidence.gate('e2e3-checkpoint', 'SIMULATED: a security check page is never READY; the session check leaves the account NEEDS_ATTENTION (CHALLENGED)', true, {
      enrollment_id: enrollmentId,
      check: check.body,
    });
  });

  it('closes the viewer when the link expires and when staff cancel the sign-in', { timeout: 240_000 }, async () => {
    const accountId = accounts.later;
    const firstUrl = await startSignInWithLink(accountId);
    const first = await openLink(firstUrl);
    await waitForScreen(first, 'Dana Later');
    const enrollmentId = (await enrollmentOf(accountId))['enrollment_id'] as string;

    // SIMULATED clock: the link's end time is moved into the past (links last whole minutes, at least one).
    await t.cloud.db.query("UPDATE sign_in_links SET expires_at = now() - interval '1 second' WHERE account_id = $1 AND revoked_at IS NULL", [accountId]);
    await expect.poll(() => statusText(first.page), { timeout: 30_000, interval: 250 }).toContain(LINK_ENDED);
    await expect.poll(() => first.sockets(), { timeout: 10_000, interval: 200 }).toEqual({ opened: 1, closed: 1 });
    await sleep(1_500);
    expect(first.sockets()).toEqual({ opened: 1, closed: 1 }); // no reconnect
    expect(await first.page.getByTestId('link-finish').isDisabled()).toBe(true);
    const again = await openLink(firstUrl);
    await expect.poll(() => statusText(again.page), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    await again.context.close();
    await first.context.close();
    // The sign-in itself is still open: only the link ended.
    expect(await enrollmentOf(accountId)).toMatchObject({ state: 'ACTIVE' });

    // A new link for the same sign-in; then staff cancel on the dashboard.
    const secondUrl = await makeLink(accountId);
    const second = await openLink(secondUrl);
    await waitForScreen(second, 'Dana Later');
    expect((await dashboardPost(`/admin/enrollments/${enrollmentId}/cancel`)).status).toBe(303);
    await expect.poll(() => statusText(second.page), { timeout: 30_000, interval: 250 }).toContain(CANCELLED);
    await expect.poll(() => second.sockets().closed, { timeout: 10_000, interval: 200 }).toBe(second.sockets().opened);
    expect(await enrollmentOf(accountId)).toMatchObject({ state: 'CANCELLED' });
    expect((await accountRow(accountId)).status).not.toBe('READY');
    const reopened = await openLink(secondUrl);
    await expect.poll(() => statusText(reopened.page), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    await reopened.context.close();
    await second.context.close();
    evidence.gate('e2e3-expired-and-cancelled', 'SIMULATED: an expired link and a staff cancel both close the salesperson\'s viewer; the old links stop working', true, {
      enrollment_id: enrollmentId,
    });
  });

  it('keeps the session across a worker process restart on the same profile, and a fake logout takes the account out of READY', { timeout: 300_000 }, async () => {
    const accountId = accounts.jane;
    expect(await accountRow(accountId)).toMatchObject({ status: 'READY' });
    const loginsBefore = fake.logins;
    const oldPid = worker!.pid!;
    const exitCode = await stopWorker();
    expect(exitCode).not.toBeNull();

    // A new worker process on the same data folder: a new pid, the same profile folder.
    const next = startWorker();
    expect(next.pid).not.toBe(oldPid);
    await expect.poll(() => preloadLines().includes(`${next.pid} loaded`), { timeout: 60_000, interval: 200 }).toBe(true);
    const afterRestart = await sessionCheck(accountId);
    expect(afterRestart).toMatchObject({ status: 200, body: { state: 'COMPLETED', session_state: 'LOGGED_IN', account_status: 'READY' } });
    expect(preloadLines()).toContain(`${next.pid} launch ${accountId}`);
    expect(preloadLines()).toContain(`${oldPid} launch ${accountId}`);
    expect(fake.logins).toBe(loginsBefore); // nobody typed a password again
    expect(fake.meAnswers.at(-1)).toBe(JANE.vanity);
    expect(await accountRow(accountId)).toMatchObject({ status: 'READY', status_reason: null });

    // The fake signs everyone out: the next check takes the account out of READY.
    fake.logOutEveryone();
    const afterLogout = await sessionCheck(accountId);
    expect(afterLogout).toMatchObject({
      status: 200,
      body: { state: 'FAILED', session_state: 'LOGGED_OUT', account_status: 'NEEDS_ATTENTION', account_status_reason: 'LOGGED_OUT' },
    });
    expect(fake.meAnswers.at(-1)).toBe('logged_out');
    expect(await accountRow(accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
    evidence.gate('e2e3-restart-proof', 'SIMULATED: after a worker process restart on the same profile the session check is LOGGED_IN; after a fake logout the account leaves READY', true, {
      old_pid: oldPid,
      new_pid: next.pid,
      checks: [afterRestart.body, afterLogout.body],
    });
  });

  it('privacy scan self-check: it finds planted typed secrets spread one key, or a short run, per line', () => {
    // Planted only in memory, never logged: a password and a code of the same shapes as the fixtures', not theirs.
    const planted: Secret[] = [
      { label: 'planted TEST password', value: 'TEST-planted-pw-Kq4Zw9', typed: true },
      { label: 'planted TEST code', value: '48203917', typed: true },
    ];
    const runsOf = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
    const shapes: Record<string, (text: string) => string[]> = {
      'whole on one line': (text) => [JSON.stringify({ level: 'info', msg: 'typed', text })],
      'one key per line, between other lines': (text) =>
        [...text].flatMap((key) => [JSON.stringify({ level: 'debug', msg: 'relay input', key }), JSON.stringify({ level: 'info', msg: 'frame sent', bytes: 4096 })]),
      'each key on down and on up': (text) => [...text].flatMap((key) => ['down', 'up'].map((phase) => JSON.stringify({ msg: 'key', phase, key }))),
      'short runs of three': (text) => runsOf(text, 3).map((run) => JSON.stringify({ msg: 'relay', input: { type: 'text', text: run } })),
      'one key at the end of the message': (text) => [...text].map((key) => JSON.stringify({ level: 'debug', msg: `relay key ${key}` })),
      'the relayed message as JSON text': (text) => [...text].map((key) => JSON.stringify({ msg: `relay ${JSON.stringify({ type: 'text', text: key })}` })),
      'plain text lines': (text) => [...text].map((key) => `typed ${key}`),
      'table rows, one per key': (text) => [...text].map((key, i) => JSON.stringify({ audit_id: `aud_${i}`, action: 'INPUT', data: { text: key } })),
    };
    for (const secret of planted) {
      for (const [shape, make] of Object.entries(shapes)) {
        const traces = secretTraces('planted', make(secret.value), [secret]);
        expect({ shape, secret: secret.label, found: traces.length > 0 }).toEqual({ shape, secret: secret.label, found: true });
        expect(traces.join('\n')).not.toContain(secret.value);
        // The same shapes carrying other text are not a finding.
        expect({ shape, clean: secretTraces('control', make('TEST-other-pw-Hh2Vb7 51736240'), [secret]) }).toEqual({ shape, clean: [] });
      }
    }
  });

  it('keeps the TEST password, code, link tokens, binding secrets and profile ids out of logs, tables and run files', { timeout: 120_000 }, async () => {
    await salesBrowser?.close();
    salesBrowser = null;
    await stopWorker();
    // The salesperson's browser never asked for anything but the public origin.
    expect(salespersonRefused).toEqual([]);
    expect(salespersonRequests.every((u) => u.startsWith(`${PUBLIC_ORIGIN}/remote-sign-in/`) || u.startsWith(`wss://${PUBLIC_HOST}/remote-sign-in/ws`))).toBe(true);
    expect(fake.outsideHits).toEqual([]);

    expect(linkSecrets.length).toBeGreaterThanOrEqual(10);
    const secrets: Secret[] = [
      { label: 'Jane TEST password', value: JANE.password, typed: true },
      { label: 'Jane TEST two-factor code', value: JANE.twoFactorCode!, typed: true },
      { label: 'Mia TEST password', value: MIA.password, typed: true },
      { label: 'Casey TEST password', value: CASEY.password, typed: true },
      ...[JANE, MIA, CASEY].map((who) => ({ label: `fake profile id of ${who.vanity}`, value: who.id, typed: false })),
      ...[...new Set(linkSecrets)].map((value, i) => ({ label: `link token or binding secret ${i + 1}`, value, typed: false })),
    ];
    // Findings name the place and the secret's label, never the secret.
    const traces: string[] = [];
    // Every cloud table, row after row as stored, so a typed secret spread over rows is found too.
    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    expect(tables.length).toBeGreaterThan(10);
    for (const { table_name } of tables) {
      const rows = await t.cloud.db.query(`SELECT * FROM ${table_name}`);
      traces.push(...secretTraces(`table ${table_name}`, rows.map((row) => JSON.stringify(row)), secrets));
    }
    const lines = (text: string) => text.split('\n');
    const logs: Record<string, string[]> = {
      cloud: lines(cloudLog.join('')),
      output: lines(processOutput.join('')),
      'proxy forwarded': proxy.forwarded,
      'proxy refused': proxy.refused,
      'salesperson requests': salespersonRequests,
      'salesperson refused': salespersonRefused,
      fake: fake.hits,
    };
    for (const [name, logLines] of Object.entries(logs)) traces.push(...secretTraces(`${name} log`, logLines, secrets));
    // Every file of the run (worker logs, preload log, journal, identity, evidence) except the browser profiles, which
    // hold the fake's session as any browser profile would. Every file byte for byte; text files line after line too.
    const profiles = path.join(dataDir, 'profiles') + path.sep;
    const files = filesUnder(evidence.dir).filter((file) => !file.startsWith(profiles));
    expect(files.some((file) => file.endsWith('worker-1.log'))).toBe(true);
    expect(files.some((file) => file.endsWith('worker-2.log'))).toBe(true);
    for (const file of files) {
      const where = `file ${path.relative(evidence.dir, file)}`;
      const bytes = readFileSync(file);
      for (const secret of secrets) {
        if (bytes.includes(Buffer.from(secret.value, 'utf8')) || bytes.includes(Buffer.from(secret.value, 'utf16le'))) traces.push(`${where}: ${secret.label}`);
      }
      if (/\.(log|jsonl|json|md|txt|csv|html)$/i.test(file)) traces.push(...secretTraces(where, lines(bytes.toString('utf8')), secrets));
    }
    // Every table of the worker's attempt journal (the worker is stopped), row after row. Opened after the file scan:
    // opening it adds the journal's empty side files.
    const journal = new DatabaseSync(path.join(dataDir, 'journal.db'), { readOnly: true });
    const journalTables = journal.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    try {
      expect(journalTables.map((row) => row.name)).toContain('attempts');
      for (const { name } of journalTables) {
        const rows = journal.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
        traces.push(...secretTraces(`worker journal table ${name}`, rows.map((row) => JSON.stringify(row)), secrets));
      }
    } finally {
      journal.close();
    }
    expect(traces).toEqual([]);
    evidence.gate('e2e3-privacy', 'SIMULATED: TEST passwords, code, link tokens, binding secrets and profile ids found nowhere outside the browser profiles, whole or spread one key per line', true, {
      tables_checked: tables.length,
      journal_tables_checked: journalTables.length,
      logs_checked: Object.keys(logs).length,
      files_checked: files.length,
      secrets_checked: secrets.length,
    });
  });
});
