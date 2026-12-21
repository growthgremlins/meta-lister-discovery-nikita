import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliFailure, probeRefusal } from '../scripts/staging/drill.js';
import { fixtureResolver, refuseUnignoredRepoDir, REPO, StepFailure } from '../scripts/staging/lib.js';
import { killTree, sleep } from './helpers/stack.js';

// The staging onboarding drill (task ops-2), end to end on this PC only: scripts/staging/ starts a disposable stack
// (cloud on file-backed PGlite, testmarket, the fixture dealer website, a real paired worker) on random localhost ports,
// and the drill onboards a dealership through the admin API and CLI. Testmarket only; nothing here touches a real
// machine, Facebook, or a real dealer website.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const STAGING = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('scripts/staging/staging.ts')];
const RIDGELINE_VINS = ['2GNAXUEV0L6123456', '4S4BSANC6K3212345', '7FARW2H5XLE012345', 'JM3KFBCM1M0412345'];
const STEPS = ['dealership', 'pair', 'accounts', 'signin', 'source', 'sync', 'plan', 'diagnostics'];

let dir: string;
let up: ChildProcess | null = null;
let state: Json;
/** Every temp folder this file makes; afterAll deletes them (PGlite data, worker data, browser profiles). */
const made: string[] = [];
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};

interface Ran {
  code: number;
  out: string;
}

/** Runs the staging CLI as an operator would; never throws, so a test can look at failures too. */
function staging(args: string[], env: Record<string, string> = {}, timeoutMs = 240_000): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(process.execPath, [...STAGING, ...args], { cwd: process.cwd(), env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });
}

async function admin(method: string, p: string, body?: unknown): Promise<Json> {
  const login = await fetch(`${state.cloud_url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: state.admin_email, password: state.admin_password }),
  });
  const { token } = (await login.json()) as Json;
  const res = await fetch(state.cloud_url + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

async function testmarketTruth(): Promise<Json> {
  const res = await fetch(`${state.testmarket_url}/__control/state`, { headers: { 'x-control-token': state.testmarket_control_token } });
  return res.json();
}

/** Secrets the stack generated: none may appear in what the drill prints. */
function secrets(): string[] {
  return [state.admin_password, state.control_token, state.cloud_control_token, state.testmarket_control_token, ...state.salespeople.map((p: Json) => p.password)];
}

function expectActionable(out: string): void {
  expect(out).toMatch(/FAILED/);
  expect(out).toMatch(/What failed: \S/);
  expect(out).toMatch(/Likely cause: \S/);
  expect(out).toMatch(/Next: \S/);
}

beforeAll(async () => {
  dir = tempDir('meta-lister-staging-');
  up = spawn(process.execPath, [...STAGING, 'up', '--dir', dir], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let log = '';
  up.stdout!.on('data', (chunk) => (log += String(chunk)));
  up.stderr!.on('data', (chunk) => (log += String(chunk)));
  const stateFile = path.join(dir, 'stack.json');
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (existsSync(stateFile)) {
      const read = JSON.parse(readFileSync(stateFile, 'utf8')) as Json;
      if (read.ready) {
        state = read;
        return;
      }
    }
    if (up.exitCode !== null) break;
    await sleep(250);
  }
  throw new Error(`the staging stack did not come up:\n${log}`);
}, 120_000);

afterAll(async () => {
  if (dir && state) await staging(['down', '--dir', dir], {}, 60_000);
  const deadline = Date.now() + 20_000;
  while (up && up.exitCode === null && Date.now() < deadline) await sleep(200);
  if (up && up.exitCode === null) killTree(up.pid!);
  for (const d of made) {
    try {
      // Windows can hold a browser-profile or database file for a moment after its process exits.
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (err) {
      console.warn(`could not delete the staging temp folder ${d}: ${(err as Error).message}`);
    }
  }
}, 90_000);

function expectFailure(f: StepFailure, what: RegExp, cause: RegExp, next: RegExp): void {
  expect(f).toBeInstanceOf(StepFailure);
  expect(f.what).toMatch(what);
  expect(f.cause).toMatch(cause);
  expect(f.next).toMatch(next);
}

describe('staging tools: what a failure tells the operator', () => {
  it('a refused website names each hint by its text', () => {
    const f = probeRefusal('http://www.lakeside.test/', {
      result: 'UNSUPPORTED_SOURCE',
      code: 'NO_STRUCTURED_DATA',
      reason: 'no vehicle page has structured data',
      hints: [{ kind: 'website_html', detail: 'the pages are server-rendered HTML; staff can write a website_html config' }],
    });
    expectFailure(f, /NO_STRUCTURED_DATA/, /website_html: the pages are server-rendered HTML; staff can write a website_html config/, /no source was created/);
    expect(`${f.what} ${f.cause} ${f.next}`).not.toContain('[object Object]');
    expect(probeRefusal('http://x.test/', { result: 'UNSUPPORTED_SOURCE', code: 'JS_ONLY_NO_ENDPOINT', reason: 'canvas', hints: [] }).cause).toBe('canvas');
  });

  it('each admin CLI exit code gets its own cause and next command', () => {
    const where = { dir: '/tmp/stg', logsDir: '/tmp/stg/logs' };
    const ran = (code: number, stderr: string, stdout = '') => ({ code, stderr, stdout });
    expectFailure(cliFailure('listing dealerships', ['dealerships'], ran(1, 'cannot reach the cloud at http://127.0.0.1:1: ECONNREFUSED'), where), /exited 1: cannot reach/, /refused the request or could not be reached/, /status --dir/);
    expectFailure(cliFailure('adding the account', ['add-account'], ran(2, 'missing --handle'), where), /exited 2: missing --handle/, /arguments the admin CLI does not accept/, /report it/);
    expectFailure(cliFailure('waiting for the check', ['job', '--id', 'job_1', '--wait'], ran(3, 'job job_1 is still QUEUED after 90 s'), where), /exited 3/, /did not finish the job in time/, /job --id job_1 --wait/);
    const ended = JSON.stringify({ job_id: 'job_9', kind: 'VERIFY_LISTING', state: 'FAILED', failure_reason: 'LISTING_NOT_FOUND' });
    const f4 = cliFailure('waiting for the check', ['job', '--id', 'job_9', '--wait'], ran(4, 'job ended FAILED (LISTING_NOT_FOUND)', ended), where);
    expectFailure(f4, /exited 4/, /job job_9 ended FAILED, not VERIFIED \(LISTING_NOT_FOUND\)/, /job --id job_9/);
    expect(f4.cause).not.toMatch(/could not be reached/);
  });

  it('the staging cloud resolves only its fixture *.test names, to loopback', async () => {
    const resolve = fixtureResolver(['www.ridgeline-motors.test']);
    expect(await resolve('WWW.Ridgeline-Motors.test')).toEqual(['127.0.0.1']);
    for (const other of ['example.com', 'localhost', 'ridgeline-motors.test', 'www.ridgeline-motors.test.example.com']) {
      await expect(resolve(other), other).rejects.toMatchObject({ code: 'ENOTFOUND' });
    }
    expect(() => fixtureResolver(['www.dealer.com'])).toThrow(/\.test/);
    expect(() => fixtureResolver(['localhost'])).toThrow(/\.test/);
  });

  it('refuses a stack folder inside the repository that git does not ignore', () => {
    const tracked = path.join(REPO, 'scripts', 'staging', 'stack-here');
    let thrown: unknown;
    try {
      refuseUnignoredRepoDir(tracked);
    } catch (err) {
      thrown = err;
    }
    expectFailure(thrown as StepFailure, /inside the repository/, /git add/, /\.tmp/);
    expect(() => refuseUnignoredRepoDir(path.join(REPO, '.tmp', 'staging'))).not.toThrow();
    expect(() => refuseUnignoredRepoDir(path.join(os.tmpdir(), 'dreidas-staging'))).not.toThrow();
  });
});

describe('staging onboarding drill (testmarket only)', () => {
  it('refuses with an actionable message when no staging stack is running', async () => {
    const empty = tempDir('meta-lister-staging-none-');
    const r = await staging(['drill', '--dir', empty]);
    expect(r.code).toBe(1);
    expectActionable(r.out);
    expect(r.out).toContain('staging.ts up');
  });

  it('a dealership call that fails after the tenant was made: the next run adds the dealership to that tenant', { timeout: 120_000 }, async () => {
    const failed = await staging(['drill', '--dir', dir, '--steps', 'dealership'], { STAGING_DRILL_FAULT: 'dealership-call' });
    expect(failed.code, failed.out).toBe(1);
    expectActionable(failed.out);
    const tenantId = /tenant (ten_[0-9a-z]+)/.exec(failed.out)?.[1];
    expect(tenantId, failed.out).toBeTruthy();
    expect((await admin('GET', '/v1/admin/dealerships')).filter((d: Json) => d.name === state.dealership_name)).toEqual([]);

    const again = await staging(['drill', '--dir', dir, '--steps', 'dealership']);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(new RegExp(`dealership +DONE .*reused tenant ${tenantId}`));
    const rows = (await admin('GET', '/v1/admin/dealerships')).filter((d: Json) => d.name === state.dealership_name);
    expect(rows).toHaveLength(1);
    expect(rows[0].tenant_id).toBe(tenantId);
  });

  it('onboards a dealership end to end: pairing, accounts, remote sign-in, website, sync, planning, diagnostics', { timeout: 300_000 }, async () => {
    const r = await staging(['drill', '--dir', dir]);
    expect(r.out, r.out).toContain('Drill finished');
    expect(r.code, r.out).toBe(0);
    for (const step of STEPS) expect(r.out).toMatch(new RegExp(`\\] ${step} +(DONE|UNCHANGED)`));
    for (const secret of secrets()) expect(r.out).not.toContain(secret);
    expect(r.out).toContain('testmarket only');

    // Check the result through the API and testmarket's own state, not only through what the drill printed.
    const dealership = (await admin('GET', '/v1/admin/dealerships')).find((d: Json) => d.name === state.dealership_name);
    expect(dealership).toBeTruthy();
    const accounts = (await admin('GET', '/v1/admin/accounts')).filter((a: Json) => a.dealership_id === dealership.dealership_id);
    expect(accounts.map((a: Json) => a.status)).toEqual(['READY', 'READY']);
    const devices = (await admin('GET', '/v1/admin/devices')).filter((d: Json) => d.dealership_id === dealership.dealership_id);
    expect(devices).toHaveLength(1);
    const sources = await admin('GET', `/v1/admin/inventory/sources?dealership_id=${dealership.dealership_id}`);
    expect(sources).toHaveLength(1);
    // Five vehicles, two new accounts: the default ramp lets a new account start one listing a day, so two are listed
    // on testmarket and two plans wait at the daily limit. The fifth is the new F-150, whose page lists no mileage: it
    // is imported with the mileage empty and held (MILEAGE_MISSING) until the source's rule allows listing it.
    const truth = await testmarketTruth();
    const vins = truth.listings.map((l: Json) => l.vin);
    expect(vins).toHaveLength(2);
    expect(new Set(vins).size).toBe(2);
    for (const vin of vins) expect(RIDGELINE_VINS).toContain(vin);
    expect(r.out).toMatch(/plan +DONE +2 queued, 3 held \([^)]*MILEAGE_MISSING[^)]*ACCOUNT_AT_DAILY_LIMIT[^)]*\).*2 finished plans recorded/);
    expect(r.out).toMatch(/diagnostics +(DONE|UNCHANGED)/);
    expect(r.out).toContain('"dealership_id"');
  });

  it('a second run changes nothing and says so', { timeout: 240_000 }, async () => {
    // The first run recorded its own finished plans: a planning pass now has nothing to settle, queue or close.
    const dealershipId = (await admin('GET', '/v1/admin/dealerships')).find((d: Json) => d.name === state.dealership_name).dealership_id;
    const pass = (await fetch(`${state.cloud_control_url}/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-staging-token': state.cloud_control_token },
      body: JSON.stringify({ dealership_id: dealershipId }),
    }).then((res) => res.json())) as Json;
    expect({ settled: pass.settled, queued: pass.queued, closed: pass.closed, cancelledJobs: pass.cancelledJobs }).toEqual({ settled: [], queued: [], closed: [], cancelledJobs: [] });
    const before = await testmarketTruth();
    const r = await staging(['drill', '--dir', dir]);
    expect(r.code, r.out).toBe(0);
    for (const step of STEPS) expect(r.out).toMatch(new RegExp(`\\] ${step} +UNCHANGED`));
    expect(r.out).toMatch(/plan +UNCHANGED +0 queued.*0 finished plans recorded/);
    expect(r.out).toContain('nothing changed');
    expect((await testmarketTruth()).listings).toHaveLength(before.listings.length);
  });

  it('a wrong admin password stops the drill with an actionable message', async () => {
    const r = await staging(['drill', '--dir', dir], { META_LISTER_ADMIN_PASSWORD: 'not-the-staging-password' });
    expect(r.code).toBe(1);
    expectActionable(r.out);
    expect(r.out).toMatch(/password/i);
    expect(r.out).not.toContain('not-the-staging-password');
  });

  it('an unsupported dealer website is refused by the probe and no source is created', { timeout: 120_000 }, async () => {
    const r = await staging(['drill', '--dir', dir, '--steps', 'source', '--site', 'canvas-only']);
    expect(r.code).toBe(1);
    expectActionable(r.out);
    expect(r.out).toContain('JS_ONLY_NO_ENDPOINT');
    const dealership = (await admin('GET', '/v1/admin/dealerships')).find((d: Json) => d.name === state.dealership_name);
    expect(await admin('GET', `/v1/admin/inventory/sources?dealership_id=${dealership.dealership_id}`)).toHaveLength(1);
  });

  it('an unknown step name is a usage error that lists the steps', async () => {
    const r = await staging(['drill', '--dir', dir, '--steps', 'publish-to-facebook']);
    expect(r.code).toBe(2);
    expectActionable(r.out);
    for (const step of STEPS) expect(r.out).toContain(step);
  });

  it('recovery drill: worker killed mid-poll, cloud restarted on the same data, an UNKNOWN reconciled', { timeout: 300_000 }, async () => {
    const before = (await testmarketTruth()).listings.length;
    const r = await staging(['recover', '--dir', dir]);
    expect(r.out, r.out).toContain('Recovery drill finished');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/worker reconnected/i);
    expect(r.out).toMatch(/migrations applied on restart: 0/);
    expect(r.out).toMatch(/UNKNOWN \(WORKER_RESTART_AFTER_POSSIBLE_SEND\)/);
    expect(r.out).toMatch(/reconciled: VERIFIED/);
    for (const secret of secrets()) expect(r.out).not.toContain(secret);

    // No duplicate work anywhere: every VIN is listed once on testmarket, including the one whose reply was lost.
    const truth = await testmarketTruth();
    const counts = new Map<string, number>();
    for (const l of truth.listings) counts.set(l.vin, (counts.get(l.vin) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    expect(truth.listings).toHaveLength(before + 1);
    const jobId = /reconciled: VERIFIED \(job (\S+)\)/.exec(r.out)![1]!;
    const job = await admin('GET', `/v1/admin/jobs/${jobId}`);
    expect(job).toMatchObject({ kind: 'CREATE_LISTING', state: 'VERIFIED', attempt_no: 1 });
    expect(job.result.reconciled_by).toEqual(expect.any(String));
    // The restarted cloud and worker carry on: the onboarding drill still has nothing to do.
    const again = await staging(['drill', '--dir', dir]);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain('nothing changed');
  });
});
