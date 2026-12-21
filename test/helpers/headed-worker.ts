import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { chromium } from 'playwright';
import { fixtureSignIn } from './enroll.js';
import { anchorFileName, sudo } from './lock-root.js';
import type { DisplayLease } from '../../src/infrastructure/runtime/display.js';
import { assertDisplayIdentity, assertNotHeadless, isPinnedChromeExe, type DisplayIdentityCounts } from './headed.js';
import { workerArgs, type Stack } from './stack.js';

/** Test helpers shared by the headed end-to-end files (cycle2 M8). TestMarket only; no cookie is ever read here. */
export interface OwnerInfo {
  pid: number;
  display: string;
  dir: string;
}

/** What the provider recorded under <runtimeDir>/x11/<key>/owner.json (pid and display only; no secrets). */
export function ownerRecords(runtimeDir: string): OwnerInfo[] {
  const root = path.join(runtimeDir, 'x11');
  if (!existsSync(root)) return [];
  const out: OwnerInfo[] = [];
  for (const key of readdirSync(root)) {
    try {
      const rec = JSON.parse(readFileSync(path.join(root, key, 'owner.json'), 'utf8')) as { pid: number; display: string };
      out.push({ pid: rec.pid, display: rec.display, dir: path.join(root, key) });
    } catch {
      /* no readable record */
    }
  }
  return out;
}

/** Spawns the real worker entry point in headed mode against the Stack's cloud; stack.worker is the child. */
export function startHeadedWorker(stack: Stack, runtimeDir: string): ChildProcess {
  if (stack.worker) throw new Error('a worker is already running');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    META_LISTER_BROWSER_MODE: 'headed',
    TMPDIR: runtimeDir,
    META_LISTER_POLL_MS: '150',
    META_LISTER_HEARTBEAT_MS: '1000',
    META_LISTER_LEASE_MARGIN_MS: '500',
  };
  delete env['META_LISTER_HEADLESS'];
  delete env['META_LISTER_UNSAFE_NO_PROFILE_LOCKS']; // the guard rule: a real lock root is in DREIDAS_LOCK_ROOT
  const log = createWriteStream(path.join(stack.evidence.dir, `worker-headed-${Date.now()}.log`));
  const child = spawn(process.execPath, [...workerArgs(), 'run', '--data-dir', stack.dataDir], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: true,
  });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  stack.worker = child;
  return child;
}

/** True when the cmdline names exactly this profile: the flag value ends at a space, a NUL or the end (no prefix match). */
function namesProfile(cmd: string, profileDir: string): boolean {
  const flag = `--user-data-dir=${profileDir}`;
  for (let at = cmd.indexOf(flag); at !== -1; at = cmd.indexOf(flag, at + 1)) {
    const next = cmd.charAt(at + flag.length);
    if (next === '' || next === ' ' || next === '\0') return true;
  }
  return false;
}

/** The browser main process (no --type=) that owns this profile directory, or undefined when none exists. */
export function browserMainPid(profileDir: string, procRoot = '/proc'): number | undefined {
  for (const d of readdirSync(procRoot).filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = readFileSync(`${procRoot}/${d}/cmdline`, 'utf8');
      if (namesProfile(cmd, profileDir) && !cmd.includes('--type=')) return Number(d);
    } catch {
      /* gone */
    }
  }
  return undefined;
}

/** Seams for the fail-closed unit test (test/headed-helper.worker.test.ts): a fake /proc and `ss -xpnH` text. */
export interface HeadedBrowserProbe {
  procRoot?: string;
  ssText?: () => string;
  pollMs?: number;
}

/** realpath on a Windows dev box returns backslashes; Linux paths are left exactly as they are. */
const slashPath = (p: string): string => (path.sep === '\\' ? p.split(path.sep).join('/') : p);

/**
 * Items 1-3 of the launch proof for the browser main process that owns this profile directory, on its lease display.
 * Chromium retitles its main process: on the G10 its cmdline is one space-joined field and its environ reads as zeros
 * (R1 EVIDENCE environ=empty; R3 failed on exactly this in W2e 2026-11-16). The display is therefore proved through the
 * lease's X socket (assertDisplayIdentity, items 3a-3c); environ is a supplementary check only, and a readable environ
 * naming another DISPLAY still fails (3d). Fails closed: no browser, wrong binary, --headless, or no proof of the socket.
 */
export async function assertHeadedBrowser(
  profileDir: string,
  lease: Pick<DisplayLease, 'display' | 'serverPid'>,
  probe: HeadedBrowserProbe = {},
): Promise<{ pid: number; display: DisplayIdentityCounts }> {
  const procRoot = probe.procRoot ?? '/proc';
  const pid = browserMainPid(profileDir, procRoot);
  expect(pid, `no headed browser process for profile ${path.basename(profileDir)}`).toBeTruthy();
  const exe = realpathSync(readlinkSync(`${procRoot}/${String(pid)}/exe`));
  expect(isPinnedChromeExe(slashPath(exe)), '1: browser is not the pinned chromium chrome-linux64/chrome').toBe(true);
  assertNotHeadless(readFileSync(`${procRoot}/${String(pid)}/cmdline`, 'utf8'));
  const display = await assertDisplayIdentity({
    pid: pid!,
    display: lease.display,
    serverPid: lease.serverPid,
    ssText: probe.ssText,
    procRoot: probe.procRoot,
    pollMs: probe.pollMs,
  });
  return { pid: pid!, display };
}

/** TEST FIXTURE: adds a second salesperson account (own testmarket user, own profile) to the stack's device. */
export async function addSecondAccount(stack: Stack, seller: { username: string; password: string }): Promise<{ accountId: string; profile: string }> {
  stack.tm.store.createUser({ username: seller.username, password: seller.password });
  const account = await stack.admin('POST', '/v1/admin/accounts', {
    device_id: stack.deviceId,
    display_name: 'Second Seller',
    platform: 'testmarket',
    platform_base_url: stack.tmProxy.url,
    external_handle: seller.username,
  });
  const profile = path.join(stack.dataDir, 'profiles', account.account_id as string);
  mkdirSync(profile, { recursive: true });
  const lockRoot = process.env['DREIDAS_LOCK_ROOT'];
  if (lockRoot) sudo('install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', path.join(lockRoot, anchorFileName(profile)));
  const context = await chromium.launchPersistentContext(profile, { headless: true });
  try {
    await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), stack.tmProxy.url, seller.username, seller.password);
  } finally {
    await context.close();
  }
  await stack.admin('POST', `/v1/admin/accounts/${account.account_id}/ready`);
  return { accountId: account.account_id as string, profile };
}
