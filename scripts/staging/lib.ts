import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared pieces of the staging tools (scripts/staging/). STAGING ONLY: everything here runs on this PC, on random
// localhost ports, against testmarket and our own fixture dealer site. Nothing reaches a real machine or Facebook.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export const REPO = path.resolve(import.meta.dirname, '..', '..');
export const TSX = ['--disable-warning=ExperimentalWarning', '--import', 'tsx'];
export const STATE_FILE = 'stack.json';
export const MARKER_FILE = '.dreidas-staging';
export const DEFAULT_DIR = path.join(os.tmpdir(), 'dreidas-staging');
export const STAGING_CMD = 'node --import tsx scripts/staging/staging.ts';

/** The fixture websites the stack serves, each under its own host name (resolved to 127.0.0.1 by the stub resolver). */
export const SITES = {
  ridgeline: { folder: 'ridgeline-motors', host: 'www.ridgeline-motors.test' },
  'canvas-only': { folder: 'unsupported/canvas-only', host: 'www.canvas-only-motors.test' },
  'robots-blocked': { folder: 'unsupported/robots-blocked', host: 'www.robots-blocked-motors.test' },
  challenge: { folder: 'unsupported/challenge', host: 'www.challenge-motors.test' },
} as const;
export type SiteName = keyof typeof SITES;
/** The generated synthetic website of the discovery profile (scripts/discovery/site.ts); .test like the fixtures. */
export const DISCOVERY_SITE_HOST = 'www.ridgeline-demo-motors.test';
/** Its photo host, like a dealer site's image CDN; the same fixture server answers it ("{{port}}" in the pages). */
export const DISCOVERY_PHOTO_HOST = 'photos.ridgeline-demo-motors.test';

/**
 * The staging cloud's DNS: each fixture host name to 127.0.0.1, every other name ENOTFOUND. It takes only names under
 * the reserved .test domain (RFC 2606), which can never belong to a real website, so the test-only loopback permission
 * the staging cloud uses reaches our own fixture servers and nothing else.
 */
export function fixtureResolver(hosts: readonly string[]): (hostname: string) => Promise<readonly string[]> {
  const known = new Set(hosts.map((h) => h.toLowerCase()));
  const real = [...known].filter((h) => !h.endsWith('.test'));
  if (real.length > 0) throw new Error(`the staging resolver maps only reserved *.test fixture names, not ${real.join(', ')}`);
  return async (hostname) => {
    if (known.has(hostname.toLowerCase())) return ['127.0.0.1'];
    throw Object.assign(new Error(`staging resolves only its fixture sites, not ${hostname}`), { code: 'ENOTFOUND' });
  };
}

export interface Salesperson {
  handle: string;
  name: string;
  password: string;
}

/**
 * dir/stack.json, written by "up". It holds generated staging-only secrets: mode 600 on Linux and macOS; on Windows the
 * file inherits the folder's access rules, so keep the folder under your own user (the default temp folder is).
 */
export interface StackState {
  version: 1;
  ready: boolean;
  pid: number;
  dir: string;
  started_at: string;
  control_url: string;
  control_token: string;
  cloud_url: string;
  cloud_control_url: string;
  cloud_control_token: string;
  testmarket_url: string;
  testmarket_control_token: string;
  /** The address the worker's browsers use for testmarket: a fault proxy in front of it (the recovery drill). */
  marketplace_url: string;
  sites: Record<SiteName, string>;
  extra_sites?: Record<string, string>;
  admin_email: string;
  admin_password: string;
  tenant_name: string;
  dealership_name: string;
  device_name: string;
  salespeople: Salesperson[];
  worker_dir: string;
  logs_dir: string;
}

/** A failure the operator can act on: what failed, why it most likely did, and the next command to run. */
export class StepFailure extends Error {
  constructor(
    readonly what: string,
    readonly cause: string,
    readonly next: string,
    readonly exitCode = 1,
  ) {
    super(what);
  }
}

export function printFailure(label: string, f: StepFailure): void {
  console.log(`FAILED ${label}`);
  console.log(`  What failed: ${f.what}`);
  console.log(`  Likely cause: ${f.cause}`);
  console.log(`  Next: ${f.next}`);
}

/**
 * Refuses a stack folder inside the repository unless git ignores it: the folder holds the staging admin password,
 * control tokens, the worker's device key and browser profiles, and one `git add .` would stage them.
 */
export function refuseUnignoredRepoDir(dir: string): void {
  const rel = path.relative(REPO, path.resolve(dir));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return; // outside the repository
  try {
    execFileSync('git', ['check-ignore', '-q', rel === '' ? '.' : rel.split(path.sep).join('/')], { cwd: REPO, stdio: 'ignore' });
    return; // ignored by git
  } catch (err) {
    // check-ignore exits 1 for a path git does not ignore; any other error (no git on this PC) is not this check's business.
    if ((err as { status?: number }).status !== 1) return;
  }
  throw new StepFailure(
    `the stack folder ${dir} is inside the repository and git does not ignore it`,
    'the folder holds staging secrets, the worker device key and browser profiles; a "git add" would stage them',
    `use --dir .tmp/staging (ignored by git), or leave --dir out to use ${DEFAULT_DIR}`,
    2,
  );
}

export function readState(dir: string): StackState {
  const file = path.join(dir, STATE_FILE);
  if (!existsSync(file)) {
    throw new StepFailure(
      `no staging stack in ${dir} (${STATE_FILE} is missing)`,
      'the stack was never started in this folder, or "down" stopped it',
      `${STAGING_CMD} up --dir "${dir}"   (keep it running in its own terminal), then run this command again`,
    );
  }
  const state = JSON.parse(readFileSync(file, 'utf8')) as StackState;
  if (!state.ready || !processAlive(state.pid)) {
    throw new StepFailure(
      `the staging stack in ${dir} is not running (pid ${state.pid})`,
      'its "up" process stopped or crashed; its logs are in ' + state.logs_dir,
      `${STAGING_CMD} up --dir <new empty folder>`,
    );
  }
  return state;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil<T>(timeoutMs: number, probe: () => Promise<T | null | undefined | false>, everyMs = 250): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(everyMs);
  }
}

/** JSON over HTTP with a short, explicit error. `status` 0 means the server could not be reached. */
export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly body: Json,
    message: string,
  ) {
    super(message);
  }
}

export async function http(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { 'content-type': 'application/json', ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new HttpFailure(0, null, `${new URL(url).origin} could not be reached (${(err as Error).message})`);
  }
  const text = await res.text();
  let body: Json = text;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    // not JSON
  }
  if (!res.ok) throw new HttpFailure(res.status, body, `${init.method ?? 'GET'} ${new URL(url).pathname} answered ${res.status} ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body)}`);
  return body;
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a node program from the repository (the admin CLI, the worker CLI) and returns its exit code and output. */
export function runNode(args: string[], env: Record<string, string> = {}, timeoutMs = 120_000): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: REPO, env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Removes known secret values from text before it is printed. */
export function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 6) out = out.split(secret).join('[redacted]');
  return out;
}

export function stateSecrets(state: StackState): string[] {
  return [state.admin_password, state.control_token, state.cloud_control_token, state.testmarket_control_token, ...state.salespeople.map((p) => p.password)];
}

/** Calls the staging supervisor ("up") or the staging cloud's own control port. Both answer only on 127.0.0.1. */
export function control(base: string, token: string, p: string, body?: unknown): Promise<Json> {
  return http(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-staging-token': token }, body });
}
