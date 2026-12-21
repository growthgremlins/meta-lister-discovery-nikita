import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { fixtureSignIn } from './enroll.js';
import type { Evidence } from './evidence.js';
import { anchorFileName, sudo } from './lock-root.js';
import { adminCall, killTree, sleep, workerArgs } from './stack.js';

const execFileAsync = promisify(execFile);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface WorkerBoxOptions {
  evidence: Evidence;
  /** Short name: the data folder is worker-data-<name>, the logs worker-<name>-<n>.log. */
  name: string;
  /** The cloud's own URL, for this dealership's staff API calls. */
  apiUrl: string;
  /** What the worker talks to (usually a fault proxy in front of the cloud). */
  workerCloudUrl: string;
  /** A staff token of the dealership's own tenant: it makes the pairing code and the account. */
  staffToken: string;
  dealershipId: string;
  /** Testmarket base URL the salesperson account publishes to. */
  marketUrl: string;
  /** TEST FIXTURE: the testmarket user this box's account signs in as (owned test data only). */
  seller: { username: string; password: string; displayName: string };
}

/**
 * One more dealership box for an end-to-end test: its own paired identity, data folder, salesperson account and
 * persistent Chromium profile, running the same worker entry point (src/worker/main.ts) as a separate child process,
 * exactly as the Stack's own box does. Testmarket only.
 */
export class WorkerBox {
  worker: ChildProcess | null = null;
  private runs = 0;
  private readonly logs: string[] = [];

  private constructor(
    private readonly opts: WorkerBoxOptions,
    readonly dataDir: string,
    readonly deviceId: string,
    readonly accountId: string,
    private readonly pairingCode: string,
  ) {}

  static async pair(opts: WorkerBoxOptions): Promise<WorkerBox> {
    const call = (method: string, p: string, body?: unknown) => adminCall(opts.apiUrl, opts.staffToken, method, p, body);
    const dataDir = path.join(opts.evidence.dir, `worker-data-${opts.name}`);
    mkdirSync(dataDir, { recursive: true });
    const { code } = await call('POST', '/v1/admin/pairing-codes', { dealership_id: opts.dealershipId, device_name: `e2e-box-${opts.name}` });
    // Async: the cloud runs in this process and has to keep answering while the CLI waits for it.
    await execFileAsync(
      process.execPath,
      [...workerArgs(), 'pair', '--cloud', opts.workerCloudUrl, '--code', code, '--data-dir', dataDir, '--name', `e2e-box-${opts.name}`],
      { cwd: process.cwd() },
    );
    const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as Json;
    opts.evidence.record(`device.paired.${opts.name}`, { device_id: identity.device_id, dealership_id: identity.dealership_id });
    const account = await call('POST', '/v1/admin/accounts', {
      device_id: identity.device_id,
      display_name: opts.seller.displayName,
      platform: 'testmarket',
      platform_base_url: opts.marketUrl,
      external_handle: opts.seller.username,
    });
    const box = new WorkerBox(opts, dataDir, identity.device_id, account.account_id, code);
    await box.enrollWithFixture();
    await call('POST', `/v1/admin/accounts/${account.account_id}/ready`);
    opts.evidence.record(`account.ready.${opts.name}`, { account_id: account.account_id, platform: 'testmarket' });
    return box;
  }

  /** TEST FIXTURE: signs the salesperson in inside this box's own profile directory while its worker is stopped. */
  async enrollWithFixture(): Promise<void> {
    if (this.worker) throw new Error('stop the worker before using the enrollment fixture');
    const profile = path.join(this.dataDir, 'profiles', this.accountId);
    mkdirSync(profile, { recursive: true });
    const lockRoot = process.env['DREIDAS_LOCK_ROOT'];
    if (lockRoot) sudo('install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', path.join(lockRoot, anchorFileName(profile)));
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    try {
      await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), this.opts.marketUrl, this.opts.seller.username, this.opts.seller.password);
    } finally {
      await context.close();
    }
    this.opts.evidence.record(`account.enrolled_by_test_fixture.${this.opts.name}`, { account_id: this.accountId });
  }

  async start(): Promise<void> {
    if (this.worker) return;
    const logPath = path.join(this.opts.evidence.dir, `worker-${this.opts.name}-${++this.runs}.log`);
    this.logs.push(logPath);
    const log = createWriteStream(logPath);
    const child = spawn(process.execPath, [...workerArgs(), 'run', '--data-dir', this.dataDir, '--headless', 'true'], {
      cwd: process.cwd(),
      env: { ...process.env, META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '1000', META_LISTER_LEASE_MARGIN_MS: '500' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
    });
    child.stdout!.pipe(log);
    child.stderr!.pipe(log);
    this.worker = child;
    this.opts.evidence.record(`worker.started.${this.opts.name}`, { pid: child.pid, run: this.runs });
  }

  /** Graceful stop over IPC, with a hard kill after 20 s. */
  async stop(): Promise<void> {
    const child = this.worker;
    if (!child) return;
    this.worker = null;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.send({ cmd: 'stop' });
    await Promise.race([exited, sleep(20_000)]);
    if (child.exitCode === null) killTree(child.pid!);
    this.opts.evidence.record(`worker.stopped.${this.opts.name}`, { pid: child.pid });
  }

  /** Every log file this box's worker wrote, oldest first. */
  logPaths(): string[] {
    return [...this.logs];
  }

  /** Exact secret values this box created or used, for the secret scan. Never write them to evidence or logs. */
  knownSecrets(): string[] {
    const identity = JSON.parse(readFileSync(path.join(this.dataDir, 'identity.json'), 'utf8')) as Json;
    const keyLines = String(identity.private_key_pem)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length >= 16 && !line.startsWith('-----'));
    return [this.opts.seller.password, this.pairingCode, ...keyLines];
  }
}
