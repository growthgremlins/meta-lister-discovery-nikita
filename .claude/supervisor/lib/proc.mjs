// Process helpers: liveness, tree kill, detached spawn with output to a file (never a shell).
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** Kills the process and its children (Windows: taskkill /T /F; POSIX: the detached process group). */
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

const attempt = (fn) => { try { return fn(); } catch { return null; } };
let clockTicks = null;
const ticksPerSecond = () => (clockTicks ??= Number(attempt(() => spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 5000 }).stdout.trim())) || 100);

/**
 * {commandLine, startMs} of a live process; either is null when it cannot be read. An empty command line counts as
 * unreadable: Windows shows an elevated process, or another user's, with an empty CommandLine to a normal terminal,
 * while its CreationDate stays readable. The start time tells a lock holder from a later process that got its pid.
 */
export function processInfo(pid) {
  const n = Number(pid);
  if (process.platform === 'win32') {
    const r = attempt(() => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${n}"; if ($p) { if ($p.CreationDate) ` +
      '{ ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { "" }; [string]$p.CommandLine }'],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 }));
    if (!r || r.status !== 0) return { commandLine: null, startMs: null };
    const [first = '', ...rest] = r.stdout.split(/\r?\n/);
    return { startMs: Number(first.trim()) || null, commandLine: rest.join(' ').trim() || null };
  }
  if (process.platform === 'linux') {
    const commandLine = attempt(() => readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()) || null;
    const startMs = attempt(() => {
      const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]); // field 22, starttime (ticks after boot)
      const btime = Number(/^btime (\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
      return Number.isFinite(ticks) && btime ? btime * 1000 + (ticks / ticksPerSecond()) * 1000 : null;
    });
    return { commandLine, startMs };
  }
  const ps = (field) => attempt(() => { const r = spawnSync('ps', ['-o', `${field}=`, '-p', String(n)], { encoding: 'utf8', timeout: 10_000 }); return r.status === 0 ? r.stdout.trim() : null; });
  return { commandLine: ps('args') || null, startMs: Date.parse(ps('lstart') ?? '') || null };
}

/**
 * The parent chain of `pid`, nearest first, at most `levels` ancestors: {chain: [{pid, name, commandLine}], error}
 * (commandLine null when unreadable, absent where not read: other POSIX). Windows: one
 * PowerShell process under `timeoutMs` runs one WQL query on Win32_Process (ProcessId, ParentProcessId, Name,
 * CreationDate, CommandLine) and walks ParentProcessId; Linux: /proc; other POSIX: one ps listing. The walk stops at a parent that started after its child: Windows keeps the pid of a
 * parent that has exited, and that pid may since belong to an unrelated process. On a failure the chain holds what
 * is known (at least process.ppid for this process) and error says why.
 */
export function processAncestry(pid = process.pid, { levels = 10, timeoutMs = 15_000 } = {}) {
  const n = Number(pid);
  let rows = [];
  let error = null;
  try {
    if (process.platform === 'win32') {
      // one WQL query for all processes, walked in memory: about half the time of one query per level (PowerShell's
      // own start is most of what is left)
      const script = '$all = @{}; foreach ($p in ([wmisearcher]"SELECT ProcessId,ParentProcessId,Name,CreationDate,CommandLine FROM Win32_Process").Get()) ' +
        `{ $all[[int]$p.ProcessId] = $p }; $id = ${n}; for ($i = 0; $i -le ${levels}; $i++) { $p = $all[[int]$id]; if (-not $p) { break }; ` +
        '$c = if ($p.CreationDate) { ([DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)).ToUnixTimeMilliseconds() } else { 0 }; ' +
        '"$($p.ProcessId)`t$($p.ParentProcessId)`t$c`t$($p.Name)`t$([string]$p.CommandLine -replace "[\\r\\n\\t]", " ")"; if (-not $p.ParentProcessId) { break }; $id = $p.ParentProcessId }';
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
      if (r.error || r.status !== 0) error = r.error?.message ?? `powershell exited with ${r.status}`;
      rows = String(r.stdout ?? '').split(/\r?\n/).filter(Boolean).map((l) => {
        const [p, pp, c, name, ...cmd] = l.split('\t');
        return { pid: Number(p), ppid: Number(pp), startMs: Number(c) || null, name: name || null, commandLine: cmd.join(' ').trim() || null };
      });
    } else if (process.platform === 'linux') {
      for (let id = n, i = 0; id > 0 && i <= levels; i++) {
        const stat = attempt(() => readFileSync(`/proc/${id}/stat`, 'utf8'));
        if (!stat) break;
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        rows.push({ pid: id, ppid: Number(fields[1]), startMs: Number(fields[19]) || null, name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
          commandLine: attempt(() => readFileSync(`/proc/${id}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()) || null });
        id = Number(fields[1]);
      }
    } else {
      const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: timeoutMs });
      if (r.error || r.status !== 0) error = r.error?.message ?? `ps exited with ${r.status}`;
      const all = new Map(String(r.stdout ?? '').split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
        .map((m) => [Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), startMs: null, name: m[3].trim() }]));
      for (let id = n, i = 0; all.has(id) && i <= levels; i++) { rows.push(all.get(id)); id = all.get(id).ppid; }
    }
  } catch (err) {
    error = String(err?.message ?? err);
  }
  const chain = [];
  for (let i = 1; i < rows.length && rows[i].pid === rows[i - 1].ppid; i++) {
    if (rows[i].startMs && rows[i - 1].startMs && rows[i].startMs > rows[i - 1].startMs) break; // a reused pid, not the parent
    chain.push({ pid: rows[i].pid, name: rows[i].name, ...(rows[i].commandLine !== undefined ? { commandLine: rows[i].commandLine } : {}) });
  }
  if (!chain.length && n === process.pid && process.ppid) chain.push({ pid: process.ppid, name: null });
  if (!rows.length && !error) error = 'the process could not be read';
  return { chain, error };
}

/**
 * The command line of a live process, or null when it cannot be read (or reads as empty). Used before killing or
 * adopting a pid from the database, so a pid reused by an unrelated process is never killed or waited on.
 */
export const commandLineOf = (pid) => processInfo(pid).commandLine;

/**
 * Spawns bin directly (no shell), detached, hidden, stdin ignored, stdout and stderr appended to outFile, so the child
 * survives a supervisor crash and a restarted supervisor can read what it wrote.
 */
export function spawnDetached(bin, args, { cwd, env, outFile }) {
  const fd = openSync(outFile, 'a');
  try {
    const child = spawn(bin, args, { cwd, env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd], shell: false });
    child.on('error', () => { /* reported through child.pid being undefined and the empty out file */ });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

/**
 * npm and npx are .cmd files on Windows, which Node does not spawn without a shell: run their CLI scripts with this
 * node instead (next to node.exe in a standard install). Anything else is spawned as given.
 */
export function resolveArgv(argv) {
  const [bin, ...rest] = argv;
  const name = String(bin).toLowerCase().replace(/\.cmd$/, '');
  if (process.platform === 'win32' && (name === 'npm' || name === 'npx')) {
    const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`);
    if (existsSync(cli)) return [process.execPath, cli, ...rest];
  }
  return [bin, ...rest];
}

/**
 * Runs a command to completion asynchronously; returns {code, output}. An array is spawned directly (integration
 * checks are always arrays); a string runs in a shell (npmInstallCommand). `onSpawn(pid)` is called once the process
 * exists. It always settles: `graceMs` after the process exits even when a leftover (orphaned) grandchild still holds
 * the output pipes, and on timeout after the tree kill, whatever still holds them. On POSIX the command gets its own
 * process group, so the tree kill reaches its children.
 */
export function runCommand(cmd, { cwd, env, timeoutMs, graceMs = 5000, onSpawn = null }) {
  return new Promise((resolve) => {
    const argv = typeof cmd === 'string' ? null : resolveArgv(cmd);
    const [bin, args, shell] = argv ? [argv[0], argv.slice(1), false] : [cmd, [], true];
    let output = '';
    let child;
    try {
      child = spawn(bin, args, { cwd, env, shell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, output: String(err?.message ?? err) });
      return;
    }
    let settled = false;
    let exited = false;
    let exitCode = null;
    let timedOut = false;
    let grace = null;
    const settle = (code, note = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (note) output += note;
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code: code ?? -1, output });
    };
    if (child.pid && onSpawn) { try { onSpawn(child.pid); } catch { /* recording is best effort */ } }
    const keep = (d) => { output += d; if (output.length > 200_000) output = output.slice(-100_000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      output += `\n[supervisor] timed out after ${timeoutMs} ms`;
      if (!exited) killTree(child.pid); // never a pid that already exited: Windows hands freed pids out again at once
      clearTimeout(grace);
      grace = setTimeout(() => settle(-1, '\n[supervisor] stopped waiting: a leftover process still holds the output pipes'), graceMs);
    }, timeoutMs);
    child.on('error', (err) => { output += `\n${err.message}`; if (!child.pid) settle(-1); });
    child.on('exit', (code) => {
      exited = true;
      exitCode = timedOut ? -1 : code ?? -1;
      clearTimeout(grace);
      grace = setTimeout(() => settle(exitCode, '\n[supervisor] stopped waiting for output: a leftover process still holds the output pipes'), graceMs);
    });
    child.on('close', (code) => settle(timedOut ? -1 : code ?? exitCode ?? -1));
  });
}

/** The name of env's PATH variable as spelled there (Windows keeps "Path"), or "PATH". */
export const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

/**
 * Git for Windows' usr\bin and mingw64\bin, to put first on PATH when bash is not resolvable on it (issue #47: a
 * supervisor launched through WMI gets Git\cmd but not Git\usr\bin, so checks whose tests spawn bash fail). Derived from
 * the folder of the git.exe found on PATH (cmd, bin or mingw64\bin of the install), never a fixed install path. Only the
 * first bash.exe on PATH counts, as a lookup takes the first: one under the Windows folder (WSL's System32\bash.exe,
 * WindowsApps) is not resolvable bash, even with Git's usr\bin later on PATH. [] elsewhere, when the first bash.exe on
 * PATH is outside the Windows folder, or when there is no git.exe to start from.
 */
export function gitBashDirs(env, platform = process.platform) {
  if (platform !== 'win32') return [];
  const p = path.win32;
  const dirs = String(env[pathKey(env)] ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const sysRoot = p.resolve(String(env[Object.keys(env).find((k) => k.toUpperCase() === 'SYSTEMROOT') ?? ''] ?? 'C:\\Windows')).toLowerCase();
  const windowsBash = (d) => { const l = p.resolve(d).toLowerCase(); return l === sysRoot || l.startsWith(`${sysRoot}\\`) || l.includes('\\windowsapps'); };
  // A lookup takes the first bash.exe on PATH: WSL's ahead of Git's usr\bin (appended folders) still needs Git's first.
  const bashDir = dirs.find((d) => existsSync(p.join(d, 'bash.exe')));
  if (bashDir && !windowsBash(bashDir)) return [];
  const gitDir = dirs.find((d) => existsSync(p.join(d, 'git.exe')));
  if (!gitDir) return [];
  for (let root = p.resolve(gitDir), i = 0; i < 3; i++, root = p.dirname(root)) {
    const usr = p.join(root, 'usr', 'bin');
    if (existsSync(p.join(usr, 'bash.exe'))) return [usr, p.join(root, 'mingw64', 'bin')].filter((d) => existsSync(d));
  }
  return [];
}

/** `env` with gitBashDirs put first on its PATH (a copy), or `env` itself when there is nothing to add. */
export function withGitBash(env, platform = process.platform) {
  const add = gitBashDirs(env, platform);
  if (!add.length) return env;
  const k = pathKey(env);
  return { ...env, [k]: [...add, env[k]].filter(Boolean).join(';') };
}
