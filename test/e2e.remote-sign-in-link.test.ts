import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createLogger } from '../src/shared/log.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { killTree, sleep } from './helpers/stack.js';

/**
 * Task sgn-2 end to end on the owned test app (TESTMARKET): staff open a sign-in and make a one-time remote sign-in
 * link on the dashboard; the salesperson opens the link in their own browser (Playwright here), sees only the live
 * screen of their account's browser in the real worker process, and signs in themselves with clicks and keys. A second
 * browser with the same link gets nothing. Nothing contacts facebook.com or any Meta host; the results say nothing
 * about Facebook.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const execFileAsync = promisify(execFile);
const CONTROL_TOKEN = 'e2e-link-control-token-not-secret';
/** TEST FIXTURE: the salesperson's own testmarket sign-in. Only the salesperson's browser types it, on the link page. */
const SALESPERSON = { username: 'jordan.sales', password: 'e2e-jordan-password-4' };
const WORKER = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts')];
const NOT_VALID = 'This link does not work.';

let evidence: Evidence;
let tm: TestmarketServer;
let t: TestCloud;
let server: CloudServer;
let origin: string;
let worker: ChildProcess | null = null;
let browser: Browser | null = null;
let adminToken: string;
let dataDir: string;
let accountId: string;
let staff: DashboardSession;
const cloudLog: string[] = [];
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

/** A free loopback port, so the public origin (here plain http to loopback) is known before the cloud starts. */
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

const dashboardPost = (p: string, fields: Record<string, string> = {}) =>
  fetch(server.url + p, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: staff.csrf, ...fields }).toString(),
  });

const accountRow = async () => (await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [accountId]))!;

function startWorker(): void {
  const log = createWriteStream(path.join(evidence.dir, 'worker-1.log'));
  const child = spawn(process.execPath, [...WORKER, 'run', '--data-dir', dataDir, '--headless', 'true'], {
    cwd: process.cwd(),
    env: { ...process.env, META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '500', META_LISTER_LEASE_MARGIN_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32',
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

/** Where a person would click: the username box of the same sign-in page, as a share of the worker browser's size. */
async function usernameSpot(): Promise<{ x: number; y: number }> {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(`${tm.url}/login`);
    const box = (await page.locator('input[name=username]').boundingBox())!;
    return { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
  } finally {
    await page.close();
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

const statusText = (page: Page) => page.locator('#link-status').innerText();

beforeAll(async () => {
  restoreOutput = captureProcessOutput();
  evidence = new Evidence('remote-sign-in-link');
  tm = await createTestmarketServer({ controlToken: CONTROL_TOKEN });
  tm.store.createUser({ username: SALESPERSON.username, password: SALESPERSON.password });
  t = await openTestCloud();
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = await startCloudServer({
    cloud: t.cloud,
    port,
    host: '127.0.0.1',
    reaperIntervalMs: 250,
    logger: createLogger({ svc: 'cloud' }, (line) => cloudLog.push(line)),
    // TEST ONLY: plain http to loopback. A real setup needs an https origin (docs/ops/REMOTE_SIGN_IN.md).
    remoteSignIn: { origin, allowLoopbackHttp: true },
  });
  expect(server.url).toBe(origin);
  const login = await fetch(`${server.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
  });
  adminToken = ((await login.json()) as Json).token;
  dataDir = path.join(evidence.dir, 'worker-data');
  mkdirSync(dataDir, { recursive: true });
  const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'e2e-link-box' });
  await execFileAsync(process.execPath, [...WORKER, 'pair', '--cloud', server.url, '--code', code, '--data-dir', dataDir, '--name', 'e2e-link-box'], {
    cwd: process.cwd(),
  });
  const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json;
  const account = await admin('POST', '/v1/admin/accounts', {
    device_id: identity.device_id,
    display_name: 'Jordan Sales',
    platform: 'testmarket',
    platform_base_url: tm.url,
    external_handle: SALESPERSON.username,
  });
  accountId = account.account_id;
  staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  browser = await chromium.launch({ headless: true });
  evidence.record('setup.done', { device_id: identity.device_id, account_id: accountId, origin });
  startWorker();
});

afterAll(async () => {
  await browser?.close();
  await stopWorker();
  evidence?.writeSummary([
    'Flow: staff "Start sign-in" -> staff make a remote sign-in link -> the salesperson opens it in their own browser -> signs in through pictures, clicks and keys -> "I\'m signed in" -> READY. A second browser with the same link is refused. TESTMARKET only.',
  ]);
  await server?.close();
  await t?.close();
  await tm?.close();
  restoreOutput();
});

describe('remote sign-in link, end to end on testmarket', () => {
  it('lets the salesperson sign in from their own browser through a one-time link, and nobody else', { timeout: 240_000 }, async () => {
    // 1. Staff open the sign-in, then make the link on the Accounts page (form posts with the page's CSRF value).
    expect((await dashboardPost(`/admin/accounts/${accountId}/enroll`)).status).toBe(303);
    expect((await accountRow()).status).toBe('ENROLLING');
    const made = await dashboardPost(`/admin/accounts/${accountId}/remote-sign-in-link`, { authorized_by: 'Test owner, dealer principal (e2e)' });
    expect(made.status).toBe(200);
    const url = /data-testid="remote-link-url" readonly size="80" value="([^"]+)"/.exec(await made.text())?.[1];
    expect(url).toMatch(new RegExp(`^${origin.replace(/[.:/]/g, '\\$&')}/remote-sign-in/#[A-Za-z0-9_-]{43}$`));
    const linkToken = url!.split('#')[1]!;
    evidence.record('link.made', { account_id: accountId });

    // 2. The salesperson's own browser opens the link: it shows the account's label, the screen and the controls.
    const mine = await browser!.newContext({ viewport: { width: 1400, height: 1200 } });
    const page = await mine.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text());
    });
    await page.goto(url!);
    await expect.poll(() => statusText(page), { timeout: 90_000, interval: 250 }).toContain('Ready.');
    expect(await page.getByTestId('link-account').innerText()).toBe('Jordan Sales');
    expect(new URL(page.url()).hash).toBe(''); // the secret is gone from the address bar
    const body = await page.locator('body').innerText();
    for (const hidden of ['ops@dreidas.test', 'Test Motors A', 'Test Tenant A', SALESPERSON.username, accountId]) expect(body).not.toContain(hidden);
    expect(await page.locator('a').count()).toBe(0);
    const binding = await page.evaluate(() => sessionStorage.getItem('dreidas-remote-sign-in-binding'));
    expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // 3. The same link in a second browser gets nothing, and staff get no screen while the salesperson is on it.
    const other = await browser!.newContext();
    const otherPage = await other.newPage();
    await otherPage.goto(url!);
    await expect.poll(() => statusText(otherPage), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    await other.close();
    const enrollmentId = (await t.cloud.db.one('SELECT enrollment_id FROM enrollment_sessions WHERE account_id = $1', [accountId]))!['enrollment_id'] as string;
    expect((await dashboardPost(`/admin/enrollments/${enrollmentId}/ticket`)).status).toBe(409);

    // 4. The salesperson signs in themselves: a click on the username box in the picture, then keys.
    const spot = await usernameSpot();
    const canvas = page.locator('#link-screen');
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + spot.x * box.width, box.y + spot.y * box.height);
    await page.keyboard.type(SALESPERSON.username, { delay: 40 });
    await page.keyboard.press('Tab');
    await page.keyboard.type(SALESPERSON.password, { delay: 40 });
    await page.keyboard.press('Enter');
    let done = false;
    for (let attempt = 0; attempt < 8 && !done; attempt++) {
      await sleep(1_500);
      await page.getByTestId('link-finish').click();
      await expect.poll(() => statusText(page), { timeout: 30_000, interval: 250 }).not.toContain('Checking that you are signed in');
      done = (await statusText(page)).includes('Done. You are signed in.');
    }
    expect(done).toBe(true);
    expect(await accountRow()).toMatchObject({ status: 'READY', status_reason: null });
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0); // the page forgets the link when the sign-in ends
    expect(pageErrors.filter((e) => !e.includes('WebSocket'))).toEqual([]);
    const link = (await t.cloud.db.one('SELECT * FROM sign_in_links WHERE account_id = $1', [accountId]))!;
    expect(link['redeemed_at']).not.toBeNull();
    evidence.gate('sgn-2-link-sign-in', 'Salesperson signed in to their own worker browser through a one-time remote sign-in link (TESTMARKET)', true, {
      enrollment_id: enrollmentId,
      second_browser_refused: true,
      staff_screen_refused_while_link_in_use: true,
    });

    // 5. The link is over with the sign-in: opening it again shows that it no longer works.
    const later = await mine.newPage();
    await later.goto(url!);
    await expect.poll(() => statusText(later), { timeout: 30_000, interval: 250 }).toContain(NOT_VALID);
    await mine.close();

    // 6. Nothing kept the password, the link or the binding: database, cloud log, this process's output, run files.
    await stopWorker();
    const secrets = [SALESPERSON.password, linkToken, binding!];
    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      const dump = JSON.stringify(await t.cloud.db.query(`SELECT * FROM ${table_name}`));
      for (const secret of secrets) expect(dump.includes(secret), `table ${table_name}`).toBe(false);
    }
    for (const secret of secrets) {
      expect(cloudLog.join('\n').includes(secret)).toBe(false);
      expect(processOutput.join('').includes(secret)).toBe(false);
    }
    const files = filesUnder(evidence.dir);
    const holding = files.filter((file) => {
      const bytes = readFileSync(file);
      return secrets.some((secret) => bytes.includes(Buffer.from(secret, 'utf8')) || bytes.includes(Buffer.from(secret, 'utf16le')));
    });
    expect(holding).toEqual([]);
    evidence.gate('sgn-2-privacy', 'Password, link and binding found nowhere: database, cloud log, test output, worker files and logs', true, {
      files_checked: files.length,
    });
  });
});
