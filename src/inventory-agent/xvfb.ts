import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { x11Handshake } from '../infrastructure/runtime/x11_handshake.js';
import { encodeWildXauthority } from '../infrastructure/runtime/xauthority.js';

/*
 * The agent's private display, for a unit that provides none. Same binary and conventions as the worker's per-account
 * displays (src/infrastructure/runtime/xvfb_provider.ts): `Xvfb` from PATH, no TCP listener, a fresh MIT cookie in an
 * owner-only file so no other user of the machine can open the display, readiness proven by a real X handshake, and
 * nothing under /tmp/.X11-unix ever removed by us. Never xhost, never `-ac`, never a headless fallback.
 *
 * Differences, on purpose: one display for the whole process (the agent has one browser), a smaller screen, and
 * display numbers from 100 up, so the agent never competes with the worker's own choice among the first 64.
 */

export const XVFB_SCREEN = '1366x900x24';
const FIRST_DISPLAY = 100;
const DISPLAY_CANDIDATES = 64;
const SOCKET_DIR = '/tmp/.X11-unix';

export interface PrivateDisplay {
  /** For example ":100". */
  display: string;
  /** What a client needs to open this display. */
  env: { DISPLAY: string; XAUTHORITY: string };
  alive(): boolean;
  /** Stops the server (SIGTERM, then SIGKILL) and removes the cookie file. Safe to call twice. */
  stop(): Promise<void>;
}

export interface XvfbStartOptions {
  /** Folder for the cookie file; created owner-only. */
  authDir: string;
  xvfbPath?: string;
  readyTimeoutMs?: number;
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function terminate(child: ChildProcess, graceMs = 3000): Promise<void> {
  if (exited(child)) return;
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await Promise.race([gone, sleep(graceMs)]);
  if (!exited(child)) {
    child.kill('SIGKILL');
    await Promise.race([gone, sleep(graceMs)]);
  }
}

/** Starts Xvfb on the first free display number from 100 up and waits until it accepts our cookie. */
export async function startPrivateXvfb(opts: XvfbStartOptions): Promise<PrivateDisplay> {
  if (process.platform !== 'linux') throw new Error('a private Xvfb display exists on Linux only');
  const xvfbPath = opts.xvfbPath ?? 'Xvfb';
  const readyTimeoutMs = opts.readyTimeoutMs ?? 10_000;

  mkdirSync(opts.authDir, { recursive: true, mode: 0o700 });
  chmodSync(opts.authDir, 0o700);
  const xauth = path.join(opts.authDir, 'Xauthority');
  const cookie = randomBytes(16);
  rmSync(xauth, { force: true });
  writeFileSync(xauth, encodeWildXauthority(cookie), { mode: 0o600, flag: 'wx' });

  let lastProblem = 'no free display number';
  for (let n = FIRST_DISPLAY; n < FIRST_DISPLAY + DISPLAY_CANDIDATES; n++) {
    const socketPath = `${SOCKET_DIR}/X${n}`;
    if (existsSync(socketPath) || existsSync(`/tmp/.X${n}-lock`)) continue;

    const child = spawn(xvfbPath, [`:${n}`, '-screen', '0', XVFB_SCREEN, '-nolisten', 'tcp', '-auth', xauth, '-noreset'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      shell: false,
    });
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('latin1')).slice(-2000);
    });
    let spawnError: NodeJS.ErrnoException | undefined;
    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnError = err;
    });

    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (!ready && !spawnError && !exited(child) && Date.now() < deadline) {
      try {
        await x11Handshake(socketPath, cookie, Math.min(2000, Math.max(1, deadline - Date.now())));
        ready = true;
      } catch {
        await sleep(50);
      }
    }
    if (spawnError) {
      rmSync(xauth, { force: true });
      throw new Error(spawnError.code === 'ENOENT' ? 'the Xvfb binary was not found (package xvfb)' : `Xvfb could not be started (${spawnError.code ?? 'unknown error'})`);
    }
    if (!ready) {
      // Another server took this number between the check and the start, or this one never came up: try the next.
      lastProblem = exited(child) ? `Xvfb exited on display :${n}: ${stderrTail.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 200)}` : `Xvfb on display :${n} was not ready in time`;
      await terminate(child);
      continue;
    }

    let stopped: Promise<void> | undefined;
    return {
      display: `:${n}`,
      env: { DISPLAY: `:${n}`, XAUTHORITY: xauth },
      alive: () => !exited(child),
      stop: () => {
        stopped ??= (async () => {
          await terminate(child);
          rmSync(xauth, { force: true });
        })();
        return stopped;
      },
    };
  }
  rmSync(xauth, { force: true });
  throw new Error(`no private display could be started: ${lastProblem}`);
}
