import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import type { CloudConfig } from '../../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../../src/cloud/server.js';
import { silentLogger } from '../../src/shared/log.js';
import { createTestmarketServer, type TestmarketServer } from '../../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './cloud.js';
import { fixtureSignIn } from './enroll.js';
import { anchorFileName, sudo } from './lock-root.js';
import { Evidence } from './evidence.js';
import { createFaultProxy, type FaultProxy } from './fault-proxy.js';
import { killProcessTree } from './proc-tree.js';

const execFileAsync = promisify(execFile);
/** Optional cloud parts an end-to-end test may run in the stack's cloud process (both are off by default). */
export type StackServerOptions = Pick<Parameters<typeof startCloudServer>[0], 'inventorySync' | 'listingPlanner'>;
const CONTROL_TOKEN = 'e2e-control-token-not-secret';
const ADMIN_PASSWORD = 'admin-pass-1'; // TEST FIXTURE: the platform admin created by openTestCloud() in ./cloud.ts
export const SELLER = { username: 'sam.seller', password: 'e2e-sam-password-1' };
const TERMINAL = ['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/**
 * Full local stack for end-to-end tests: testmarket + cloud in this process, the worker as a SEPARATE child process
 * (the same entry point the VM runs), with fault proxies in front of both the cloud and testmarket.
 */
export class Stack {
  worker: ChildProcess | null = null;
  private workerRuns = 0;
  private lastWorkerLog: string | null = null;

  private constructor(
    readonly evidence: Evidence,
    readonly tm: TestmarketServer,
    readonly tmProxy: FaultProxy,
    readonly t: TestCloud,
    readonly cloud: CloudServer,
    readonly cloudProxy: FaultProxy,
    readonly dataDir: string,
    readonly adminToken: string,
    readonly deviceId: string,
    readonly accountId: string,
    /** Every testmarket session id (tm_sid cookie value) handed out during this run, for the secret scan. */
    readonly issuedSessionIds: string[],
  ) {}

  static async start(name: string, overrides: Partial<CloudConfig> = {}, serverOptions: StackServerOptions = {}): Promise<Stack> {
    const evidence = new Evidence(name);
    const tm = await createTestmarketServer({ controlToken: CONTROL_TOKEN });
    tm.store.createUser({ username: SELLER.username, password: SELLER.password });
    const issuedSessionIds: string[] = [];
    const createSession = tm.store.createSession.bind(tm.store);
    tm.store.createSession = (userId: string) => {
      const sid = createSession(userId);
      issuedSessionIds.push(sid);
      return sid;
    };
    const tmProxy = await createFaultProxy(tm.url);
    const t = await openTestCloud(overrides);
    const cloud = await startCloudServer({
      cloud: t.cloud,
      reaperIntervalMs: 250,
      // Silent at every depth: the inventory sync and the planner take child loggers of their own child loggers.
      logger: silentLogger,
      ...serverOptions,
    });
    const cloudProxy = await createFaultProxy(cloud.url);
    const dataDir = path.join(evidence.dir, 'worker-data');
    mkdirSync(dataDir, { recursive: true });

    const login = await fetch(`${cloud.url}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ops@dreidas.test', password: ADMIN_PASSWORD }),
    });
    const adminToken = ((await login.json()) as Json).token as string;
    const call = (method: string, p: string, body?: unknown) => adminCall(cloud.url, adminToken, method, p, body);

    // Pair the worker exactly as an installer would: one-time code, then the worker CLI.
    const { code } = await call('POST', '/v1/admin/pairing-codes', { dealership_id: t.dealershipId, device_name: 'e2e-box' });
    // Must be async: the cloud runs in this process and has to keep answering while the CLI waits for it.
    await execFileAsync(process.execPath, [...workerArgs(), 'pair', '--cloud', cloudProxy.url, '--code', code, '--data-dir', dataDir, '--name', 'e2e-box'], {
      cwd: process.cwd(),
    });
    const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json;
    evidence.record('device.paired', { device_id: identity.device_id, dealership_id: identity.dealership_id });

    const account = await call('POST', '/v1/admin/accounts', {
      device_id: identity.device_id,
      display_name: 'Sam Seller',
      platform: 'testmarket',
      platform_base_url: tmProxy.url,
      external_handle: SELLER.username,
    });
    const stack = new Stack(evidence, tm, tmProxy, t, cloud, cloudProxy, dataDir, adminToken, identity.device_id, account.account_id, issuedSessionIds);
    await stack.enrollWithFixture();
    await call('POST', `/v1/admin/accounts/${account.account_id}/ready`);
    evidence.record('account.ready', { account_id: account.account_id, platform: 'testmarket', profile: path.join(dataDir, 'profiles', account.account_id) });
    return stack;
  }

  /** TEST FIXTURE: signs the salesperson in inside the worker's own profile directory while the worker is stopped. */
  async enrollWithFixture(): Promise<void> {
    if (this.worker) throw new Error('stop the worker before using the enrollment fixture');
    const profile = path.join(this.dataDir, 'profiles', this.accountId);
    mkdirSync(profile, { recursive: true });
    // Kernel-guard runs (DREIDAS_LOCK_ROOT set, e.g. on the G10): root provisions this profile's anchor, as enrollment will.
    const lockRoot = process.env['DREIDAS_LOCK_ROOT'];
    if (lockRoot) sudo('install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', path.join(lockRoot, anchorFileName(profile)));
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    try {
      await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), this.tmProxy.url, SELLER.username, SELLER.password);
    } finally {
      await context.close();
    }
    this.evidence.record('account.enrolled_by_test_fixture', { account_id: this.accountId });
  }

  async startWorker(): Promise<void> {
    if (this.worker) return;
    this.lastWorkerLog = path.join(this.evidence.dir, `worker-${++this.workerRuns}.log`);
    const log = createWriteStream(this.lastWorkerLog);
    const child = spawn(process.execPath, [...workerArgs(), 'run', '--data-dir', this.dataDir, '--headless', 'true'], {
      cwd: process.cwd(),
      env: { ...process.env, META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '1000', META_LISTER_LEASE_MARGIN_MS: '500' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32', // own process group on Linux; killTree also kills the browsers' own groups
    });
    child.stdout!.pipe(log);
    child.stderr!.pipe(log);
    this.worker = child;
    this.evidence.record('worker.started', { pid: child.pid, run: this.workerRuns });
  }

  /** Graceful stop (IPC message; works on Windows where signals are hard kills). */
  async stopWorker(): Promise<void> {
    const child = this.worker;
    if (!child) return;
    this.worker = null;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.send({ cmd: 'stop' });
    await Promise.race([exited, sleep(20_000)]);
    if (child.exitCode === null) killTree(child.pid!);
    this.evidence.record('worker.stopped', { pid: child.pid });
  }

  /** Crash: the worker AND its browsers die at once (SIGKILL). A process crash, not a power cut: disk caches survive. */
  async killWorker(): Promise<void> {
    const child = this.worker;
    if (!child) return;
    this.worker = null;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    killTree(child.pid!);
    await Promise.race([exited, sleep(10_000)]);
    this.evidence.record('worker.killed', { pid: child.pid });
  }

  admin(method: string, p: string, body?: unknown): Promise<Json> {
    return adminCall(this.cloud.url, this.adminToken, method, p, body);
  }

  async controlTm(p: string, body?: unknown): Promise<Json> {
    const res = await fetch(this.tm.url + p, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-control-token': CONTROL_TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  }

  /** Ground truth straight from testmarket's store (the test oracle, never visible to the worker). */
  truth() {
    return this.tm.store.snapshot();
  }

  async waitForJob(jobId: string, wanted: string[], timeoutMs = 45_000): Promise<Json> {
    const deadline = Date.now() + timeoutMs;
    let job: Json;
    while (Date.now() < deadline) {
      job = await this.admin('GET', `/v1/admin/jobs/${jobId}`);
      if (wanted.includes(job.state)) {
        this.evidence.record('job.reached', { job_id: jobId, kind: job.kind, state: job.state, attempt_no: job.attempt_no, result: job.result, failure_reason: job.failure_reason, history: job.history, events: job.events });
        return job;
      }
      if (TERMINAL.includes(job.state)) break;
      await sleep(150);
    }
    this.evidence.record('job.unexpected', { job_id: jobId, wanted, job });
    throw new Error(`job ${jobId} is ${job?.state} (reason ${job?.failure_reason}), wanted ${wanted.join('/')}`);
  }

  async waitFor<T>(what: string, probe: () => Promise<T | undefined | null | false>, timeoutMs = 45_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe();
      if (value) return value;
      await sleep(150);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /** The newest worker log file (null before the first start). */
  workerLogPath(): string | null {
    return this.lastWorkerLog;
  }

  /** Polls one job until predicate(job) holds. Unlike waitForJob it does not give up at a terminal state. */
  async waitForJobWhere(jobId: string, what: string, predicate: (job: Json) => boolean, timeoutMs = 45_000): Promise<Json> {
    const deadline = Date.now() + timeoutMs;
    let job: Json;
    while (Date.now() < deadline) {
      job = await this.admin('GET', `/v1/admin/jobs/${jobId}`);
      if (predicate(job)) {
        this.evidence.record('job.reached', {
          job_id: jobId,
          what,
          kind: job.kind,
          state: job.state,
          attempt_no: job.attempt_no,
          not_sent_retries: job.not_sent_retries,
          failure_reason: job.failure_reason,
          history: job.history,
          events: job.events,
        });
        return job;
      }
      await sleep(150);
    }
    this.evidence.record('job.unexpected', { job_id: jobId, what, job });
    throw new Error(`job ${jobId} never reached "${what}" (last state ${job?.state}, reason ${job?.failure_reason})`);
  }

  /**
   * Linux only: ids of running processes whose command line names this account's browser profile folder (the worker's
   * Chromium). Used right after a hard kill to prove that no browser outlived it (P9).
   */
  browserPidsForProfile(): number[] {
    if (process.platform !== 'linux') throw new Error('browserPidsForProfile reads /proc and runs on Linux only');
    const profile = path.join(this.dataDir, 'profiles', this.accountId);
    const pids: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').some((arg) => arg.includes(profile))) pids.push(Number(entry));
      } catch {
        // the process ended while we looked
      }
    }
    return pids;
  }

  /** Exact secret values this run created or used, for the secret scan. Never write them to evidence or logs. */
  knownSecrets(): string[] {
    const identity = JSON.parse(readFileSync(path.join(this.dataDir, 'identity.json'), 'utf8')) as Json;
    const keyLines = String(identity.private_key_pem)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length >= 16 && !line.startsWith('-----'));
    return [this.adminToken, ADMIN_PASSWORD, SELLER.password, CONTROL_TOKEN, ...keyLines, ...this.issuedSessionIds];
  }

  /**
   * sha256 of every device and staff token this cloud issued. The cloud stores only these hashes, and the worker's own
   * device tokens never leave the worker process, so the scan can recognise them only by hash.
   */
  async knownSecretHashes(): Promise<string[]> {
    const rows = await this.t.cloud.db.query<{ token_hash: string }>('SELECT token_hash FROM device_tokens UNION ALL SELECT token_hash FROM staff_tokens');
    return rows.map((row) => row.token_hash);
  }

  async close(): Promise<void> {
    await this.stopWorker();
    await this.cloudProxy.close();
    await this.cloud.close();
    await this.t.close();
    await this.tmProxy.close();
    await this.tm.close();
  }
}

/** node arguments that start the worker entry point (src/worker/main.ts) the way the VM runs it. */
export function workerArgs(): string[] {
  return ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts')];
}

/** One admin JSON API call with a staff bearer token; throws with the status and body on any non-2xx answer. */
export async function adminCall(base: string, token: string, method: string, p: string, body?: unknown): Promise<Json> {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as Json;
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

export function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else killProcessTree(pid); // Linux: the worker's group plus every browser group under it (see proc-tree.ts)
  } catch {
    // already gone
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
