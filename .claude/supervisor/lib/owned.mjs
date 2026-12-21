// Process ownership and cleanup at step end (task dev-64). A process belongs to a run only when the supervisor saw it
// as a descendant of that run's session while the parent chain was intact. Each one is recorded in program.db
// (run_procs) as (pid, creation time). When a run ends, the recorded processes are killed one at a time. A process is
// killed only while it is alive and its creation time still matches the record, and that is checked again right
// before the kill. Nothing is ever killed by name or by a command-line match alone.
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { now } from './util.mjs';

const attempt = (fn) => { try { return fn(); } catch { return null; } };
const COMMAND_MAX = 160; // the command-line prefix kept in run_procs and the process_cleanup event
const SCAN_TIMEOUT_MS = 30_000;
/** A cleanup claim older than this belongs to a cleaner that died part-way: the sweep takes it over. A cleanup takes
 * at most about 30 s for the table and 60 s plus 6 s per process for the kills. */
export const CLAIM_STALE_MS = 10 * 60_000;
const RETRY_MS = 60_000;
const RECHECK_ROUNDS = 2; // new snapshots after the kills (see cleanupRun)
/** How far a creation time and a sighting time (Date.now(), or the helper's clock at a kill) may disagree. Windows
 * creation times and Windows PowerShell's clock can read up to about 16 ms early. A child that started less than this
 * before its dead parent's last sighting is not taken (see descendants). */
const CLOCK_SLACK_MS = 100;

// ---- the process table -------------------------------------------------------------------------------------------

// Windows: one WQL query for all processes, one line `pid ppid startMs commandLine` (tab-separated) per process.
// Creation times use the same conversion as proc.mjs processAncestry everywhere (table, helper and the kill's check).
// Each command line is capped at 8000 characters. A session's launch id comes early in its command line, before the prompt.
const PS_TABLE_FN = 'function Get-ProcTable { $sb = New-Object Text.StringBuilder; ' +
  'foreach ($p in ([wmisearcher]"SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process").Get()) { ' +
  '$c = if ($p.CreationDate) { ([DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)).ToUnixTimeMilliseconds() } else { 0 }; ' +
  '$l = [string]$p.CommandLine; if ($l.Length -gt 8000) { $l = $l.Substring(0, 8000) }; ' +
  '$null = $sb.Append("$($p.ProcessId)`t$($p.ParentProcessId)`t$c`t$($l -replace "[\\r\\n\\t]", " ")`n") }; $sb.ToString() }';
// Output through a UTF-8 writer of its own: a command line keeps its non-ASCII characters whatever the console code page.
const PS_OUT = '$out = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object Text.UTF8Encoding($false)))';
const WIN_TABLE = `${PS_TABLE_FN}; ${PS_OUT}; $out.Write((Get-ProcTable)); $out.Flush()`;
// The same table in C#, compiled once by the persistent helper (ProcessScanner): about 0.17 s a scan instead of 0.55 s.
const CS_TABLE = String.raw`using System; using System.Text; using System.Management;
public static class DreidasProcTable {
  public static string Read() {
    var sb = new StringBuilder();
    using (var s = new ManagementObjectSearcher("SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process")) {
      s.Options.Rewindable = false;
      using (var col = s.Get()) {
        foreach (ManagementObject p in col) {
          using (p) {
            var cd = p["CreationDate"] as string;
            long c = string.IsNullOrEmpty(cd) ? 0 : new DateTimeOffset(ManagementDateTimeConverter.ToDateTime(cd)).ToUnixTimeMilliseconds();
            var l = (p["CommandLine"] as string) ?? "";
            if (l.Length > 8000) l = l.Substring(0, 8000);
            sb.Append(p["ProcessId"]).Append('\t').Append(p["ParentProcessId"]).Append('\t').Append(c).Append('\t')
              .Append(l.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ')).Append('\n');
          }
        }
      }
    }
    return sb.ToString();
  }
}`;
// -EncodedCommand: the script reaches PowerShell as it is, with no command-line quoting in between.
const PS_ARGS = (script) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

/** Parses the tab-separated lines `pid ppid startMs commandLine` into Map pid -> {pid, ppid, startMs, cmd}. */
export function parseTable(text) {
  const table = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const [p, pp, c, ...cmd] = line.split('\t');
    const pid = Number(p);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    table.set(pid, { pid, ppid: Number(pp) || 0, startMs: Number(c) || null, cmd: cmd.join(' ').trim() || null });
  }
  return table;
}

let hz = null;
const ticksPerSecond = () => (hz ??= Number(attempt(() => spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 5000 }).stdout.trim())) || 100);
let btimeMs = null;
const bootMs = () => (btimeMs ??= Number(/^btime (\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]) * 1000);

/** Linux: {pid, ppid, startMs} from /proc/<pid>/stat, or null. startMs is whole milliseconds, worked out the same way every time. */
function linuxStat(pid) {
  const stat = attempt(() => readFileSync(`/proc/${pid}/stat`, 'utf8'));
  if (!stat) return null;
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(f[19]);
  return { pid, ppid: Number(f[1]) || 0, startMs: Number.isFinite(ticks) && bootMs() ? bootMs() + Math.round((ticks * 1000) / ticksPerSecond()) : null };
}

function linuxTable() {
  const table = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const s = linuxStat(Number(name));
    if (!s) continue;
    s.cmd = attempt(() => readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()) || null;
    table.set(s.pid, s);
  }
  return table;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s*(.*)$/;
function parsePs(text) {
  const table = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const m = PS_LINE.exec(line);
    if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), startMs: Date.parse(m[3]) || null, cmd: m[4].trim() || null });
  }
  return table;
}
const PS_ENV = () => ({ ...process.env, LC_ALL: 'C' });

/**
 * Every process now: {table: Map pid -> {pid, ppid, startMs, cmd}, error, at}. `at` is when the read started (Date.now()):
 * every row was alive at that time or later, so its pid was its own until at least `at`. Blocking (run end, CLI).
 */
export function processTableSync(platform = process.platform) {
  const at = Date.now();
  try {
    if (platform === 'win32') {
      const r = spawnSync('powershell.exe', PS_ARGS(WIN_TABLE), { encoding: 'utf8', windowsHide: true, timeout: SCAN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      const table = parseTable(r.stdout);
      return { table, error: r.error || r.status !== 0 || !table.size ? (r.error?.message ?? `powershell exited with ${r.status}`) : null, at };
    }
    if (platform === 'linux') return { table: linuxTable(), error: null, at };
    const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart=,args='], { encoding: 'utf8', timeout: SCAN_TIMEOUT_MS, env: PS_ENV(), maxBuffer: 64 * 1024 * 1024 });
    const table = parsePs(r.stdout);
    return { table, error: r.error || r.status !== 0 || !table.size ? (r.error?.message ?? `ps exited with ${r.status}`) : null, at };
  } catch (err) {
    return { table: new Map(), error: String(err?.message ?? err), at };
  }
}

/** Runs one command to its end without blocking the event loop: {stdout, code, error}. */
function runOnce(bin, args, { env = process.env, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try { child = spawn(bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (err) {
      resolve({ stdout: '', code: null, error: String(err?.message ?? err) });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ stdout: out, code: null, error: err.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, code, error: timedOut ? `${bin} timed out after ${timeoutMs} ms` : code !== 0 ? `${bin} exited with ${code}` : null });
    });
  });
}

/** processTableSync without blocking the tick loop: one new PowerShell (Windows) or ps per call. */
export async function processTable(platform = process.platform) {
  if (platform === 'linux') return processTableSync(platform);
  const [bin, args, env] = platform === 'win32' ? ['powershell.exe', PS_ARGS(WIN_TABLE), process.env] : ['ps', ['-A', '-o', 'pid=,ppid=,lstart=,args='], PS_ENV()];
  const at = Date.now();
  const r = await runOnce(bin, args, { env });
  const table = platform === 'win32' ? parseTable(r.stdout) : parsePs(r.stdout);
  return { table, error: r.error || !table.size ? (r.error ?? `${bin} gave no processes`) : null, at };
}

// ---- ownership ---------------------------------------------------------------------------------------------------

/** Two creation times read from the same source agree within rounding. */
export const sameStart = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= 1;

/**
 * The descendants in `table` of the identity-checked `roots` ([{pid, startMs, aliveAt?}]) as [{pid, ppid, startMs, cmd}].
 * Roots are not included. The result is top-down.
 *
 * A row is a child of a live node (its pid still has the node's creation time) when its ppid is the node's pid and it
 * started no earlier than the node.
 *
 * A dead node is walked only on Windows, which keeps a dead parent's pid as ParentProcessId even after the pid has
 * passed to other processes and been freed again; on POSIX an orphan is reparented at once. A dead node's pid may have
 * belonged to any number of unseen processes since, so only what it can prove is taken: `aliveAt` is a time (Date.now()
 * of a scan start, or the moment a kill found it alive) at which the node still held its pid, and a row whose parent pid
 * is the node's and that started between the node and aliveAt - CLOCK_SLACK_MS can only be the node's child. Rows that
 * started later, or after the process holding the pid now, are skipped. A dead node with no aliveAt is not walked, and
 * neither is a node whose pid holder cannot be dated. Pids in `exclude` are never part of the result, and neither are
 * their subtrees: the supervisor, its ancestors and its scan helper.
 */
export function descendants(table, roots, exclude = new Set(), platform = process.platform) {
  const byParent = new Map();
  for (const p of table.values()) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  const out = [];
  const seen = new Set(roots.map((r) => `${r.pid}:${r.startMs}`));
  const queue = roots.filter((r) => r.startMs != null);
  while (queue.length) {
    const node = queue.shift();
    const holder = table.get(node.pid);
    let before = Infinity; // children must have started before this
    if (!(holder && sameStart(holder.startMs, node.startMs))) {
      const aliveAt = Number(node.aliveAt);
      if (platform !== 'win32' || !(aliveAt > 0) || (holder && holder.startMs == null)) continue;
      before = Math.min(aliveAt - CLOCK_SLACK_MS, holder ? holder.startMs : Infinity);
    }
    for (const c of byParent.get(node.pid) ?? []) {
      if (exclude.has(c.pid) || c.pid <= 4 || c.startMs == null || c.startMs < node.startMs || c.startMs >= before) continue;
      const key = `${c.pid}:${c.startMs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

/** This process and its ancestors in `table` (walked while each parent started no later than its child): never recorded. */
export function selfChain(table, pid = process.pid) {
  const chain = new Set([pid]);
  for (let cur = table.get(pid), i = 0; cur && i < 64; i++) {
    const parent = table.get(cur.ppid);
    if (!parent || chain.has(parent.pid) || (parent.startMs != null && cur.startMs != null && parent.startMs > cur.startMs)) break;
    chain.add(parent.pid);
    cur = parent;
  }
  return chain;
}

/** The first COMMAND_MAX characters of a command line, with obvious secrets masked. Never the environment. */
export function commandPrefix(cmd) {
  if (!cmd) return null;
  return String(cmd)
    .replace(/(bearer\s+)\S+/gi, '$1***')
    .replace(/((?:token|secret|password|passwd|pwd|api[-_]?key|auth[\w-]*|key|credential[\w-]*)["']?\s*[=:]\s*["']?)[^\s"']+/gi, '$1***')
    .replace(/(--?(?:token|secret|password|api[-_]?key|auth[\w-]*|key)[\s=]+)\S+/gi, '$1***')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:ant-)?|xox[abp]-)[\w-]+/g, '***')
    .slice(0, COMMAND_MAX);
}

/**
 * Records in run_procs the run's session, when it is identifiably the run's own process, and every descendant of
 * the session and of the step's not-yet-cleaned records. A resumed run of an open step keeps its predecessor's records.
 * `run` needs id, step_id, pid and launch_id. `exclude`: pids never recorded (the supervisor's scan helper; the
 * supervisor and its ancestors are always left out). `childAlive` (a boolean, or a function asked after the table was
 * read): the session is a child of this process that has not exited. `at`: the time the table's read started (its
 * `at`). Each record's last_seen is the last such time it was found alive, and only then: a dead record's children are
 * taken only up to it (see descendants). Without `at` no record is marked seen. Returns the number of rows inserted or
 * refreshed.
 */
export function recordOwnership(store, table, run, { exclude: extra = new Set(), childAlive = false, at = null } = {}) {
  const exclude = new Set([...extra, ...selfChain(table)]);
  const seenAt = Number(at) > 0 ? Number(at) : null;
  const recorded = store.all('SELECT id, pid, start_ms, last_seen FROM run_procs WHERE step_id = ? AND cleaned_at IS NULL', run.step_id);
  const roots = recorded.map((r) => ({ id: r.id, pid: r.pid, startMs: r.start_ms, aliveAt: Number(r.last_seen) || null }));
  if (seenAt) {
    const live = roots.filter((r) => sameStart(table.get(r.pid)?.startMs, r.startMs));
    store.tx(() => { for (const r of live) store.run('UPDATE run_procs SET last_seen = MAX(last_seen, ?) WHERE id = ?', seenAt, r.id); });
    for (const r of live) r.aliveAt = Math.max(r.aliveAt ?? 0, seenAt);
  }
  const found = [];
  const session = run.pid ? table.get(Number(run.pid)) : null;
  if (session && session.startMs != null && !exclude.has(session.pid)) {
    // The run's own session: its command line carries the launch id, or it is a child this process launched and
    // has not exited (its pid cannot have been handed to another process yet), or it was already recorded.
    const known = roots.some((r) => r.pid === session.pid && sameStart(r.startMs, session.startMs));
    const alive = () => Boolean(typeof childAlive === 'function' ? childAlive() : childAlive);
    const ours = known || (run.launch_id && session.cmd?.includes(run.launch_id)) || (alive() && session.startMs >= Number(run.started_at) - 5000);
    if (ours) {
      if (!known) roots.push({ pid: session.pid, startMs: session.startMs, aliveAt: seenAt });
      found.push({ ...session, root: 1 });
    }
  }
  for (const d of descendants(table, roots, exclude)) found.push({ ...d, root: 0 });
  upsertProcs(store, run, found, seenAt);
  return found.length;
}

/**
 * Inserts the found processes (all alive in the table read at `at`) as the run's records, or refreshes a record already
 * there (a cleaned one stays cleaned). last_seen only moves forward, and only to a known sighting time (`at`); 0 when
 * there is none.
 */
function upsertProcs(store, run, found, at = null) {
  if (!found.length) return;
  const t = now();
  const seen = Number(at) > 0 ? Number(at) : 0;
  store.tx(() => {
    for (const p of found) {
      store.run('INSERT INTO run_procs(run_id, step_id, pid, start_ms, ppid, root, command, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(step_id, pid, start_ms) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen), run_id = excluded.run_id',
      run.id, run.step_id, p.pid, p.startMs, p.ppid, p.root ?? 0, commandPrefix(p.cmd), t, seen);
    }
  });
}

// ---- killing -----------------------------------------------------------------------------------------------------

// Windows: a handle to the process is opened before its creation time is checked, so the pid cannot pass to another
// process between the check and the kill. Each pid is killed alone: no /T, no process group. The handle is released.
// Each target is one 'pid:startMs' string: a nested array of one pair would be flattened by PowerShell. A kill answers
// `killed<TAB><ms>`: the helper's clock after the process exited and before the handle is released, so the pid was
// still the killed process's at that time (descendants uses it as the record's last sighting).
const PS_KILL_FN = 'function Get-Why($e) { ("$($e.Exception.InnerException.Message) $($e.Exception.Message)".Trim() -replace "[\\r\\n\\t]", " ") }; ' +
  'function Stop-One([int]$id, [long]$ms) { try { $h = [Diagnostics.Process]::GetProcessById($id) } catch { return "gone" }; try { ' +
  'try { $null = $h.Handle } catch { return "failed: cannot open the process: " + (Get-Why $_) }; ' +
  'if ($h.HasExited) { return "gone" }; ' +
  '$w = ([wmisearcher]"SELECT CreationDate FROM Win32_Process WHERE ProcessId=$id").Get() | Select-Object -First 1; ' +
  'if (-not $w -or -not $w.CreationDate) { return "gone" }; ' +
  '$c = ([DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($w.CreationDate)).ToUnixTimeMilliseconds(); ' +
  'if ([Math]::Abs($c - $ms) -gt 1) { return "reused" }; ' +
  'try { $h.Kill(); $null = $h.WaitForExit(5000); return "killed`t$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())" } catch { if ($h.HasExited) { return "gone" } else { return "failed: " + (Get-Why $_) } } ' +
  '} finally { $h.Dispose() } }; ' +
  'function Stop-Recorded([string[]]$targets) { foreach ($t in $targets) { $a = $t.Split(":"); "$($a[0])`t$(Stop-One ([int]$a[0]) ([long]$a[1]))" } }';
const killList = (targets) => targets.map(({ pid, startMs }) => `${Math.trunc(pid)}:${Math.trunc(startMs)}`);
const WIN_KILL = (targets) => `${PS_KILL_FN}; Stop-Recorded @(${killList(targets).map((t) => `'${t}'`).join(',')})`;

/** The creation time of a live pid read the way the table reads it (POSIX), or null when it is gone. */
function posixStart(pid, platform) {
  if (platform === 'linux') return linuxStat(pid)?.startMs ?? null;
  const r = attempt(() => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000, env: PS_ENV() }));
  return r?.status === 0 ? Date.parse(r.stdout.trim()) || null : null;
}

/** The targets that may be killed at all; the others get their result in `results` now. */
function killable(targets, results) {
  const valid = targets.filter((t) => Number.isInteger(Number(t.pid)) && Number(t.pid) > 4 && Number.isFinite(Number(t.startMs)) && Number(t.pid) !== process.pid);
  for (const t of targets) if (!valid.includes(t)) results.set(t.pid, 'failed: not a valid record');
  return valid;
}

/** Reads the `pid<TAB>result` answer lines of a Windows kill into `results`, and each kill's time into `times`. */
function readKillLines(lines, results, times) {
  for (const line of lines) {
    const [p, ...res] = String(line).replace(/\r$/, '').split('\t');
    if (!p || !res.length) continue;
    if (res[0] === 'killed' && res.length === 2 && /^\d+$/.test(res[1].trim())) {
      results.set(Number(p), 'killed');
      times?.set(Number(p), Number(res[1].trim()));
    } else results.set(Number(p), res.join(' ').trim());
  }
}

const killTimeout = (n) => 60_000 + 6000 * n;
const noAnswer = (valid, results, why) => { for (const t of valid) if (!results.has(Number(t.pid))) results.set(Number(t.pid), `failed: no answer from powershell (${why})`); };

/** POSIX: the creation time is read again right before each kill. A kill's time is when that read started. */
function killPosix(valid, platform, results, times) {
  for (const t of valid) {
    const pid = Number(t.pid);
    const checkedAt = Date.now();
    const start = posixStart(pid, platform);
    if (start == null) { results.set(pid, 'gone'); continue; }
    if (!sameStart(start, t.startMs)) { results.set(pid, 'reused'); continue; }
    try { process.kill(pid, 'SIGKILL'); results.set(pid, 'killed'); times?.set(pid, checkedAt); } catch (err) {
      results.set(pid, err.code === 'ESRCH' ? 'gone' : `failed: ${err.code ?? err.message}`);
    }
  }
  return results;
}

/**
 * Kills each target ([{pid, startMs}], top-down) only when it is alive and its creation time still matches, read
 * again right before its kill. Returns Map pid -> 'killed' | 'gone' | 'reused' | 'failed: <why>'. Never throws.
 * `times` (a Map, optional) gets pid -> a time (ms) at which each killed process was found still holding its pid.
 */
export function killIdentified(targets, platform = process.platform, times = null) {
  const results = new Map();
  const valid = killable(targets, results);
  if (!valid.length) return results;
  if (platform !== 'win32') return killPosix(valid, platform, results, times);
  const r = attempt(() => spawnSync('powershell.exe', PS_ARGS(WIN_KILL(valid)), { encoding: 'utf8', windowsHide: true, timeout: killTimeout(valid.length) }));
  readKillLines(String(r?.stdout ?? '').split('\n'), results, times);
  noAnswer(valid, results, r?.error?.message ?? `exit ${r?.status}`);
  return results;
}

/** killIdentified without blocking the event loop (one new PowerShell on Windows). */
export async function killIdentifiedAsync(targets, platform = process.platform, times = null) {
  const results = new Map();
  const valid = killable(targets, results);
  if (!valid.length) return results;
  if (platform !== 'win32') return killPosix(valid, platform, results, times);
  const r = await runOnce('powershell.exe', PS_ARGS(WIN_KILL(valid)), { timeoutMs: killTimeout(valid.length) });
  readKillLines(r.stdout.split('\n'), results, times);
  noAnswer(valid, results, r.error ?? 'no line for the pid');
  return results;
}

// ---- the persistent helper (Windows) -------------------------------------------------------------------------------

// One PowerShell started once, then one request per stdin line. `scan <id>` answers the table lines; `kill <id>
// pid:ms,pid:ms` answers a `pid<TAB>result[<TAB>killedAt]` line per target (Stop-One, the same checks as WIN_KILL). Each answer ends
// with `#END <id> ok` or `#END <id> error <why>`. The C# table is compiled once at the start (Add-Type); when that
// fails, the helper answers with the PowerShell table: slower, the same lines. The first line says which: `#READY cs`
// or `#READY ps`. The helper reads nothing else and runs nothing else. It exits when its stdin closes, which happens
// when the supervisor closes it and when the supervisor process dies.
const HELPER = [
  PS_TABLE_FN, PS_KILL_FN, PS_OUT,
  '$in = New-Object IO.StreamReader([Console]::OpenStandardInput())',
  `$cs = @'\n${CS_TABLE}\n'@`,
  "$mode = 'ps'; try { Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Management -ErrorAction Stop; $mode = 'cs' } catch { }",
  '$out.Write("#READY $mode`n"); $out.Flush()',
  'while ($true) {',
  '  $line = $in.ReadLine(); if ($null -eq $line) { break }',
  "  $a = $line.Trim().Split(' '); $id = $a[1]",
  "  if ($a[0] -eq 'exit') { break }",
  '  try {',
  "    if ($a[0] -eq 'scan') { if ($mode -eq 'cs') { $out.Write([DreidasProcTable]::Read()) } else { $out.Write((Get-ProcTable)) } }",
  "    elseif ($a[0] -eq 'kill') { foreach ($r in @(Stop-Recorded $a[2].Split(','))) { $out.Write(\"$r`n\") } }",
  '    else { throw "unknown request $($a[0])" }',
  '    $out.Write("#END $id ok`n")',
  '  } catch { $out.Write("#END $id error $(Get-Why $_)`n") }',
  '  $out.Flush()',
  '}',
].join('\n');
const HELPER_READY_MS = 60_000; // PowerShell start plus the C# compile: about 1.5 s on the development PC
const HELPER_STARTS = 3; // helper starts allowed within HELPER_WINDOW_MS; beyond that a new PowerShell per scan
const HELPER_WINDOW_MS = 10 * 60_000;

/**
 * The process table and the identity-checked kill for the supervisor. On Windows both go through one persistent
 * helper (HELPER): a scan costs a WMI query, 0.2 to 0.6 s seen from Node on the development PC, instead of a PowerShell start and
 * query, 1.6 to 2.6 s. The helper is started by warm() or on first use, and again after it dies, at most HELPER_STARTS
 * times in HELPER_WINDOW_MS. When it cannot answer, the call falls back to a new PowerShell for that call (processTable,
 * killIdentifiedAsync), so a request is never lost. Requests are answered one at a time, in order. Linux reads /proc
 * and other systems run ps, as processTable does. close() ends the helper; the supervisor calls it on exit.
 * `onHelper({pid, startMs, mode})` is called once per helper, with the identity its first table gave it.
 */
export class ProcessScanner {
  constructor({ platform = process.platform, timeoutMs = SCAN_TIMEOUT_MS, onHelper = null } = {}) {
    this.platform = platform;
    this.timeoutMs = timeoutMs;
    this.onHelper = onHelper;
    this.helper = null; // {child, mode, ready, cur, partial, dead}
    this.starts = [];
    this.seq = 0;
    this.queue = Promise.resolve();
    this.closed = false;
    this.lastError = null; // why the helper last failed
  }

  /** The live helper's pid and table mode ('cs' or 'ps'), or null. */
  get helperPid() { return this.helper && !this.helper.dead ? this.helper.child?.pid ?? null : null; }
  get helperMode() { return this.helper && !this.helper.dead ? this.helper.mode : null; }

  /**
   * Every process now: {table, error, at, helper?, ms, via}. `at`: when the read started (Date.now()), as in
   * processTableSync. `helper`: the pid of the helper that read it (never a run's process). `via`: 'helper', 'once' (a
   * new PowerShell), 'proc' or 'ps'.
   */
  table() { return this.serial(() => this.readTable()); }

  /** killIdentified through the helper: Map pid -> result; `times` gets each kill's time. Never rejects. */
  kill(targets, times = null) { return this.serial(() => this.killTargets(targets, times)); }

  /**
   * Starts the helper ahead of the first scan and names it (onHelper) through one table read, so that scan finds it
   * ready instead of waiting for the PowerShell start and the C# compile (about 2 to 3 s). Windows only. Nothing falls
   * back to a new PowerShell here: a warm-up that fails leaves the start to the next request. Never rejects.
   */
  warm() {
    if (this.platform !== 'win32' || this.closed) return;
    this.serial(async () => {
      const h = await this.ready();
      if (!h) return;
      const r = await this.ask(h, 'scan', '', this.timeoutMs);
      if (!r.error) this.report(h, parseTable(r.lines.join('\n')));
    }).catch(() => {});
  }

  /** Ends the helper (stdin closed, then the process killed). The scanner starts no helper again. */
  close() {
    this.closed = true;
    const h = this.helper;
    this.helper = null;
    if (h) this.drop(h, 'the scanner was closed');
  }

  serial(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async readTable() {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    if (this.platform !== 'win32') return { ...(await processTable(this.platform)), ms: ms(), via: this.platform === 'linux' ? 'proc' : 'ps' };
    const h = await this.ready();
    if (h) {
      const at = Date.now();
      const r = await this.ask(h, 'scan', '', this.timeoutMs);
      const table = r.error ? new Map() : parseTable(r.lines.join('\n'));
      this.report(h, table);
      if (table.size) return { table, error: null, at, helper: h.child.pid, ms: ms(), via: 'helper' };
      this.lastError = r.error ?? 'the helper gave no processes';
    }
    const helper = this.helperPid;
    return { ...(await processTable('win32')), ...(helper ? { helper } : {}), ms: ms(), via: 'once' };
  }

  /** Names a helper once (onHelper), with the identity the first table it read gave it. A report never fails a scan. */
  report(h, table) {
    if (!table.size || h.reported) return;
    h.reported = true;
    try { this.onHelper?.({ pid: h.child.pid, startMs: table.get(h.child.pid)?.startMs ?? null, mode: h.mode }); } catch { /* the scan goes on */ }
  }

  async killTargets(targets, times = null) {
    if (this.platform !== 'win32') return killIdentified(targets, this.platform, times);
    const results = new Map();
    const valid = killable(targets, results);
    if (!valid.length) return results;
    const h = await this.ready();
    if (h) {
      const r = await this.ask(h, 'kill', killList(valid).join(','), killTimeout(valid.length));
      readKillLines(r.lines, results, times);
      if (r.error) this.lastError = r.error;
    }
    // Targets the helper did not answer (it died or timed out part-way) are tried by a new PowerShell. Its own
    // identity check finds an already-killed one gone.
    const rest = valid.filter((t) => !results.has(Number(t.pid)));
    if (rest.length) for (const [pid, res] of await killIdentifiedAsync(rest, 'win32', times)) results.set(pid, res);
    return results;
  }

  /** The running helper, started when needed; null when it cannot be had (closed, failing, rate-limited). */
  async ready() {
    if (this.closed) return null;
    if (!this.helper || this.helper.dead) {
      const t = Date.now();
      this.starts = this.starts.filter((s) => t - s < HELPER_WINDOW_MS);
      if (this.starts.length >= HELPER_STARTS) return null;
      this.starts.push(t);
      this.helper = this.start();
    }
    const h = this.helper;
    try { await h.ready; } catch (err) {
      this.lastError = String(err?.message ?? err);
      return null;
    }
    return h.dead ? null : h;
  }

  start() {
    const h = { child: null, mode: null, cur: null, partial: '', dead: false, ready: null, reported: false };
    let readyFns;
    h.ready = new Promise((resolve, reject) => { readyFns = { resolve, reject }; });
    h.ready.catch(() => {}); // a helper that dies before anybody waits must not be an unhandled rejection
    h.fail = (why) => { readyFns.reject(new Error(why)); };
    try {
      h.child = spawn('powershell.exe', PS_ARGS(HELPER), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err) {
      this.drop(h, `the helper could not be started: ${err?.message ?? err}`);
      return h;
    }
    const readyTimer = setTimeout(() => { if (!h.mode) this.drop(h, `the helper was not ready in ${HELPER_READY_MS} ms`); }, HELPER_READY_MS);
    h.readyTimer = readyTimer;
    // Nothing of the helper keeps this process alive: only a request in flight does, through its timer.
    h.child.unref();
    h.child.stdin.unref?.();
    h.child.stdout.unref?.();
    h.child.stdin.on('error', () => { /* the helper is gone: its exit event fails the request */ });
    h.child.stdout.setEncoding('utf8');
    h.child.stdout.on('data', (chunk) => {
      const lines = (h.partial + chunk).split('\n');
      h.partial = lines.pop();
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (!h.mode) {
          const m = /^#READY (\w+)/.exec(line);
          if (m) { h.mode = m[1]; clearTimeout(readyTimer); readyFns.resolve(); }
          continue;
        }
        if (!h.cur) continue;
        const end = `#END ${h.cur.id} `;
        if (line.startsWith(end)) {
          const said = line.slice(end.length);
          h.cur.done(said === 'ok' ? {} : { error: `the helper said: ${said.replace(/^error\s*/, '')}` });
        } else {
          h.cur.lines.push(line);
        }
      }
    });
    h.child.on('error', (err) => this.drop(h, `the helper failed: ${err.message}`));
    h.child.on('exit', (code, signal) => this.drop(h, `the helper exited (${signal ?? code})`));
    return h;
  }

  /** One request and its answer: {lines, error?}. A helper that does not answer in time is killed. */
  ask(h, verb, arg, timeoutMs) {
    return new Promise((resolve) => {
      const id = ++this.seq;
      const lines = [];
      const timer = setTimeout(() => this.drop(h, `no answer from the helper in ${timeoutMs} ms`), timeoutMs);
      h.cur = {
        id, lines,
        done: (r) => {
          if (h.cur?.id !== id) return;
          h.cur = null;
          clearTimeout(timer);
          resolve({ lines, ...r });
        },
      };
      if (h.dead) { h.cur.done({ error: this.lastError ?? 'the helper is gone' }); return; }
      try { h.child.stdin.write(`${verb} ${id}${arg ? ` ${arg}` : ''}\n`); } catch (err) { this.drop(h, `the helper could not be asked: ${err?.message ?? err}`); }
    });
  }

  /** Ends one helper and fails what it was waiting for or doing. Safe to call more than once. */
  drop(h, why) {
    if (!h.dead) {
      h.dead = true;
      clearTimeout(h.readyTimer);
      h.fail(why);
      h.cur?.done({ error: why });
      if (this.helper === h) this.helper = null;
      this.lastError = why;
    }
    try { h.child?.stdin.end(); } catch { /* gone */ }
    try { if (h.child && h.child.exitCode == null && h.child.signalCode == null) h.child.kill(); } catch { /* gone */ }
  }
}

// ---- cleanup -----------------------------------------------------------------------------------------------------
// The cleanup steps are generators that yield their two kinds of I/O: {op: 'table'} for a process table and
// {op: 'kill', targets, times} for an identity-checked kill that puts each kill's time in `times`. driveSync answers
// with a blocking read (the CLI's task cancel and stop --now), driveAsync with a ProcessScanner (the supervisor), so
// both run the same steps.

const killFailed = (targets, err) => new Map(targets.map((t) => [Number(t.pid), `failed: ${err?.message ?? err}`]));

function driveSync(flow, io) {
  for (let step = flow.next(); ;) {
    if (step.done) return step.value;
    const q = step.value;
    let answer;
    if (q.op === 'table') answer = io.table();
    else { try { answer = io.kill(q.targets, q.times); } catch (err) { answer = killFailed(q.targets, err); } }
    step = flow.next(answer);
  }
}

async function driveAsync(flow, io) {
  for (let step = flow.next(); ;) {
    if (step.done) return step.value;
    const q = step.value;
    let answer;
    if (q.op === 'table') { try { answer = await io.table(); } catch (err) { answer = { table: new Map(), error: String(err?.message ?? err), at: null }; } }
    else { try { answer = await io.kill(q.targets, q.times); } catch (err) { answer = killFailed(q.targets, err); } }
    step = flow.next(answer);
  }
}

const syncIo = (kill) => ({ table: () => processTableSync(), kill: kill ?? ((targets, times) => killIdentified(targets, process.platform, times)) });
const asyncIo = (scanner, kill) => ({ table: () => scanner.table(), kill: kill ?? ((targets, times) => scanner.kill(targets, times)) });

/** A cleaned record as reported (event and return value): never the internal sighting time. */
const pub = (p) => ({ pid: p.pid, startMs: p.startMs, command: p.command, result: p.result });

/**
 * Kills the step's not-yet-cleaned records that are alive in `table` with a matching creation time, and marks every
 * record cleaned with its result. A record whose pid is gone, or now has another creation time, is never killed.
 * Returns [{pid, startMs, command, result}] in record order. `kill` can be injected (tests), and a throw is recorded as
 * a failure. `at`: when `table`'s read started; the records alive in it are marked seen then.
 */
export function cleanRecords(store, stepId, table, { kill, at = null } = {}) {
  return driveSync(cleanRecordsFlow(store, stepId, table, at), syncIo(kill)).map(pub);
}

function* cleanRecordsFlow(store, stepId, table, at = null) {
  // Each record is claimed in one statement ('cleaning'), so two cleaners (a CLI's task cancel and the supervisor)
  // never handle the same record. A cleaner that dies leaves 'cleaning', which the sweep takes back once stale.
  const records = store.all("UPDATE run_procs SET cleaned_at = ?, result = 'cleaning' WHERE step_id = ? AND cleaned_at IS NULL RETURNING *", now(), stepId)
    .sort((a, b) => b.root - a.root || a.first_seen - b.first_seen || a.id - b.id);
  if (!records.length) return [];
  const results = new Map();
  const alive = new Map(); // record id -> the latest time it was found holding its pid here
  const seenAt = Number(at) > 0 ? Number(at) : 0;
  const targets = [];
  for (const r of records) {
    const cur = table.get(r.pid);
    if (!cur) results.set(r.id, 'gone');
    else if (!sameStart(cur.startMs, r.start_ms)) results.set(r.id, 'reused');
    else { targets.push(r); if (seenAt) alive.set(r.id, seenAt); }
  }
  if (targets.length) {
    const times = new Map();
    const askedAt = Date.now(); // a 'killed' answer means the identity check passed after this
    const killed = yield { op: 'kill', targets: targets.map((r) => ({ pid: r.pid, startMs: r.start_ms })), times };
    for (const r of targets) {
      const res = String(killed?.get?.(r.pid) ?? 'failed: no result');
      results.set(r.id, res);
      if (res === 'killed') alive.set(r.id, Math.max(alive.get(r.id) ?? 0, Number(times.get(r.pid)) || askedAt));
    }
  }
  const t = now();
  store.tx(() => {
    for (const r of records) store.run('UPDATE run_procs SET cleaned_at = ?, result = ?, last_seen = MAX(last_seen, ?) WHERE id = ?', t, results.get(r.id), alive.get(r.id) ?? 0, r.id);
  });
  return records.map((r) => ({ pid: r.pid, startMs: r.start_ms, command: r.command, result: results.get(r.id),
    aliveAt: Math.max(Number(r.last_seen) || 0, alive.get(r.id) ?? 0) || null }));
}

/**
 * Cleanup for one ended run: a final ownership snapshot, then the kill of the step's records, then one
 * process_cleanup event. It runs once per run: the run's procs_cleaned_at is claimed first, before any I/O (so also
 * before cleanupRunAsync first waits), so the CLI and the supervisor never both clean it. The process table is read
 * here unless `table` is given. When the table cannot be read, the claim is left to go stale in RETRY_MS, so a sweep
 * tries again then. `childAlive` (a boolean, or a function asked after the table read): the session is a child of
 * this process that has not exited. Returns the cleaned list, or null when the run had already been cleaned or its
 * cleanup was put off (the table could not be read).
 */
export function cleanupRun(store, run, reason, { kill, ...opts } = {}) {
  return driveSync(cleanupFlow(store, run, reason, opts), syncIo(kill));
}

/** cleanupRun through a ProcessScanner (`scanner`), without blocking the event loop. */
export function cleanupRunAsync(store, run, reason, { scanner, kill, ...opts }) {
  return driveAsync(cleanupFlow(store, run, reason, opts), asyncIo(scanner, kill));
}

function* cleanupFlow(store, run, reason, { exclude = new Set(), table = null, childAlive = false, claimed = false } = {}) {
  // claimed: the caller already holds the claim, taken in the transaction that ended the run (stop --now from the CLI)
  if (!claimed && !store.run('UPDATE runs SET procs_cleaned_at = ? WHERE id = ? AND procs_cleaned_at IS NULL', now(), run.id)) return null;
  const step = store.get('SELECT task_id FROM steps WHERE id = ?', run.step_id);
  const snap = table ? { table, error: null, at: null } : yield { op: 'table' };
  if (snap.error && !snap.table.size) {
    // the claim goes stale in a minute: the sweep tries again then (not on every tick)
    store.run('UPDATE runs SET procs_cleaned_at = ? WHERE id = ?', now() - CLAIM_STALE_MS + RETRY_MS, run.id);
    store.event('warn', 'process_cleanup', { task: step?.task_id ?? null, step: run.step_id, run: run.id, reason, error: `the process list could not be read: ${snap.error}`, processes: [] });
    return null;
  }
  // The scan helper that read a table is never a run's process (nor is its subtree walked).
  const skip = (s) => new Set([...exclude, ...(s.helper ? [s.helper] : [])]);
  let error = null;
  try { recordOwnership(store, snap.table, run, { exclude: skip(snap), childAlive, at: snap.at }); } catch (err) { error = `recording failed: ${err?.message ?? err}`; }
  const processes = yield* cleanRecordsFlow(store, run.step_id, snap.table, snap.at);
  // A process started by a recorded one after the snapshot and before that one's kill: Windows keeps the killed
  // parent's pid as its ParentProcessId, so a new snapshot finds it, up to the time the kill found the parent alive
  // (see descendants). Repeated while a round kills something, at most RECHECK_ROUNDS times, and only when this
  // cleanup read the table itself.
  let round = processes;
  for (let i = 0; i < RECHECK_ROUNDS && !table && round.some((p) => p.result === 'killed'); i++) {
    const again = yield { op: 'table' };
    if (again.error && !again.table.size) break;
    const roots = processes.map((p) => ({ pid: p.pid, startMs: p.startMs, aliveAt: p.aliveAt }));
    const found = descendants(again.table, roots, new Set([...skip(again), ...selfChain(again.table)]));
    upsertProcs(store, run, found, again.at);
    round = yield* cleanRecordsFlow(store, run.step_id, again.table, again.at);
    processes.push(...round);
  }
  const list = processes.map(pub);
  const failed = list.some((p) => String(p.result).startsWith('failed'));
  store.event(failed || error ? 'warn' : 'info', 'process_cleanup', { task: step?.task_id ?? null, step: run.step_id, run: run.id, reason,
    ...(error ? { error } : {}), processes: list });
  return list;
}

/**
 * Steps that still have records to clean but no open run: the run ended without its cleanup. That happens after a
 * supervisor crash, a failed table read or a CLI that died part-way. Each such step's latest run is cleaned with
 * `reason`. A run that is claimed already is left alone while its claim is fresh: another process (the CLI's task
 * cancel or stop --now) is cleaning it right now. A stale claim is taken over by compare-and-set. Returns the number
 * of runs cleaned; a cleanup put off because the table could not be read is not counted.
 */
export function sweep(store, reason, { kill, ...opts } = {}) {
  return driveSync(sweepFlow(store, reason, opts), syncIo(kill));
}

/** sweep through a ProcessScanner (`scanner`). It reads no process table when nothing is left to clean. */
export function sweepAsync(store, reason, { scanner, kill, ...opts }) {
  return driveAsync(sweepFlow(store, reason, opts), asyncIo(scanner, kill));
}

function* sweepFlow(store, reason, opts) {
  store.run("UPDATE run_procs SET cleaned_at = NULL, result = NULL WHERE result = 'cleaning' AND cleaned_at < ?", now() - CLAIM_STALE_MS);
  const steps = store.all('SELECT DISTINCT p.step_id FROM run_procs p WHERE p.cleaned_at IS NULL ' +
    'AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.step_id = p.step_id AND r.ended_at IS NULL)');
  let n = 0;
  for (const { step_id: stepId } of steps) {
    const run = store.get('SELECT * FROM runs WHERE step_id = ? ORDER BY id DESC LIMIT 1', stepId);
    if (!run) continue;
    if (run.procs_cleaned_at != null) {
      if (now() - Number(run.procs_cleaned_at) < CLAIM_STALE_MS) continue;
      if (!store.run('UPDATE runs SET procs_cleaned_at = NULL WHERE id = ? AND procs_cleaned_at = ?', run.id, run.procs_cleaned_at)) continue;
    }
    if (yield* cleanupFlow(store, run, reason, opts)) n++;
  }
  return n;
}
