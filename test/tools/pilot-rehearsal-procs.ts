import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { cleanEnv } from '../helpers/entrypoints.js';
import { killTree, sleep } from '../helpers/stack.js';

// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). Starts the COMPILED programs from `npm run build` as separate
// processes, the way an operator starts them: dist/cloud/main.js (through pilot-rehearsal-cloud-entry.mjs, see there
// why), dist/testmarket/main.js and dist/worker/main.js. Every process gets a clean environment (nothing a pilot shell
// may have loaded) plus only the settings the rehearsal names. Output goes to a log file in the run's evidence folder.

const execFileAsync = promisify(execFile);
const NODE_ARGS = ['--disable-warning=ExperimentalWarning', '--enable-source-maps'];
export const DIST = {
  cloudEntry: path.resolve('test/tools/pilot-rehearsal-cloud-entry.mjs'),
  cloud: path.resolve('dist/cloud/main.js'),
  testmarket: path.resolve('dist/testmarket/main.js'),
  worker: path.resolve('dist/worker/main.js'),
  adminCli: path.resolve('ops/tools/meta-lister-admin.mjs'),
};

export function distBuilt(): boolean {
  return [DIST.cloud, DIST.testmarket, DIST.worker, path.resolve('dist/cloud/inventory/fetch/index.js'), path.resolve('dist/cloud/inventory/fetch/test-only.js')].every(
    (f) => existsSync(f),
  );
}

/** `npm run build` (tsc -p tsconfig.build.json), run through node so no shell is involved. */
export async function buildDist(): Promise<{ ms: number; output: string }> {
  const started = Date.now();
  const tsc = path.resolve('node_modules/typescript/bin/tsc');
  const { stdout, stderr } = await execFileAsync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: process.cwd(), timeout: 300_000 });
  return { ms: Date.now() - started, output: `${stdout}${stderr}` };
}

/** The development profile guard for a worker on this machine, unless the run sets a real lock root. */
function guardEnv(): Record<string, string> {
  return process.env['DREIDAS_LOCK_ROOT'] ? { DREIDAS_LOCK_ROOT: process.env['DREIDAS_LOCK_ROOT'] } : { META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1' };
}

export class Proc {
  private out = '';
  readonly exited: Promise<number | null>;
  url = '';

  constructor(
    readonly name: string,
    readonly child: ChildProcess,
    readonly logFile: string,
    log: WriteStream,
  ) {
    this.exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const take = (chunk: Buffer) => {
      const text = chunk.toString();
      this.out += text;
      if (this.out.length > 2_000_000) this.out = this.out.slice(-1_000_000);
      log.write(text);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    void this.exited.then(() => log.end());
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  output(): string {
    return this.out;
  }

  /** Resolves with the first JSON log line containing `msg` (and a url when `needUrl`). */
  waitForLog(msg: string, timeoutMs: number, needUrl = false): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const look = () => {
        for (const line of this.out.split('\n')) {
          if (!line.includes(msg)) continue;
          try {
            const record = JSON.parse(line) as Record<string, unknown>;
            if (needUrl && typeof record['url'] !== 'string') continue;
            resolve(record);
            return;
          } catch {
            // half a line; the next look completes it
          }
        }
        if (!this.alive) return reject(new Error(`${this.name} exited (${this.child.exitCode}) before logging "${msg}":\n${this.out.slice(-4000)}`));
        if (Date.now() > deadline) return reject(new Error(`${this.name} did not log "${msg}" within ${timeoutMs} ms:\n${this.out.slice(-4000)}`));
        setTimeout(look, 100);
      };
      look();
    });
  }

  /** Hard kill of the process and everything it started (on Windows a signal is a hard kill anyway). */
  async kill(): Promise<void> {
    if (this.alive && this.child.pid) killTree(this.child.pid);
    await Promise.race([this.exited, sleep(15_000)]);
  }

  /** The worker's graceful stop (IPC message, works on Windows); a hard kill if it does not stop in time. */
  async stopWorker(): Promise<void> {
    if (!this.alive) return;
    try {
      this.child.send?.({ cmd: 'stop' });
    } catch {
      // the channel is already closed
    }
    await Promise.race([this.exited, sleep(20_000)]);
    await this.kill();
  }
}

function launch(name: string, script: string, args: string[], env: NodeJS.ProcessEnv, logFile: string, ipc = false): Proc {
  const log = createWriteStream(logFile, { flags: 'a' });
  const child = spawn(process.execPath, [...NODE_ARGS, script, ...args], {
    cwd: process.cwd(),
    env,
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32', // own process group on Linux, so killTree reaches the browsers too
  });
  return new Proc(name, child, logFile, log);
}

export interface CloudSettings {
  dataDir: string;
  port: number;
  adminEmail: string;
  adminPassword: string;
  ghlKeyFile: string;
  ghlSimulatorUrl: string;
  fixtureHosts: string[];
  contactUrl: string;
  inboxSyncMinutes: number;
}

/** The pilot settings, switched on through the environment exactly as an operator sets them (docs/ops/PILOT_REHEARSAL.md). */
export function cloudEnv(s: CloudSettings): NodeJS.ProcessEnv {
  return cleanEnv({
    CLOUD_DATA_DIR: s.dataDir,
    CLOUD_HOST: '127.0.0.1',
    CLOUD_PORT: String(s.port),
    BOOTSTRAP_ADMIN_EMAIL: s.adminEmail,
    BOOTSTRAP_ADMIN_PASSWORD: s.adminPassword,
    // pil-1: inventory sync and listing planner
    META_LISTER_INVENTORY_SYNC: '1',
    META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '15',
    META_LISTER_INVENTORY_CONTACT_URL: s.contactUrl,
    META_LISTER_LISTING_PLANNER: '1',
    META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: '2',
    // ops-4: scheduled inbox sync
    META_LISTER_INBOX_SYNC_MINUTES: String(s.inboxSyncMinutes),
    // ghl: enabled, against the fake GHL (a loopback simulator URL; the links are sandbox, write mode TESTMARKET)
    META_LISTER_GHL_ENABLED: '1',
    META_LISTER_GHL_KEY_FILE: s.ghlKeyFile,
    META_LISTER_GHL_SIMULATOR_URL: s.ghlSimulatorUrl,
    // TESTS ONLY: read by pilot-rehearsal-fetch-wrapper.mjs, never by the cloud itself
    TEST_FIXTURE_SITE_HOSTS: s.fixtureHosts.join(','),
  });
}

export async function startCloud(env: NodeJS.ProcessEnv, logFile: string): Promise<Proc> {
  const proc = launch('cloud', DIST.cloudEntry, [], env, logFile);
  const ready = await proc.waitForLog('cloud listening', 90_000, true);
  proc.url = String(ready['url']);
  return proc;
}

export async function startTestmarket(controlToken: string, port: number, logFile: string): Promise<Proc> {
  const env = cleanEnv({ TESTMARKET_CONTROL_TOKEN: controlToken, TESTMARKET_HOST: '127.0.0.1', TESTMARKET_PORT: String(port) });
  const proc = launch('testmarket', DIST.testmarket, [], env, logFile);
  const ready = await proc.waitForLog('testmarket listening', 30_000, true);
  proc.url = String(ready['url']);
  return proc;
}

/** `worker pair`, the installer's step on the box: a one-time code, then the identity in <dataDir>/identity.json. */
export async function pairWorker(cloudUrl: string, code: string, dataDir: string, name: string): Promise<string> {
  const { stdout, stderr } = await execFileAsync(process.execPath, [...NODE_ARGS, DIST.worker, 'pair', '--cloud', cloudUrl, '--code', code, '--data-dir', dataDir, '--name', name], {
    cwd: process.cwd(),
    env: cleanEnv(guardEnv()),
    timeout: 60_000,
  });
  return `${stdout}${stderr}`;
}

export function startWorker(dataDir: string, logFile: string, name: string): Proc {
  const env = cleanEnv({ ...guardEnv(), META_LISTER_POLL_MS: '150', META_LISTER_HEARTBEAT_MS: '1000', META_LISTER_LEASE_MARGIN_MS: '500' });
  return launch(name, DIST.worker, ['run', '--data-dir', dataDir, '--headless', 'true'], env, logFile, true);
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

/** ops/tools/meta-lister-admin.mjs, the operator's admin CLI. Never throws on a non-zero exit: the caller checks `code`. */
export async function adminCli(cloudUrl: string, token: string | null, args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  const env = cleanEnv({ META_LISTER_CLOUD_URL: cloudUrl, ...(token ? { META_LISTER_ADMIN_TOKEN: token } : {}), ...extraEnv });
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [DIST.adminCli, ...args], { cwd: process.cwd(), env, timeout: 180_000 });
    return { code: 0, stdout, stderr, json: parseJson(stdout) };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(err), json: parseJson(e.stdout ?? '') };
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
