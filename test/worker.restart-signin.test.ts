import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, openViewer, viewerTicket, type DashboardSession } from './helpers/enrollment.js';
import { Evidence } from './helpers/evidence.js';
import { killTree, sleep } from './helpers/stack.js';

/**
 * restart-signin-durability, the regression the VM rehearsal's headed rollback kept hitting: a salesperson finishes a
 * remote sign-in, and a second or two later the worker is stopped the way systemd stops it (SIGTERM to the main
 * process only, KillMode=mixed, TimeoutStopSec=60) and started again. The sign-in must survive: the next SYNC_INBOX is
 * VERIFIED at attempt 1, the stop is orderly (no forced browser kill, no browser closed behind the worker's back) and
 * Chromium's Singleton files are gone after it. Both ways a sign-in ends on the worker are covered: the cloud's "end"
 * message (ENDED_COMPLETED) and the stream closing first (STREAM_CLOSED). So is a stop while a SYNC_INBOX is still
 * running past the runner's grace. Testmarket only; nothing here says anything about Facebook.
 *
 * Linux only: on Windows a real SIGTERM is a hard kill that no handler sees (test/worker.signal-shutdown.test.ts
 * covers the same shutdown order on every platform with an emitted signal).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
/** How the sign-in session ends on the worker ("sign-in session over" reason). */
type Ending = 'ENDED_COMPLETED' | 'STREAM_CLOSED';

const execFileAsync = promisify(execFile);
const WORKER = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts')];
/** TEST FIXTURES: testmarket sellers. Only this test types them, through the viewer, like a person. */
const SELLERS = [
  { username: 'rhea.restart', password: 'restart-rhea-password-1' },
  { username: 'remy.restart', password: 'restart-remy-password-2' },
  { username: 'rosa.restart', password: 'restart-rosa-password-3' },
];
/** TEST FIXTURE: the seller whose SYNC_INBOX is still running when the worker is stopped. */
const BUSY_SELLER = { username: 'rory.restart', password: 'restart-rory-password-4' };
/** systemd's TimeoutStopSec in ops/vm/meta-lister-worker.service. */
const STOP_BUDGET_MS = 60_000;
/** The runner's default stop grace for running jobs (WorkerRunner.stop). */
const RUNNER_GRACE_MS = 30_000;
/** Each inbox page held this long (under the adapter's 15 s navigation timeout): /inbox plus two threads, ~36 s. */
const INBOX_HOLD_MS = 12_000;
/** How long the cloud proxy holds back what follows the cloud's "end" message, so the worker acts on "end" first. */
const END_FIRST_HOLD_MS = 1_500;
/** Playwright's own browser log names a forced close; the worker logs a browser that exited behind its back. */
const DISORDERLY_STOP = /<forcefully close>|<kill>|browser exited unexpectedly/;

let evidence: Evidence;
let tm: TestmarketServer;
let t: TestCloud;
let server: CloudServer;
let proxy: CloudProxy;
let slow: SlowSite;
let adminToken: string;
let dataDir: string;
let staff: DashboardSession;
let worker: { child: ChildProcess; output: string[] } | null = null;
let runs = 0;

interface CloudProxy {
  url: string;
  /** How the next sign-in stream ends on the worker. */
  ending: Ending;
  close(): Promise<void>;
}

interface Frame {
  opcode: number;
  payload: Buffer;
  /** The whole frame, as received. */
  bytes: Buffer;
}

/** One WebSocket frame from the front of `buf`, or null while it is still incomplete. */
function nextFrame(buf: Buffer): Frame | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let length = buf[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buf.length < 4) return null;
    length = buf.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buf.length < 10) return null;
    length = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskAt = offset;
  if (masked) offset += 4;
  if (buf.length < offset + length) return null;
  let payload = buf.subarray(offset, offset + length);
  if (masked) payload = Buffer.from(payload.map((b, i) => b ^ buf[maskAt + (i % 4)]!));
  return { opcode, payload, bytes: buf.subarray(0, offset + length) };
}

/** True for the cloud's {"type":"end"} message. Only the type is read; nothing from a frame is kept or logged. */
function isEndMessage(frame: Frame): boolean {
  if (frame.opcode !== 1 || frame.payload.length > 4096) return false;
  try {
    return (JSON.parse(frame.payload.toString('utf8')) as { type?: unknown }).type === 'end';
  } catch {
    return false;
  }
}

/**
 * A byte-level proxy between the worker and the cloud. Plain HTTP passes through untouched. On the sign-in stream (a
 * WebSocket after "101 Switching Protocols") it watches the cloud's messages for "end" and picks how the sign-in ends
 * on the worker: ENDED_COMPLETED forwards "end" and holds back what follows (the cloud's close) for a moment;
 * STREAM_CLOSED drops "end" and cuts the connection, so the worker only sees its stream close.
 */
async function startCloudProxy(target: string): Promise<CloudProxy> {
  const upstreamUrl = new URL(target);
  const sockets = new Set<net.Socket>();
  const p: CloudProxy = { url: '', ending: 'ENDED_COMPLETED', close: async () => undefined };
  const srv = net.createServer((client) => {
    const upstream = net.connect(Number(upstreamUrl.port), upstreamUrl.hostname);
    const cut = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', cut);
      s.on('close', () => {
        sockets.delete(s);
        cut();
      });
    }
    client.pipe(upstream);
    let phase: 'head' | 'http' | 'ws' = 'head';
    let pending = Buffer.alloc(0);
    let holding = false;
    const backlog: Buffer[] = [];
    const toClient = (b: Buffer) => (holding ? backlog.push(b) : client.write(b));
    upstream.on('data', (chunk: Buffer) => {
      if (phase === 'http') return void client.write(chunk);
      pending = Buffer.concat([pending, chunk]);
      if (phase === 'head') {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = pending.subarray(0, end + 4);
        pending = pending.subarray(end + 4);
        client.write(head);
        if (!head.toString('latin1').startsWith('HTTP/1.1 101')) {
          phase = 'http';
          if (pending.length > 0) client.write(pending);
          return;
        }
        phase = 'ws';
      }
      for (let frame = nextFrame(pending); frame; frame = nextFrame(pending)) {
        pending = pending.subarray(frame.bytes.length);
        if (isEndMessage(frame)) {
          if (p.ending === 'STREAM_CLOSED') return cut();
          toClient(frame.bytes);
          holding = true;
          setTimeout(() => {
            holding = false;
            for (const b of backlog.splice(0)) client.write(b);
          }, END_FIRST_HOLD_MS);
          continue;
        }
        toClient(frame.bytes);
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  p.url = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  p.close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      srv.close(() => resolve());
    });
  return p;
}

interface SlowSite {
  url: string;
  /** Inbox pages (/inbox, /inbox/<thread>) wait this long before they are fetched; 0 passes them straight through. */
  holdMs: number;
  /** Inbox page requests held so far. */
  held: number;
  close(): Promise<void>;
}

/** Testmarket behind a reverse proxy that can hold inbox pages: a SYNC_INBOX that is still running at the stop. */
async function startSlowSite(target: string): Promise<SlowSite> {
  const site: SlowSite = { url: '', holdMs: 0, held: 0, close: async () => undefined };
  const srv = http.createServer((req, res) => {
    const forward = () => {
      const up = http.request(new URL(req.url ?? '/', target), { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on('error', () => res.destroy());
      req.pipe(up);
    };
    if (site.holdMs > 0 && /^\/inbox(?:[/?]|$)/.test(req.url ?? '')) {
      site.held += 1;
      setTimeout(forward, site.holdMs);
    } else {
      forward();
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  site.url = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  site.close = () =>
    new Promise((resolve) => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  return site;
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

function startWorker(): { child: ChildProcess; output: string[] } {
  const output: string[] = [];
  const child = spawn(process.execPath, [...WORKER, 'run', '--data-dir', dataDir, '--headless', 'true'], {
    cwd: process.cwd(),
    // pw:browser: Playwright's browser-process log, which names a forced close ("<forcefully close>", "<kill>").
    env: { ...process.env, DEBUG: 'pw:browser', META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '500', META_LISTER_LEASE_MARGIN_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // its own process group, as under systemd: the SIGTERM below goes to the worker alone
  });
  child.stdout!.on('data', (d: Buffer) => output.push(d.toString()));
  child.stderr!.on('data', (d: Buffer) => output.push(d.toString()));
  worker = { child, output };
  runs += 1;
  return worker;
}

/** systemd's stop: SIGTERM to the main process, then wait up to TimeoutStopSec. */
async function sigtermWorker(): Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number; output: string }> {
  const w = worker!;
  worker = null;
  const started = Date.now();
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => w.child.once('exit', (code, signal) => resolve([code, signal])));
  w.child.kill('SIGTERM');
  const outcome = await Promise.race([exited, sleep(STOP_BUDGET_MS).then(() => null)]);
  if (!outcome) killTree(w.child.pid!);
  const [code, signal] = outcome ?? [null, null];
  const output = w.output.join('');
  writeFileSync(path.join(evidence.dir, `worker-${runs}.log`), output);
  return { code, signal, ms: Date.now() - started, output };
}

/** The worker's JSON log lines (Playwright's pw:browser lines and anything else are skipped). */
function logLines(output: string): Json[] {
  return output.split('\n').flatMap((line) => {
    const at = line.indexOf('{"ts"');
    if (at < 0) return [];
    try {
      return [JSON.parse(line.slice(at)) as Json];
    } catch {
      return [];
    }
  });
}

/** The worker's "job finished" line for a job: outcome, reason and, for ACCOUNT_NOT_READY, which check said so. */
function jobFinished(output: string, jobId: string): Json {
  return logLines(output).find((l) => l.msg === 'job finished' && l.job_id === jobId) ?? null;
}

async function waitForJob(jobId: string, ms = 60_000): Promise<Json> {
  const deadline = Date.now() + ms;
  let job: Json;
  while (Date.now() < deadline) {
    job = await admin('GET', `/v1/admin/jobs/${jobId}`);
    if (['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'].includes(job.state)) return job;
    await sleep(200);
  }
  throw new Error(`job ${jobId} is still ${job?.state}`);
}

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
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

async function remoteSignIn(accountId: string, seller: { username: string; password: string }): Promise<void> {
  const start = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: staff.csrf }).toString(),
  });
  expect(start.status).toBe(303);
  const enrollmentId = (await t.cloud.db.one('SELECT enrollment_id FROM enrollment_sessions WHERE account_id = $1', [accountId]))!['enrollment_id'] as string;
  const viewer = await openViewer(server.url, enrollmentId, staff, await viewerTicket(server.url, enrollmentId, staff));
  try {
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY', 60_000);
    const shown = await viewer.waitFor((m) => m.type === 'page' && m.loads >= 1, 30_000);
    await viewer.waitForFrames(1);
    const spot = await usernameSpot();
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
  const row = (await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [accountId]))!;
  expect(row['status']).toBe('READY');
}

/** The stop was orderly, within systemd's budget, by the worker alone, and Chromium removed its Singleton files. */
function expectOrderlyStop(stop: Awaited<ReturnType<typeof sigtermWorker>>, accountId: string): void {
  // Soft: when a stop is disorderly the SYNC_INBOX after the restart still runs, and its log line says which check
  // refused the account (not_ready_path) with the session state it saw.
  expect.soft(stop.signal, stop.output.slice(-3000)).toBeNull();
  expect.soft(stop.code, stop.output.slice(-3000)).toBe(0);
  expect.soft(stop.ms).toBeLessThan(STOP_BUDGET_MS);
  expect.soft(stop.output.match(DISORDERLY_STOP)?.[0] ?? null).toBeNull();
  // Chromium removes its Singleton files itself on an orderly exit; nothing here (or in the worker) deletes them.
  expect.soft(readdirSync(path.join(dataDir, 'profiles', accountId)).filter((n) => n.startsWith('Singleton'))).toEqual([]);
}

/** A SYNC_INBOX on the restarted worker, which must find the account still signed in. */
async function expectInboxVerified(accountId: string): Promise<Json> {
  const r = await admin('POST', `/v1/admin/accounts/${accountId}/sync-inbox`);
  const jobId = (r.job?.job_id ?? r.job_id) as string;
  const job = await waitForJob(jobId);
  await sleep(300); // the worker logs "job finished" before its report reaches the cloud; this is only for the message
  const line = jobFinished(worker!.output.join(''), jobId);
  expect({ state: job.state, failure_reason: job.failure_reason ?? null, attempt_no: job.attempt_no }, `worker: ${JSON.stringify(line)}`).toEqual({
    state: 'VERIFIED',
    failure_reason: null,
    attempt_no: 1,
  });
  return { job, line };
}

describe.skipIf(process.platform === 'win32')('a fresh remote sign-in survives a worker restart a few seconds later (restart-signin-durability)', () => {
  const accounts: string[] = [];
  let busyAccount = '';

  beforeAll(async () => {
    evidence = new Evidence('restart-signin');
    tm = await createTestmarketServer({ controlToken: 'restart-signin-control-token-not-secret' });
    for (const seller of SELLERS) tm.store.createUser(seller);
    // The busy seller has two buyer threads, so a SYNC_INBOX opens three inbox pages.
    const busy = tm.store.createUser(BUSY_SELLER);
    const listing = tm.store.createListing(
      busy.userId,
      { title: '2019 Restart Hatch', year: 2019, make: 'Restart', model: 'Hatch', trim: 'Base', mileage: 42_000, price: 9_900, vin: 'RSTRT000000000001', stock: 'RS-1', description: 'Restart rehearsal listing.' },
      [],
    );
    for (const buyerName of ['Buyer One', 'Buyer Two']) tm.store.addBuyerMessage({ listingId: listing.listingId, buyerName, body: 'Is it still available?' });
    slow = await startSlowSite(tm.url);
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 250 });
    proxy = await startCloudProxy(server.url);
    const login = await fetch(`${server.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
    });
    adminToken = ((await login.json()) as Json).token;
    dataDir = path.join(evidence.dir, 'worker-data');
    mkdirSync(dataDir, { recursive: true });
    const { code } = await admin('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'restart-signin-box' });
    // Through the cloud proxy: it decides how each sign-in stream ends on the worker.
    await execFileAsync(process.execPath, [...WORKER, 'pair', '--cloud', proxy.url, '--code', code, '--data-dir', dataDir, '--name', 'restart-signin-box'], { cwd: process.cwd() });
    const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json;
    const sellers = [...SELLERS.map((s) => ({ seller: s, site: tm.url })), { seller: BUSY_SELLER, site: slow.url }];
    for (const [i, { seller, site }] of sellers.entries()) {
      const account = await admin('POST', '/v1/admin/accounts', {
        device_id: identity.device_id,
        display_name: `Restart Seller ${i + 1}`,
        platform: 'testmarket',
        platform_base_url: site,
        external_handle: seller.username,
      });
      accounts.push(account.account_id as string);
    }
    busyAccount = accounts.pop()!;
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });

  afterAll(async () => {
    if (worker) {
      const pid = worker.child.pid!;
      worker.child.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => worker?.child.once('exit', resolve)), sleep(STOP_BUDGET_MS)]);
      killTree(pid);
    }
    evidence?.writeSummary([
      'Flow per seller: remote sign-in on testmarket (ending ENDED_COMPLETED or STREAM_CLOSED on the worker) -> SIGTERM to the worker 1-2 s later -> restart -> SYNC_INBOX VERIFIED at attempt 1.',
      'Busy stop: SIGTERM while a SYNC_INBOX is still running past the 30 s grace -> orderly exit under TimeoutStopSec=60.',
    ]);
    await proxy?.close();
    await slow?.close();
    await server?.close();
    await t?.close();
    await tm?.close();
  });

  // Each way the sign-in ends on the worker, with the stop 1 s after it (the rehearsal's came about 1-2 s after it).
  const cases: Array<{ ending: Ending; gapMs: number }> = [
    { ending: 'ENDED_COMPLETED', gapMs: 1_000 },
    { ending: 'STREAM_CLOSED', gapMs: 1_000 },
    { ending: 'ENDED_COMPLETED', gapMs: 2_000 },
  ];
  for (const [i, { ending, gapMs }] of cases.entries()) {
    it(`seller ${i + 1}: sign-in ends ${ending}, SIGTERM ${gapMs} ms later, restarted: SYNC_INBOX is VERIFIED at attempt 1`, { timeout: 240_000 }, async () => {
      const accountId = accounts[i]!;
      proxy.ending = ending;
      startWorker();
      await remoteSignIn(accountId, SELLERS[i]!);
      await sleep(gapMs);

      const stop = await sigtermWorker();
      const over = logLines(stop.output).filter((l) => l.msg === 'sign-in session over' && l.account_id === accountId).map((l) => l.reason);
      expect(over).toEqual([ending]);
      expectOrderlyStop(stop, accountId);

      startWorker();
      const { job, line } = await expectInboxVerified(accountId);
      evidence.record('restart.signed-in', { account_id: accountId, ending, gap_ms: gapMs, stop_ms: stop.ms, job_id: job.job_id, job_finished: line });

      const after = await sigtermWorker();
      expect(after.code, after.output.slice(-3000)).toBe(0);
      expect(after.output.match(DISORDERLY_STOP)?.[0] ?? null).toBeNull();
    });
  }

  it('a SIGTERM while a SYNC_INBOX is still running past the 30 s grace: an orderly exit within TimeoutStopSec, still signed in', { timeout: 300_000 }, async () => {
    proxy.ending = 'ENDED_COMPLETED';
    startWorker();
    await remoteSignIn(busyAccount, BUSY_SELLER);
    slow.holdMs = INBOX_HOLD_MS;
    const r = await admin('POST', `/v1/admin/accounts/${busyAccount}/sync-inbox`);
    const heldJobId = (r.job?.job_id ?? r.job_id) as string;
    await until(() => slow.held >= 1, 30_000, 'the SYNC_INBOX to open its first inbox page');

    const stop = await sigtermWorker();
    slow.holdMs = 0;
    expectOrderlyStop(stop, busyAccount);
    // The job really outlasted the grace: the stop waited for it that long, then closed the browser under it.
    expect(stop.ms).toBeGreaterThanOrEqual(RUNNER_GRACE_MS);

    // The interrupted attempt is settled by the journal's start-up recovery and the cloud, never replayed blindly; the
    // test only records how. The sign-in itself must have survived.
    startWorker();
    const held = await waitForJob(heldJobId, 120_000);
    evidence.record('restart.busy-stop', {
      account_id: busyAccount,
      stop_ms: stop.ms,
      inbox_pages_held: slow.held,
      held_job: { state: held.state, failure_reason: held.failure_reason ?? null, attempt_no: held.attempt_no },
      job_finished_before_exit: jobFinished(stop.output, heldJobId),
    });
    const { job, line } = await expectInboxVerified(busyAccount);
    evidence.record('restart.busy-stop.after', { job_id: job.job_id, job_finished: line });

    const after = await sigtermWorker();
    expect(after.code, after.output.slice(-3000)).toBe(0);
    expect(after.output.match(DISORDERLY_STOP)?.[0] ?? null).toBeNull();
  });
});
