import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Process ownership and cleanup at step end (task dev-64, .claude/supervisor/lib/owned.mjs). The pure parts run on a
 * made-up process table. The rest runs real processes: test/fixtures/fake-claude.mjs as the session, which starts a
 * detached grandchild through a shell that exits, and an unrelated process that must survive every case. The
 * supervisor end-to-end cases (step end, stall, task cancel, stop --now) are in devflow.supervisor.test.ts.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIB = path.join(ROOT, '.claude', 'supervisor', 'lib');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');

type Row = { pid: number; ppid: number; startMs: number | null; cmd: string | null };
type Table = Map<number, Row>;
type Proc = { pid: number; startMs: number; command: string | null; result: string };
type Store = {
  run(sql: string, ...p: unknown[]): number; get<T = Record<string, unknown>>(sql: string, ...p: unknown[]): T;
  all<T = Record<string, unknown>>(sql: string, ...p: unknown[]): T[]; close(): void;
};
type RunRow = { id: number; step_id: number; pid: number | null; launch_id: string | null; started_at: number };
/** A record as a walk root: `aliveAt` is the last time its pid was known to be its own (null or absent: unknown). */
type Root = { pid: number; startMs: number; aliveAt?: number | null };
type Target = { pid: number; startMs: number };
/** An identity-checked kill: Map pid -> result; `times` gets each killed pid's kill time (its pid still its own then). */
type Kill = (t: Target[], times?: Map<number, number>) => Map<number, string>;
/** What the cleanup needs of a scanner: a table read (`at`: when it started) and a kill. Tests pass stubs. */
type ScanIo = { table(): Promise<{ table: Table; error: string | null; at?: number }>; kill(t: Target[], times?: Map<number, number>): Promise<Map<number, string>> };
type Helper = { pid: number; startMs: number | null; mode: string | null };
type Owned = {
  descendants(table: Table, roots: Root[], exclude?: Set<number>, platform?: string): Row[];
  selfChain(table: Table, pid?: number): Set<number>;
  commandPrefix(cmd: string | null): string | null;
  processTableSync(): { table: Table; error: string | null; at: number };
  recordOwnership(store: Store, table: Table, run: RunRow, o?: { exclude?: Set<number>; childAlive?: boolean; at?: number }): number;
  killIdentified(targets: Target[], platform?: string, times?: Map<number, number>): Map<number, string>;
  cleanRecords(store: Store, stepId: number, table: Table, o?: { kill?: Kill }): Proc[];
  cleanupRun(store: Store, run: RunRow, reason: string, o?: { kill?: Kill; table?: Table }): Proc[] | null;
  sweep(store: Store, reason: string, o?: { kill?: Kill }): number;
  cleanupRunAsync(store: Store, run: RunRow, reason: string, o: { scanner: ScanIo; childAlive?: boolean | (() => boolean); exclude?: Set<number> }): Promise<Proc[] | null>;
  sweepAsync(store: Store, reason: string, o: { scanner: ScanIo; exclude?: Set<number> }): Promise<number>;
  ProcessScanner: new (o?: { platform?: string; timeoutMs?: number; onHelper?: (h: Helper) => void }) => Scanner;
};
/** `at`: when the read started (every row was alive at or after it); `helper`: the helper that answered, never recorded. */
type Scanned = { table: Table; error: string | null; at: number; helper?: number; ms: number; via: 'helper' | 'once' | 'proc' | 'ps' };
type Scanner = {
  table(): Promise<Scanned>; kill(t: Target[], times?: Map<number, number>): Promise<Map<number, string>>; warm(): void; close(): void;
  readonly helperPid: number | null; readonly helperMode: string | null; lastError: string | null;
};
const owned = async () => (await import(pathToFileURL(path.join(LIB, 'owned.mjs')).href)) as Owned;
const db = async () => (await import(pathToFileURL(path.join(LIB, 'db.mjs')).href)) as { openStore(dir: string): Store };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };
async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(50);
  }
}

// every pid a test started, killed at the end whatever happened (a shared PC: nothing may be left running)
const started = new Set<number>();
afterAll(() => { for (const pid of started) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });

/** An unrelated long-running process the test starts: no cleanup may ever kill it. */
function unrelated(): number {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true, detached: true });
  c.unref();
  started.add(c.pid!);
  return c.pid!;
}

const row = (pid: number, ppid: number, startMs: number | null, cmd = `proc ${pid}`): [number, Row] => [pid, { pid, ppid, startMs, cmd }];

describe('process ownership: the descendant walk (made-up tables)', () => {
  it('finds a grandchild whose shell has exited (Windows keeps the dead parent\'s pid), not an unrelated process', async () => {
    const m = await owned();
    // 100 the session; 200 its shell (exited, absent); 300 the grandchild with ppid 200; 400 unrelated; 500 child of 400
    const table: Table = new Map([row(100, 1, 1000), row(300, 200, 1200), row(400, 1, 900), row(500, 400, 1300)]);
    // the shell was recorded while it ran: last seen alive at 1400 (a scan that started then)
    const roots = [{ pid: 100, startMs: 1000, aliveAt: 1400 }, { pid: 200, startMs: 1100, aliveAt: 1400 }];
    expect(m.descendants(table, roots, new Set(), 'win32').map((r) => r.pid)).toEqual([300]);
  });

  it('a pid now held by a newer process: its children are not ours, an older orphan of the dead record still is', async () => {
    const m = await owned();
    // record 200 (start 1100) died; pid 200 now belongs to an unrelated process started at 5000, with its child 600.
    // 300 started at 1200 with ppid 200: the orphan of our 200 (Windows does not reparent).
    const table: Table = new Map([row(200, 1, 5000), row(300, 200, 1200), row(600, 200, 5100)]);
    expect(m.descendants(table, [{ pid: 200, startMs: 1100, aliveAt: 2000 }], new Set(), 'win32').map((r) => r.pid)).toEqual([300]);
  });

  it('a dead record whose pid is free again: only children started before its last sighting are its own', async () => {
    const m = await owned();
    // Record 200 (start 1100) was last seen alive by a scan that started at 2000, then died unseen. Its pid was reused
    // and freed again, so nothing holds pid 200 now. Windows keeps ParentProcessId pointing at the reused pid: 600
    // (started 5100) is the child of whatever held pid 200 later, never ours; 700 started 50 ms before the sighting,
    // inside the clock slack, so it is not taken either. 300 started while our 200 was alive: an orphan of ours.
    const dead: Table = new Map([row(300, 200, 1200), row(600, 200, 5100), row(700, 200, 1950)]);
    expect(m.descendants(dead, [{ pid: 200, startMs: 1100, aliveAt: 2000 }], new Set(), 'win32').map((r) => r.pid)).toEqual([300]);
    // never seen alive at a known time (an older row, or a record from before the bound): its children are not walked
    expect(m.descendants(dead, [{ pid: 200, startMs: 1100 }], new Set(), 'win32')).toEqual([]);
    expect(m.descendants(dead, [{ pid: 200, startMs: 1100, aliveAt: null }], new Set(), 'win32')).toEqual([]);
    // pid 200 now held by another process (start 1150): any child that started after the holder may be the holder's,
    // whatever the sighting says, so it is not taken
    const held: Table = new Map([row(200, 1, 1150), row(300, 200, 1200)]);
    expect(m.descendants(held, [{ pid: 200, startMs: 1100, aliveAt: 2000 }], new Set(), 'win32')).toEqual([]);
    // a live record walks its children whenever they started (the per-tick scan sees the parent still running)
    const live: Table = new Map([row(200, 1, 1100), row(600, 200, 5100)]);
    expect(m.descendants(live, [{ pid: 200, startMs: 1100, aliveAt: 2000 }], new Set(), 'win32').map((r) => r.pid)).toEqual([600]);
    // POSIX reparents orphans at once: a dead record has no children of its own, so nothing is walked from it
    expect(m.descendants(dead, [{ pid: 200, startMs: 1100, aliveAt: 2000 }], new Set(), 'linux')).toEqual([]);
  });

  it('a child that started before its supposed parent is not its child; an undatable holder stops the walk', async () => {
    const m = await owned();
    const table: Table = new Map([row(100, 1, 1000), row(700, 100, 500)]);
    expect(m.descendants(table, [{ pid: 100, startMs: 1000 }])).toEqual([]);
    const undated: Table = new Map([row(100, 1, null), row(800, 100, 2000)]);
    expect(m.descendants(undated, [{ pid: 100, startMs: 1000 }])).toEqual([]);
  });

  it('never walks into excluded pids (the supervisor and its ancestors) or system pids', async () => {
    const m = await owned();
    const table: Table = new Map([row(100, 1, 1000), row(4, 100, 1100), row(900, 100, 1100), row(901, 900, 1200)]);
    expect(m.descendants(table, [{ pid: 100, startMs: 1000 }], new Set([900]))).toEqual([]);
    // selfChain: this process and the ancestors that started before it
    const self: Table = new Map([row(10, 1, 100), row(20, 10, 200), row(process.pid, 20, 300), row(30, 5, 50)]);
    expect([...m.selfChain(self)].sort((a, b) => a - b)).toEqual([10, 20, process.pid].sort((a, b) => a - b));
  });

  it('keeps a short command-line prefix with secrets masked', async () => {
    const m = await owned();
    const p = m.commandPrefix('node x.js --token abc123 API_KEY=sk-ant-XYZ password=hunter2 Bearer eyJhbGci ghp_abcdefghijkl ' + 'y'.repeat(400))!;
    expect(p.length).toBeLessThanOrEqual(160);
    for (const secret of ['abc123', 'sk-ant-XYZ', 'hunter2', 'eyJhbGci', 'ghp_abcdefghijkl']) expect(p).not.toContain(secret);
    expect(p.startsWith('node x.js')).toBe(true);
    expect(m.commandPrefix(null)).toBeNull();
  });
});

describe('process ownership and cleanup with real processes', { timeout: 180_000 }, () => {
  /** A state dir with one task step and one run whose session is `pid` (launch id `launch`). */
  async function store(pid: number | null, launch: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-owned-'));
    const s = (await db()).openStore(path.join(dir, 'state'));
    s.run("INSERT INTO tasks(id, title, status, created_at, updated_at) VALUES ('t', 't', 'BUILDING', 0, 0)");
    s.run("INSERT INTO steps(id, task_id, role, purpose, status, created_at) VALUES (7, 't', 'builder', 'build', 'running', 0)");
    s.run("INSERT INTO runs(id, step_id, run_no, mode, launch_id, pid, out_file, started_at) VALUES (11, 7, 1, 'fresh', ?, ?, 'x.jsonl', ?)", launch, pid, Date.now() - 60_000);
    const run = s.get<RunRow>('SELECT * FROM runs WHERE id = 11');
    return { dir, s, run };
  }

  /** fake-claude as a session: it starts a shell, which starts a detached grandchild and waits for `release`. */
  function session(dir: string, launch: string) {
    writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ '*/builder': { detach: { pidFile: 'g.pid', release: 'g.release' }, holdFile: 'never' } }));
    const env: NodeJS.ProcessEnv = { ...process.env, FAKE_CLAUDE_SCENARIO: path.join(dir, 'scenario.json'), FAKE_CLAUDE_LOG: '' };
    for (const k of Object.keys(env)) if (/^CLAUDE_(PROGRAM|SUPERVISED)_/i.test(k)) delete env[k];
    const c = spawn(process.execPath, [FAKE_CLAUDE, '--agent', 'builder', '--session-id', launch, 'prompt'], { cwd: dir, env, stdio: 'ignore', windowsHide: true, detached: true });
    c.unref();
    started.add(c.pid!);
    return c.pid!;
  }

  it('records the session\'s detached grandchild through a shell that exits, then kills it at the end; the unrelated process survives', async () => {
    const m = await owned();
    const u = unrelated();
    const launch = `launch-${Date.now()}-a`;
    const { dir, s, run } = await store(null, launch);
    const sid = session(dir, launch);
    s.run('UPDATE runs SET pid = ? WHERE id = 11', sid);
    const grand = Number(await waitFor(() => existsSync(path.join(dir, 'g.pid')) && readFileSync(path.join(dir, 'g.pid'), 'utf8').trim(), 60_000));
    started.add(grand);
    // a scan while the chain is intact (the supervisor's per-tick scan)
    m.recordOwnership(s, m.processTableSync().table, { ...run, pid: sid });
    const rows = s.all<{ pid: number; root: number; ppid: number }>('SELECT pid, root, ppid FROM run_procs WHERE step_id = 7');
    expect(rows.find((r) => r.root === 1)?.pid).toBe(sid);
    expect(rows.map((r) => r.pid)).toContain(grand);
    expect(rows.map((r) => r.pid)).not.toContain(u);
    expect(rows.map((r) => r.pid)).not.toContain(process.pid);
    const shell = rows.find((r) => r.pid === grand)!.ppid;
    // the shell exits: the grandchild is orphaned
    writeFileSync(path.join(dir, 'g.release'), '');
    await waitFor(() => !pidAlive(shell), 30_000);
    expect(pidAlive(grand)).toBe(true);
    const cleaned = m.cleanupRun(s, { ...run, pid: sid }, 'test end')!;
    expect(cleaned.find((p) => p.pid === grand)?.result).toBe('killed');
    expect(cleaned.find((p) => p.pid === sid)?.result).toBe('killed');
    await waitFor(() => !pidAlive(grand) && !pidAlive(sid), 10_000);
    expect(pidAlive(u)).toBe(true);
    const ev = s.all<{ detail: string }>("SELECT detail FROM events WHERE type = 'process_cleanup'");
    expect(ev).toHaveLength(1);
    const detail = JSON.parse(ev[0].detail) as { reason: string; run: number; processes: Proc[] };
    expect([detail.reason, detail.run]).toEqual(['test end', 11]);
    expect(detail.processes.find((p) => p.pid === grand)).toMatchObject({ result: 'killed', startMs: expect.any(Number) });
    expect(ev[0].detail).not.toMatch(/FAKE_CLAUDE_SCENARIO|PATH=/i); // no environment
    // once per run: a second cleanup of the same run does nothing
    expect(m.cleanupRun(s, run, 'again')).toBeNull();
    s.close();
  });

  it('the detached grandchild outlives its session tree kill (dev-66): only the cleanup kills it; the unrelated process survives', async () => {
    const m = await owned();
    const { killTree } = (await import(pathToFileURL(path.join(LIB, 'proc.mjs')).href)) as { killTree(pid: number): void };
    const u = unrelated();
    const launch = `launch-${Date.now()}-t`;
    const { dir, s, run } = await store(null, launch);
    const sid = session(dir, launch);
    s.run('UPDATE runs SET pid = ? WHERE id = 11', sid);
    const grand = Number(await waitFor(() => existsSync(path.join(dir, 'g.pid')) && readFileSync(path.join(dir, 'g.pid'), 'utf8').trim(), 60_000));
    started.add(grand);
    m.recordOwnership(s, m.processTableSync().table, { ...run, pid: sid });
    const shell = s.all<{ pid: number; ppid: number }>('SELECT pid, ppid FROM run_procs WHERE step_id = 7').find((r) => r.pid === grand)?.ppid;
    expect(shell, 'the grandchild recorded while its shell lived').toEqual(expect.any(Number));
    if (process.platform === 'linux') {
      // POSIX killTree kills the session's process group: the grandchild has a session and process group of its own
      const stat = (pid: number) => { const t = readFileSync(`/proc/${pid}/stat`, 'utf8'); return t.slice(t.lastIndexOf(')') + 2).split(' '); };
      const [, , pgrp, sess] = stat(grand).map(Number);
      expect([pgrp, sess]).toEqual([grand, grand]);
      expect(Number(stat(sid)[2]), 'the session leads its own group').toBe(sid);
    }
    writeFileSync(path.join(dir, 'g.release'), '');
    await waitFor(() => !pidAlive(shell!), 30_000);
    // the session's own tree kill (the fallback of a cancel, a stall and stop --now) does not reach the grandchild
    killTree(sid);
    await waitFor(() => !pidAlive(sid), 10_000);
    await sleep(1000);
    expect(pidAlive(grand), 'the grandchild is still alive after its session is gone').toBe(true);
    const cleaned = m.cleanupRun(s, { ...run, pid: sid }, 'test end')!;
    expect(cleaned.find((p) => p.pid === grand)?.result).toBe('killed');
    expect(cleaned.find((p) => p.pid === sid)?.result).toBe('gone');
    await waitFor(() => !pidAlive(grand), 10_000);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('PID reuse: a record whose creation time does not match is never killed (checked in the table and again before the kill)', async () => {
    const m = await owned();
    const u = unrelated();
    const { s } = await store(null, 'launch-none');
    const { table } = m.processTableSync();
    const real = await waitFor(() => table.get(u)?.startMs ?? m.processTableSync().table.get(u)?.startMs, 10_000);
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, ?, 0, 0)', u, real - 3_600_000, 'fake record');
    // the table check alone: the kill is never even asked about it
    const asked: number[] = [];
    const spy = (t: { pid: number }[]) => { asked.push(...t.map((x) => x.pid)); return new Map(t.map((x) => [x.pid, 'killed'])); };
    const cleaned = m.cleanRecords(s, 7, m.processTableSync().table, { kill: spy });
    expect(cleaned).toEqual([expect.objectContaining({ pid: u, result: 'reused' })]);
    expect(asked).toEqual([]);
    // the kill itself reads the identity again: a stale creation time handed straight to it is refused too
    expect(m.killIdentified([{ pid: u, startMs: real - 3_600_000 }]).get(u)).toBe('reused');
    await sleep(300);
    expect(pidAlive(u)).toBe(true);
    // and a single target whose creation time matches is killed (one target alone, as well as several); the kill
    // reports when it was done, while the pid was still the process's own
    const v = unrelated();
    const vStart = await waitFor(() => m.processTableSync().table.get(v)?.startMs, 10_000);
    const times = new Map<number, number>();
    const t0 = Date.now();
    expect([...m.killIdentified([{ pid: v, startMs: vStart }], process.platform, times)]).toEqual([[v, 'killed']]);
    expect(times.get(v)).toBeGreaterThanOrEqual(t0 - 50);
    expect(times.get(v)).toBeLessThanOrEqual(Date.now() + 50);
    expect(times.has(u)).toBe(false);
    await waitFor(() => !pidAlive(v), 10_000);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('a session that cannot be identified as the run\'s (no launch id, not recorded, not a live child) is not recorded', async () => {
    const m = await owned();
    const u = unrelated();
    const { s, run } = await store(u, 'launch-that-is-not-in-the-command-line');
    expect(m.recordOwnership(s, m.processTableSync().table, { ...run, pid: u })).toBe(0);
    expect(s.all('SELECT * FROM run_procs')).toEqual([]);
    expect(m.cleanupRun(s, { ...run, pid: u }, 'end')).toEqual([]);
    await sleep(300);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('a failed kill (access denied) is recorded with its reason and the cleanup goes on without throwing', async () => {
    const m = await owned();
    const u = unrelated();
    const { s, run } = await store(null, 'launch-x');
    const real = m.processTableSync().table.get(u)!.startMs!;
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, ?, 0, 0)', u, real, 'node -e ...');
    const denied = () => new Map([[u, 'failed: Access is denied']]);
    const cleaned = m.cleanupRun(s, run, 'end', { kill: denied })!;
    expect(cleaned).toEqual([expect.objectContaining({ pid: u, result: 'failed: Access is denied' })]);
    const ev = s.get<{ level: string; detail: string }>("SELECT level, detail FROM events WHERE type = 'process_cleanup'");
    expect(ev.level).toBe('warn');
    expect(ev.detail).toContain('Access is denied');
    // a kill that throws is recorded the same way
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 8, ?, ?, 1, NULL, 0, 0)', u, real);
    const thrown = m.cleanRecords(s, 8, m.processTableSync().table, { kill: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } });
    expect(thrown[0].result).toMatch(/^failed: EPERM/);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('the sweep cleans a step whose run ended without a cleanup (a cleaner that died), not an open run nor one being cleaned', async () => {
    const m = await owned();
    const u = unrelated();
    const { s } = await store(null, 'launch-y');
    const real = m.processTableSync().table.get(u)!.startMs!;
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, NULL, 0, 0)', u, real - 3_600_000);
    expect(m.sweep(s, 'restart')).toBe(0); // run 11 is still open
    s.run('UPDATE runs SET ended_at = 1, procs_cleaned_at = ? WHERE id = 11', Date.now() - 1000);
    expect(m.sweep(s, 'restart')).toBe(0); // a fresh claim: another process (a CLI's task cancel) is cleaning it now
    s.run('UPDATE runs SET procs_cleaned_at = ? WHERE id = 11', Date.now() - 11 * 60_000);
    expect(m.sweep(s, 'restart')).toBe(1); // a stale claim: its cleaner died part-way
    expect(s.get<{ result: string }>('SELECT result FROM run_procs').result).toBe('reused');
    expect(m.sweep(s, 'restart')).toBe(0);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('stop --now from the CLI claims each run cleanup in the transaction that ends it: a supervisor sweep in between leaves it alone', async () => {
    // CI run 47493739471: the running supervisor's sweep took the run between the CLI's mark and its cleanup, so the
    // cleanup was recorded as 'ended without a cleanup', not 'interrupted (stop --now)'
    const m = await owned();
    const e = (await import(pathToFileURL(path.join(LIB, 'engine.mjs')).href)) as {
      markInterrupted(store: Store, reason: string, o?: { claim?: boolean }): (RunRow & { claimed?: boolean })[];
      cleanupRunProcs(store: Store, run: RunRow, reason: string, o?: { claimed?: boolean }): Proc[] | null;
    };
    const u = unrelated();
    const { s } = await store(null, 'launch-n');
    const real = m.processTableSync().table.get(u)!.startMs!;
    // a record whose pid now belongs to another process: the cleanup handles it ('reused') and never kills it
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, NULL, 0, 0)', u, real - 3_600_000);
    const [r] = e.markInterrupted(s, 'stop --now', { claim: true });
    expect(r!.claimed).toBe(true);
    expect(m.sweep(s, 'ended without a cleanup')).toBe(0); // the supervisor's sweep, between the mark and the cleanup
    expect(e.cleanupRunProcs(s, r!, 'interrupted (stop --now)', { claimed: true })).toEqual([expect.objectContaining({ pid: u, result: 'reused' })]);
    const cleanups = s.all<{ detail: string }>("SELECT detail FROM events WHERE type = 'process_cleanup'").map((x) => JSON.parse(x.detail).reason);
    expect(cleanups).toEqual(['interrupted (stop --now)']);
    expect(m.sweep(s, 'ended without a cleanup')).toBe(0);
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('two cleaners at once (a CLI and the supervisor): each record is claimed by one; a claim left by a dead cleaner is taken back', async () => {
    const m = await owned();
    const u = unrelated();
    const { s } = await store(null, 'launch-z');
    const real = m.processTableSync().table.get(u)!.startMs!;
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, NULL, 0, 0)', u, real);
    const table = m.processTableSync().table;
    let inner: Proc[] | null = null;
    const asked: number[] = [];
    // the second cleaner runs while the first one is in its kill: it finds nothing left to handle
    const spy = (t: { pid: number }[]) => {
      asked.push(...t.map((x) => x.pid));
      inner ??= m.cleanRecords(s, 7, table, { kill: spy });
      return new Map(t.map((x) => [x.pid, 'failed: test, not killed']));
    };
    expect(m.cleanRecords(s, 7, table, { kill: spy })).toEqual([expect.objectContaining({ pid: u, result: 'failed: test, not killed' })]);
    expect(inner).toEqual([]);
    expect(asked).toEqual([u]);
    // a cleaner that died part-way leaves 'cleaning'; once stale, the sweep takes the record back and cleans it
    s.run("UPDATE run_procs SET cleaned_at = ?, result = 'cleaning', start_ms = ?", Date.now() - 11 * 60_000, real - 3_600_000);
    s.run('UPDATE runs SET ended_at = 1, procs_cleaned_at = ? WHERE id = 11', Date.now() - 11 * 60_000);
    expect(m.sweep(s, 'restart')).toBe(1);
    expect(s.get<{ result: string }>('SELECT result FROM run_procs').result).toBe('reused');
    expect(pidAlive(u)).toBe(true);
    s.close();
  });

  it('each scan stores when a record was last seen alive; a child of a record that died unseen since is not adopted', async () => {
    const m = await owned();
    const { s, run } = await store(null, 'launch-reuse');
    const r = { ...run, pid: 200 };
    // scan 1, started at 2000: the session 200 (its command line names the launch id) and its child 300
    m.recordOwnership(s, new Map([row(200, 1, 1100, 'claude --session-id launch-reuse'), row(300, 200, 1200)]), r, { at: 2000 });
    // scan 2, started at 9000: 200 died unseen; its pid was reused and freed again, and 600 (started 5100) still names
    // pid 200 as its parent. 600 is the child of a later holder of the pid, never of our 200: it is not recorded.
    m.recordOwnership(s, new Map([row(300, 200, 1200), row(600, 200, 5100)]), r, { at: 9000 });
    expect(s.all('SELECT pid, last_seen FROM run_procs ORDER BY pid')).toEqual([{ pid: 200, last_seen: 2000 }, { pid: 300, last_seen: 9000 }]);
    // a scan whose start is not known never moves a sighting
    m.recordOwnership(s, new Map([row(300, 200, 1200)]), r);
    expect(s.get('SELECT last_seen FROM run_procs WHERE pid = 300')).toEqual({ last_seen: 9000 });
    s.close();
  });

  // The new snapshots after the kills walk the killed records, which are dead by then: only children that started
  // before each one's kill are taken (Windows; POSIX reparents orphans, so it never walks a dead record).
  it.runIf(process.platform === 'win32')('after the kills, a new snapshot takes a killed record\'s children started before its kill, not later ones', async () => {
    const m = await owned();
    const { s } = await store(null, 'launch-recheck');
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, 200, 1100, 1, NULL, 0, 2000)');
    s.run('UPDATE runs SET ended_at = 1 WHERE id = 11');
    // 200 is alive at the cleanup's snapshot (2900) and killed at 3000. The next snapshot (4000) has 500, started at
    // 2500 by our 200 just before its kill, and 600, started at 3200 by a process that got pid 200 after the kill.
    const snaps = [
      { table: new Map([row(200, 1, 1100)]), error: null, at: 2900 },
      { table: new Map([row(500, 200, 2500), row(600, 200, 3200)]), error: null, at: 4000 },
      { table: new Map([row(600, 200, 3200)]), error: null, at: 5000 },
    ];
    const asked: number[] = [];
    const stub: ScanIo = {
      table: async () => snaps.shift() ?? { table: new Map([row(600, 200, 3200)]), error: null, at: 6000 },
      kill: async (t, times) => {
        for (const x of t) { asked.push(x.pid); times?.set(x.pid, x.pid === 200 ? 3000 : 4500); }
        return new Map(t.map((x) => [x.pid, 'killed']));
      },
    };
    const cleaned = (await m.cleanupRunAsync(s, s.get<RunRow>('SELECT * FROM runs WHERE id = 11'), 'end', { scanner: stub }))!;
    expect(cleaned.map((p) => [p.pid, p.result])).toEqual([[200, 'killed'], [500, 'killed']]);
    expect(asked).toEqual([200, 500]);
    expect(s.all<{ pid: number }>('SELECT pid FROM run_procs ORDER BY pid').map((p) => p.pid)).toEqual([200, 500]);
    // the event and the returned list keep their fields: no sighting times
    const ev = JSON.parse(s.get<{ detail: string }>("SELECT detail FROM events WHERE type = 'process_cleanup'").detail) as { processes: Proc[] };
    expect(ev.processes.map((p) => Object.keys(p).sort())).toEqual([['command', 'pid', 'result', 'startMs'], ['command', 'pid', 'result', 'startMs']]);
    expect(Object.keys(cleaned[0]).sort()).toEqual(['command', 'pid', 'result', 'startMs']);
    // a kill that reports no time: the record was alive when the kill was asked for, which is stored instead
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 9, 200, 1100, 1, NULL, 0, 0)');
    const t0 = Date.now();
    const quiet: Kill = (t) => new Map(t.map((x) => [x.pid, 'killed']));
    expect(m.cleanRecords(s, 9, new Map([row(200, 1, 1100)]), { kill: quiet }).map((p) => p.result)).toEqual(['killed']);
    const seen = s.get<{ last_seen: number }>('SELECT last_seen FROM run_procs WHERE step_id = 9').last_seen;
    expect(seen).toBeGreaterThanOrEqual(t0);
    expect(seen).toBeLessThanOrEqual(Date.now());
    s.close();
  });

  it('a cleanup put off because the process list cannot be read is not counted as swept; it is tried again once its claim goes stale', async () => {
    const m = await owned();
    const { s } = await store(null, 'launch-deferred');
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, 200, 1100, 1, NULL, 0, 0)');
    s.run('UPDATE runs SET ended_at = 1 WHERE id = 11');
    const asked: number[] = [];
    const kill = async (t: Target[]) => { asked.push(...t.map((x) => x.pid)); return new Map(t.map((x) => [x.pid, 'killed'])); };
    const broken: ScanIo = { table: async () => ({ table: new Map(), error: 'WMI is broken', at: Date.now() }), kill };
    expect(await m.sweepAsync(s, 'restart', { scanner: broken })).toBe(0);
    expect(s.get('SELECT cleaned_at FROM run_procs')).toEqual({ cleaned_at: null });
    const events = () => s.all<{ level: string; detail: string }>("SELECT level, detail FROM events WHERE type = 'process_cleanup'");
    expect(events()).toEqual([expect.objectContaining({ level: 'warn', detail: expect.stringContaining('WMI is broken') })]);
    expect(await m.sweepAsync(s, 'restart', { scanner: broken })).toBe(0); // not retried on every tick
    expect(events()).toHaveLength(1);
    // the run's own cleanup, put off the same way: null, as for a run cleaned already (the caller's fallback runs)
    s.run('UPDATE runs SET procs_cleaned_at = NULL WHERE id = 11');
    expect(await m.cleanupRunAsync(s, s.get<RunRow>('SELECT * FROM runs WHERE id = 11'), 'end', { scanner: broken })).toBeNull();
    // the claim gone stale: the next sweep with a readable list cleans the step and counts it
    s.run('UPDATE runs SET procs_cleaned_at = ? WHERE id = 11', Date.now() - 11 * 60_000);
    const ok: ScanIo = { table: async () => ({ table: new Map([row(200, 1, 1100)]), error: null, at: Date.now() }), kill };
    expect(await m.sweepAsync(s, 'restart', { scanner: ok })).toBe(1);
    expect(asked).toEqual([200]);
    expect(s.get('SELECT result FROM run_procs')).toEqual({ result: 'killed' });
    s.close();
  });

  // Windows keeps a killed parent's pid as ParentProcessId, so a child started between the snapshot and its parent's
  // kill is found by a new snapshot. Linux reparents such a child at once: not covered there (docs/dev/SUPERVISOR.md).
  it.runIf(process.platform === 'win32')('a child a recorded process starts just before its kill is found by a new snapshot and killed too', async () => {
    const m = await owned();
    const u = unrelated();
    const { dir, s, run } = await store(null, 'launch-late');
    const trigger = path.join(dir, 'spawn.now');
    const out = path.join(dir, 'late.pid');
    const script = `const fs = require('fs'), cp = require('child_process');
      const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return; clearInterval(t);
        const c = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore', windowsHide: true });
        c.unref(); fs.writeFileSync(${JSON.stringify(out)}, String(c.pid)); }, 50);
      setInterval(() => {}, 1 << 30);`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true, detached: true });
    parent.unref();
    started.add(parent.pid!);
    const start = await waitFor(() => m.processTableSync().table.get(parent.pid!)?.startMs, 10_000);
    s.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, command, first_seen, last_seen) VALUES (11, 7, ?, ?, 1, NULL, 0, 0)', parent.pid, start);
    s.run('UPDATE runs SET ended_at = 1 WHERE id = 11');
    let late = 0;
    // The kill reports when each process was killed: the late child started before that, so the new snapshot takes it
    // (it started after the kill was asked for, so without the kill's own time it would not be).
    const kill: Kill = (t, times) => {
      if (!late) { // the parent starts its child after the cleanup's snapshot, right before it is killed
        writeFileSync(trigger, '');
        const end = Date.now() + 15_000;
        while (!existsSync(out) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        late = Number(readFileSync(out, 'utf8'));
        started.add(late);
      }
      return m.killIdentified(t, process.platform, times);
    };
    const cleaned = m.cleanupRun(s, run, 'end', { kill })!;
    expect(cleaned.find((p) => p.pid === parent.pid)?.result).toBe('killed');
    expect(cleaned.find((p) => p.pid === late)?.result).toBe('killed');
    await waitFor(() => !pidAlive(late), 10_000);
    expect(pidAlive(u)).toBe(true);
    expect(s.all<{ pid: number }>('SELECT pid FROM run_procs').map((r) => r.pid)).not.toContain(u);
    s.close();
  });

  // ---- the supervisor's path: one ProcessScanner (on Windows a persistent PowerShell helper) -------------------------
  const WIN = process.platform === 'win32';
  /** A scan through `sc` that lists every pid in `pids` (a process just started may not be in the first one). */
  async function tableWith(sc: Scanner, pids: number[]): Promise<Table> {
    const end = Date.now() + 15_000;
    for (;;) {
      const { table } = await sc.table();
      if (pids.every((p) => table.get(p)?.startMs != null)) return table;
      if (Date.now() > end) throw new Error(`not in the table: ${pids.join(', ')}`);
      await sleep(200);
    }
  }
  /** Kills a helper left by a failed test, only while that pid still has the same creation time. */
  async function endHelper(pid: number | null, startMs: number | null | undefined) {
    if (pid && startMs != null) (await owned()).killIdentified([{ pid, startMs }]);
  }

  it('the scanner answers every scan from one helper process; a warm scan costs a query, not a PowerShell start', async () => {
    const m = await owned();
    const reported: Helper[] = [];
    const sc = new m.ProcessScanner({ onHelper: (h) => reported.push(h) });
    let helper: number | null = null;
    let helperStart: number | null | undefined;
    try {
      const before = Date.now();
      const first = await sc.table();
      expect(first.error).toBeNull();
      expect(first.table.get(process.pid)?.startMs).toEqual(expect.any(Number));
      expect(first.at).toBeGreaterThanOrEqual(before);
      expect(first.at).toBeLessThanOrEqual(Date.now());
      expect(first.helper).toBe(sc.helperPid ?? undefined); // the helper that answered, so a cleanup never records it
      if (!WIN) {
        expect([sc.helperPid, first.via]).toEqual([null, process.platform === 'linux' ? 'proc' : 'ps']);
        return;
      }
      expect(first.via).toBe('helper');
      expect(['cs', 'ps']).toContain(sc.helperMode);
      helper = sc.helperPid!;
      helperStart = first.table.get(helper)?.startMs;
      expect(first.table.get(helper)?.ppid).toBe(process.pid); // a child of this process
      const ms: number[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await sc.table();
        expect([r.via, r.error]).toEqual(['helper', null]);
        expect(r.table.get(process.pid)?.ppid).toBe(process.ppid);
        ms.push(r.ms);
      }
      expect(sc.helperPid).toBe(helper); // the same process answered every scan
      // reported once, with its identity (the supervisor's process_scan_helper event)
      expect(reported).toEqual([{ pid: helper, startMs: helperStart, mode: sc.helperMode }]);
      ms.sort((a, b) => a - b);
      // About 0.2-0.4 s on the development PC, a new PowerShell per scan 1.6-2.6 s (docs/dev/SUPERVISOR.md). The bound
      // leaves room for a PC busy with the whole unit suite.
      expect(ms[2], `warm scans: ${ms.join(', ')} ms`).toBeLessThan(1000);
    } finally {
      sc.close();
      if (helper) await waitFor(() => m.processTableSync().table.get(helper!)?.startMs !== helperStart, 15_000).catch(() => endHelper(helper, helperStart));
    }
  });

  it('warm() starts the helper ahead of any scan and names it once; on other systems it starts nothing', async () => {
    const m = await owned();
    const reported: Helper[] = [];
    const other = new m.ProcessScanner({ platform: 'linux', onHelper: (h) => reported.push(h) });
    other.warm(); // no helper outside Windows (its table() would read /proc)
    await sleep(200);
    expect([other.helperPid, reported]).toEqual([null, []]);
    other.close();
    if (!WIN) return;
    const sc = new m.ProcessScanner({ onHelper: (h) => reported.push(h) });
    let helper: Helper | undefined;
    try {
      sc.warm();
      // named through the warm-up's own table read, before any scan asked for one (the supervisor's loop start)
      helper = await waitFor(() => reported[0], 60_000);
      expect(helper).toEqual({ pid: sc.helperPid, startMs: expect.any(Number), mode: sc.helperMode });
      const r = await sc.table(); // the first scan is answered by that helper: nothing new started
      expect([r.via, r.error, r.helper]).toEqual(['helper', null, helper.pid]);
      expect(r.table.get(helper.pid)?.startMs).toBe(helper.startMs);
      expect(reported).toHaveLength(1); // named once
    } finally {
      sc.close();
      const h = helper;
      if (h) await waitFor(() => m.processTableSync().table.get(h.pid)?.startMs !== h.startMs, 15_000).catch(() => endHelper(h.pid, h.startMs));
    }
  });

  it.runIf(WIN)('a helper that dies is started again on the next request; close() ends it; a closed scanner still answers', async () => {
    const m = await owned();
    const reported: Helper[] = [];
    const sc = new m.ProcessScanner({ onHelper: (h) => reported.push(h) });
    const helpers: [number, number | null | undefined][] = [];
    try {
      const a = await sc.table();
      const first = sc.helperPid!;
      helpers.push([first, a.table.get(first)?.startMs]);
      process.kill(first, 'SIGKILL');
      await waitFor(() => sc.helperPid === null, 15_000);
      const b = await sc.table();
      expect(b.via).toBe('helper');
      const second = sc.helperPid!;
      const secondStart = b.table.get(second)?.startMs;
      helpers.push([second, secondStart]);
      expect([second, secondStart]).not.toEqual(helpers[0]);
      expect(reported.map((h) => [h.pid, h.startMs])).toEqual(helpers); // each helper reported once
      sc.close();
      expect(sc.helperPid).toBeNull();
      await waitFor(() => m.processTableSync().table.get(second)?.startMs !== secondStart, 15_000);
      // closed: no new helper, but a request is still answered (a PowerShell of its own)
      const c = await sc.table();
      expect([c.via, c.error, c.table.size > 0, sc.helperPid]).toEqual(['once', null, true, null]);
    } finally {
      sc.close();
      for (const [pid, start] of helpers) await endHelper(pid, start);
    }
  });

  it.runIf(WIN)('the helper ends when the process that started it dies (its stdin closes)', async () => {
    const m = await owned();
    const script = `const { ProcessScanner } = await import(${JSON.stringify(pathToFileURL(path.join(LIB, 'owned.mjs')).href)});
      const sc = new ProcessScanner(); const r = await sc.table();
      process.stdout.write(JSON.stringify({ helper: sc.helperPid, start: r.table.get(sc.helperPid)?.startMs, via: r.via }) + '\\n');
      setInterval(() => {}, 1 << 30);`;
    const owner = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    started.add(owner.pid!);
    let said = '';
    owner.stdout!.on('data', (d) => { said += String(d); });
    let info: { helper: number; start: number; via: string } | null = null;
    try {
      info = JSON.parse(await waitFor(() => said.includes('\n') && said.split('\n')[0], 60_000)) as { helper: number; start: number; via: string };
      expect(info.via).toBe('helper');
      expect(m.processTableSync().table.get(info.helper)?.startMs).toBe(info.start);
      owner.kill('SIGKILL'); // no close(): the owner dies
      await waitFor(() => m.processTableSync().table.get(info!.helper)?.startMs !== info!.start, 15_000);
    } finally {
      owner.kill('SIGKILL');
      if (info) await endHelper(info.helper, info.start);
    }
  });

  it('kills through the scanner: a matching identity is killed, a stale creation time is refused, a gone process is left', async () => {
    const m = await owned();
    const sc = new m.ProcessScanner();
    const helper = () => sc.helperPid;
    let h: number | null = null;
    try {
      const u = unrelated();
      const v = unrelated();
      const table = await tableWith(sc, [u, v]);
      h = helper();
      const times = new Map<number, number>();
      const t0 = Date.now();
      const res = await sc.kill([{ pid: v, startMs: table.get(v)!.startMs! }, { pid: u, startMs: table.get(u)!.startMs! - 3_600_000 }], times);
      expect([res.get(v), res.get(u)]).toEqual(['killed', 'reused']);
      // the kill time of the killed one only (read by the helper after the exit, while it still held the pid)
      expect(times.get(v)).toBeGreaterThanOrEqual(t0 - 50);
      expect(times.get(v)).toBeLessThanOrEqual(Date.now() + 50);
      expect(times.has(u)).toBe(false);
      await waitFor(() => !pidAlive(v), 10_000);
      // the same target again: gone (or, if Windows handed the pid out already, another process: reused)
      expect(['gone', 'reused']).toContain((await sc.kill([{ pid: v, startMs: table.get(v)!.startMs! }])).get(v));
      expect(pidAlive(u)).toBe(true);
      if (WIN) expect(helper()).toBe(h); // the helper did the kills itself
    } finally {
      sc.close();
    }
  });

  it('the supervisor\'s path: cleanupRunAsync claims the run at once, then kills the orphaned grandchild through the scanner', async () => {
    const m = await owned();
    const sc = new m.ProcessScanner();
    const u = unrelated();
    const launch = `launch-${Date.now()}-async`;
    const { dir, s, run } = await store(null, launch);
    try {
      const sid = session(dir, launch);
      s.run('UPDATE runs SET pid = ? WHERE id = 11', sid);
      const grand = Number(await waitFor(() => existsSync(path.join(dir, 'g.pid')) && readFileSync(path.join(dir, 'g.pid'), 'utf8').trim(), 60_000));
      started.add(grand);
      m.recordOwnership(s, await tableWith(sc, [sid, grand]), { ...run, pid: sid });
      const shell = s.get<{ ppid: number }>('SELECT ppid FROM run_procs WHERE pid = ?', grand).ppid;
      writeFileSync(path.join(dir, 'g.release'), '');
      await waitFor(() => !pidAlive(shell), 30_000);
      s.run('UPDATE runs SET ended_at = ? WHERE id = 11', Date.now());
      const pending = m.cleanupRunAsync(s, { ...run, pid: sid }, 'ended: succeeded', { scanner: sc, childAlive: () => false });
      // claimed before the first wait: another cleaner (the CLI) finds the run taken
      expect(m.cleanupRun(s, { ...run, pid: sid }, 'second cleaner')).toBeNull();
      const cleaned = (await pending)!;
      expect(cleaned.find((p) => p.pid === grand)?.result).toBe('killed');
      expect(cleaned.find((p) => p.pid === sid)?.result).toBe('killed');
      await waitFor(() => !pidAlive(grand) && !pidAlive(sid), 10_000);
      expect(pidAlive(u)).toBe(true);
      expect(s.all("SELECT * FROM events WHERE type = 'process_cleanup'")).toHaveLength(1);
      expect(await m.sweepAsync(s, 'ended without a cleanup', { scanner: sc })).toBe(0); // nothing left to clean
    } finally {
      sc.close();
      s.close();
    }
  });
});
