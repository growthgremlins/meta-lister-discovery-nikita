import { spawnSync } from 'node:child_process';
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DisplayLease } from '../../src/infrastructure/runtime/display.js';

/**
 * Headed-test gate and launch-proof helpers (spec ADR-10).
 *
 *   required = META_LISTER_HEADED_TESTS==='1' || (linux && CI==='true')
 *
 * Usage in a test file:
 *   headedDescribe('my suite', () => { it(...) });          // NOT RUN skip, or a hard failure when required but impossible
 *   const proof = await launchProof({ pid, lease, ... });    // items 1-4, throws on the first violated item
 *   await assertFencedAfterXvfbKill(lease, () => supervisor.isFenced(accountId), monitorMs);  // item 5
 */
export interface HeadedGate {
  required: boolean;
  /** the flag that made it required, when required */
  requiredBy: string | null;
  /** set when a headed run is impossible here */
  impossible: string | null;
  xvfbVersion: string | null;
}

export function headedGate(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): HeadedGate {
  const byFlag = env['META_LISTER_HEADED_TESTS'] === '1';
  const byCi = platform === 'linux' && env['CI'] === 'true';
  const requiredBy = byFlag ? 'META_LISTER_HEADED_TESTS=1' : byCi ? 'CI=true on linux' : null;
  let impossible: string | null = null;
  let xvfbVersion: string | null = null;
  if (platform !== 'linux') impossible = `not Linux (${platform})`;
  else {
    const v = spawnSync('Xvfb', ['-version'], { encoding: 'utf8' });
    if (v.error || v.status === null) impossible = 'Xvfb is not installed';
    else xvfbVersion = `${v.stdout}${v.stderr}`.trim().split('\n').pop() ?? '';
  }
  return { required: requiredBy !== null, requiredBy, impossible, xvfbVersion };
}

const printed = new Set<string>();
function printOnce(line: string): void {
  if (printed.has(line)) return;
  printed.add(line);
  // Not console.log: vitest 4 drops console output written while a file is being collected; stdout writes pass through.
  process.stdout.write(`${line}
`);
}

/** describe() that skips with `HEADED TESTS: NOT RUN (<reason>)`, or fails when required but impossible. Never passes silently. */
export function headedDescribe(title: string, body: (gate: HeadedGate) => void, gate: HeadedGate = headedGate()): void {
  if (gate.required) {
    printOnce(`HEADED TESTS: required=true (${gate.requiredBy})`);
    if (gate.xvfbVersion) printOnce(`Xvfb -version: ${gate.xvfbVersion}`);
    if (gate.impossible) {
      describe(title, () => {
        it('headed tests are required but cannot run here', () => {
          throw new Error(`HEADED TESTS required (${gate.requiredBy}) but impossible: ${gate.impossible}`);
        });
      });
      return;
    }
    describe(title, () => body(gate));
    return;
  }
  printOnce(`HEADED TESTS: NOT RUN (${gate.impossible ?? 'not required: set META_LISTER_HEADED_TESTS=1'})`);
  describe.skip(title, () => body(gate));
}

/** Chromium binary check for item 1: realpath ends in chrome-linux64/chrome under the pinned chromium-1248 directory. */
export function isPinnedChromeExe(realExe: string): boolean {
  return /chromium-1248[\/]chrome-linux64[\/]chrome$/.test(realExe);
}

export interface LaunchProofInput {
  /** the browser process pid; must be non-null */
  pid: number | null | undefined;
  lease: Pick<DisplayLease, 'display' | 'env' | 'serverPid'>;
  /** seam: `ss -xpnH` output */
  ssText?: () => string;
  /** the lease's Xauthority cookie holder: handshake via lease.verify() */
  verify: () => Promise<{ ok: true }>;
  procRoot?: string;
}

/** /proc cmdline text to tokens: split on NUL fields AND spaces, because Chromium may retitle it into one space-joined field. */
export function cmdlineTokens(raw: string): string[] {
  return raw.split('\0').flatMap((f) => f.split(' ')).filter(Boolean);
}

/** Item 2: no --headless* in any NUL field or any space-split token (a retitled cmdline is one joined field). */
export function assertNotHeadless(rawCmdline: string): void {
  const fields = rawCmdline.split('\0');
  const hits = [...fields, ...cmdlineTokens(rawCmdline)].filter((a) => a.startsWith('--headless'));
  expect(hits, '2: no --headless* argument').toEqual([]);
}

interface SsRow {
  local: string;
  linode: string;
  peer: string;
  pinode: string;
  users: number[];
}

/** Parse `ss -xpnH` output: drop a leading u_* Netid token, then local=t[3], linode=t[4], peer=t[5], pinode=t[6]. */
export function parseSs(text: string): SsRow[] {
  const rows: SsRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const t = line.trim().split(/\s+/);
    if (t[0]?.startsWith('u_')) t.shift();
    if (t.length < 6) continue;
    rows.push({
      local: t[3] ?? '',
      linode: t[4] ?? '',
      peer: t[5] ?? '',
      pinode: t[6] ?? '',
      users: [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])),
    });
  }
  return rows;
}

export interface DisplayIdentityInput {
  pid: number;
  display: string;
  /** the lease's Xvfb pid */
  serverPid: number;
  /** `ss -xpnH` output (default: run ss; a failure fails item 3) */
  ssText?: () => string;
  procRoot?: string;
  pollMs?: number;
}

const defaultSs = (): string => {
  const r = spawnSync('ss', ['-xpnH'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`ss failed: ${r.error?.message ?? `exit ${String(r.status)}`}`);
  return r.stdout;
};

/** Counts behind item 3, returned for the evidence line (no paths, no environ contents). */
export interface DisplayIdentityCounts {
  x11_mine: number;
  server_owned: boolean;
  x11_other: number;
  environ: 'empty' | 'unreadable' | 'display_match' | 'no_display';
}

/**
 * Item 3: the browser main is a client of the lease's X socket (owned by the lease's Xvfb) and of no other X server.
 * Environ is only a supplementary check: a zeroed environ (retitled main) is no failure, a mismatching DISPLAY is.
 */
export async function assertDisplayIdentity(i: DisplayIdentityInput): Promise<DisplayIdentityCounts> {
  const sock = `/tmp/.X11-unix/X${i.display.slice(1)}`;
  const deadline = Date.now() + (i.pollMs ?? 2000);
  let mine = 0;
  let serverOwned = false;
  let other = 0;
  for (;;) {
    let rows: SsRow[];
    try {
      rows = parseSs((i.ssText ?? defaultSs)());
    } catch (e) {
      throw new Error(`3: cannot read socket table (fail closed): ${(e as Error).message}`);
    }
    const leaseInodes = new Set(rows.filter((r) => r.local === sock).map((r) => r.linode));
    const serverRows = rows.filter((r) => r.local === sock);
    const clientRows = rows.filter((r) => r.users.includes(i.pid) && r.local.startsWith('/tmp/.X11-unix/') === false);
    const own = clientRows.filter((r) => leaseInodes.has(r.pinode) || r.peer === sock);
    mine = own.length;
    // server-side rows (local === sock) are owned by Xvfb; a client's peer inode is a server-side local inode
    serverOwned = mine > 0 && own.every((r) => serverRows.some((s) => s.linode === r.pinode && s.users.includes(i.serverPid)));
    const xInodes = new Map<string, string>();
    for (const r of rows) if (r.local.startsWith('/tmp/.X11-unix/X')) xInodes.set(r.linode, r.local);
    other = clientRows.filter((r) => xInodes.has(r.pinode) && xInodes.get(r.pinode) !== sock).length;
    if ((mine > 0 && serverOwned && other === 0) || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(mine, `3a: browser pid ${i.pid} is a client of the lease X socket (${sock})`).toBeGreaterThan(0);
  expect(serverOwned, `3b: the lease X socket rows are owned by Xvfb pid ${i.serverPid}`).toBe(true);
  expect(other, '3c: browser has no connection to any other X server').toBe(0);
  let env = '';
  let environ: DisplayIdentityCounts['environ'] = 'empty';
  try {
    env = readFileSync(`${i.procRoot ?? '/proc'}/${i.pid}/environ`, 'utf8');
  } catch {
    // unreadable: the socket proof above stands
    environ = 'unreadable';
  }
  if (/[^\0]/.test(env)) {
    const d = env.split('\0').find((l) => l.startsWith('DISPLAY='));
    environ = d === undefined ? 'no_display' : 'display_match';
    if (d !== undefined) expect(d, '3d: DISPLAY in environ equals the lease display').toBe(`DISPLAY=${i.display}`);
  }
  return { x11_mine: mine, server_owned: serverOwned, x11_other: other, environ };
}

/** Items 1-4. Throws a descriptive error on the first violated item. Linux only. */
export async function launchProof(i: LaunchProofInput): Promise<{ exe: string; display: DisplayIdentityCounts }> {
  expect(i.pid, 'a browser pid must exist before any launch assertion').toBeTruthy();
  const root = `${i.procRoot ?? '/proc'}/${String(i.pid)}`;
  const exe = realpathSync(readlinkSync(`${root}/exe`));
  expect(isPinnedChromeExe(exe), `1: exe ${exe} is not the pinned chromium-1248 chrome-linux64/chrome`).toBe(true);
  assertNotHeadless(readFileSync(`${root}/cmdline`, 'utf8'));
  const display = await assertDisplayIdentity({ pid: Number(i.pid), display: i.lease.display, serverPid: i.lease.serverPid, ssText: i.ssText, procRoot: i.procRoot });
  expect((await i.verify()).ok, '4: live handshake').toBe(true);
  return { exe, display };
}

/** Item 5: kill the owned Xvfb, then the supervisor must fence within monitorMs + 1s. */
export async function assertFencedAfterXvfbKill(lease: Pick<DisplayLease, 'serverPid'>, isFenced: () => boolean, monitorMs: number): Promise<number> {
  const t0 = Date.now();
  process.kill(lease.serverPid, 'SIGKILL');
  const limit = monitorMs + 1000;
  while (Date.now() - t0 <= limit) {
    if (isFenced()) return Date.now() - t0;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`5: account not fenced within ${limit} ms of killing Xvfb`);
}

