// Single instance: <state dir>/supervisor.lock, created with openSync(..., 'wx'), holds {pid, token, startedAt}; the
// heartbeat lives in the supervisor row. lockDecision() says whether an existing lock may be taken over: only when its
// holder is provably gone. The engine also checks on every tick that the supervisor row still carries its own token.
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pidAlive, processInfo } from './proc.mjs';
import { now, parseJson, UserError, uuid } from './util.mjs';

export const lockPath = (stateDir) => path.join(stateDir, 'supervisor.lock');
/** A process that started this long after the lock was written cannot be the process that wrote it. */
const START_SLACK_MS = 2000;

export function readLock(stateDir) {
  try {
    const file = lockPath(stateDir);
    return { ...parseJson(readFileSync(file, 'utf8'), {}), mtime: statSync(file).mtimeMs };
  } catch { return null; }
}

/** Heartbeat of the lock holder: the supervisor row when its token matches the lock, else the lock's start time. */
export function holderHeartbeat(store, holder) {
  const row = store.supervisorRow();
  if (row?.token && row.token === holder.token && row.heartbeat_at) return row.heartbeat_at;
  return holder.startedAt ?? holder.mtime ?? 0;
}

/**
 * Take over or refuse an existing lock. Pure: the tests call it with every combination.
 * - dead pid: take over.
 * - start time known: a process started after the lock was written got a freed pid (Windows reuses them at once):
 *   take over. Otherwise it is the holder, whatever its command line says: refuse (fresh) or refuse as possibly hung.
 * - start time unknown: a fresh heartbeat always refuses. A stale one is taken over only when the command line is
 *   readable and is not a supervisor's; an empty or unreadable one (an elevated process) refuses as possibly hung.
 * @returns {{action: 'takeover' | 'refuse', why: 'dead' | 'reused' | 'running' | 'hung'}}
 */
export function lockDecision({ alive, startMs = null, commandLine = null, lockStartedAt, heartbeatAgeMs, freshMs }) {
  if (!alive) return { action: 'takeover', why: 'dead' };
  const fresh = heartbeatAgeMs < freshMs;
  if (startMs != null && lockStartedAt != null) {
    if (startMs > lockStartedAt + START_SLACK_MS) return { action: 'takeover', why: 'reused' };
    return { action: 'refuse', why: fresh ? 'running' : 'hung' };
  }
  if (fresh) return { action: 'refuse', why: 'running' };
  if (commandLine && !/supervisor\.mjs/i.test(commandLine)) return { action: 'takeover', why: 'reused' };
  return { action: 'refuse', why: 'hung' };
}

/**
 * Whether a lock holder's pid is alive, with its processInfo. processInfo takes seconds on Windows (PowerShell): a pid
 * that ends while it is read (a freed holder pid handed to a short-lived process, which Windows does at once) reads as
 * "start unknown", so it is checked again: gone then is dead, not a running holder.
 */
export function holderProcess(pid, { isAlive = pidAlive, info = processInfo } = {}) {
  if (!isAlive(pid)) return { alive: false };
  const i = info(pid);
  if (i.startMs == null && !isAlive(pid)) return { alive: false };
  return { alive: true, ...i };
}

function create(file, token) {
  const fd = openSync(file, 'wx');
  try { writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: now() })); } finally { closeSync(fd); }
}

export function acquireLock(stateDir, store, cfg) {
  const file = lockPath(stateDir);
  const token = uuid();
  for (let i = 0; i < 2; i++) {
    try {
      create(file, token);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const holder = readLock(stateDir);
      if (!holder) continue; // vanished between the two calls: try again
      const age = now() - holderHeartbeat(store, holder);
      // Our own pid in the lock means another process had it before us: that holder is gone.
      const info = holder.pid === process.pid ? { alive: false } : holderProcess(holder.pid);
      const d = lockDecision({ alive: info.alive, startMs: info.startMs, commandLine: info.commandLine, lockStartedAt: holder.startedAt ?? holder.mtime,
        heartbeatAgeMs: age, freshMs: cfg.heartbeatFreshSec * 1000 });
      const sec = Math.round(age / 1000);
      if (d.why === 'running') throw new UserError(`Another supervisor is already running (pid ${holder.pid}, heartbeat ${sec} s ago).`, 3);
      if (d.why === 'hung') {
        throw new UserError(`The lock holder (pid ${holder.pid}) is alive but its heartbeat is ${sec} s old: ` +
          'it may be hung. Check it, then run: supervisor.mjs stop --now', 3);
      }
      store.event('warn', 'lock_takeover', { oldPid: holder.pid, heartbeatAgeSec: sec, stale: age > cfg.takeoverStaleSec * 1000,
        ...(d.why === 'reused' ? { pidReused: true } : {}) });
      try { unlinkSync(file); } catch { /* another taker removed it */ }
      if (i === 1) throw new UserError('Could not take the supervisor lock (another process took it first).', 3);
    }
  }
  store.tx(() => {
    store.run('UPDATE supervisor SET pid = ?, token = ?, started_at = ?, heartbeat_at = ?, stop_requested = 0 WHERE id = 1',
      process.pid, token, now(), now());
  });
  return token;
}

export function releaseLock(stateDir, store, token) {
  const holder = readLock(stateDir);
  if (holder?.token === token) { try { unlinkSync(lockPath(stateDir)); } catch { /* gone */ } }
  try { store.run('UPDATE supervisor SET pid = NULL, heartbeat_at = NULL WHERE id = 1 AND token = ?', token); } catch { /* closed */ }
}

/** health: alive holder and a fresh heartbeat. */
export function health(stateDir, store, cfg) {
  const holder = readLock(stateDir);
  if (!holder) return { ok: false, reason: 'no supervisor is running (no lock)' };
  const alive = pidAlive(holder.pid);
  const age = now() - holderHeartbeat(store, holder);
  if (!alive) return { ok: false, reason: `lock holder pid ${holder.pid} is not alive` };
  if (age >= cfg.heartbeatFreshSec * 1000) return { ok: false, reason: `heartbeat is ${Math.round(age / 1000)} s old (pid ${holder.pid})` };
  return { ok: true, reason: `running: pid ${holder.pid}, heartbeat ${Math.round(age / 1000)} s ago` };
}
