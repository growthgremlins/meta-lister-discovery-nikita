import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The three read-only preflights in ops/release/ (docs/ops/PILOT_RELEASE.md), run in Git Bash against STUB commands
 * (systemctl, docker, virsh, readlink, stat, df, ...) on PATH and a fake /proc made of plain files. Nothing here touches
 * a real host. Every run also has stub rm/mv/cp/... on PATH and a snapshot of every file before and after, which proves
 * the scripts never write.
 */
const root = process.cwd();
const posix = (p: string) => p.split(path.sep).join('/');

/** Git Bash on Windows (never the WSL bash.exe stub), plain bash elsewhere. META_LISTER_BASH overrides both. */
function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

const SCRIPTS = ['preflight-vm.sh', 'preflight-host.sh', 'preflight-cloudhost.sh'] as const;
type Script = (typeof SCRIPTS)[number];

/** Commands that write, stubbed to only log: a call to any of them fails the no-write proof. */
const WRITERS = ['rm', 'mv', 'cp', 'ln', 'chmod', 'chown', 'mkdir', 'tee', 'touch', 'install', 'dd', 'truncate', 'rsync', 'tar', 'sudo', 'kill', 'pkill', 'flock', 'reboot', 'shutdown'];
/** Commands with a stubbed answer (read-only subcommands only; anything else is logged and refused by the proof). */
const READERS = ['systemctl', 'readlink', 'stat', 'df', 'du', 'id', 'runuser', 'docker', 'crontab', 'curl', 'virsh'];

const STUB = `#!/usr/bin/env bash
name="$(basename "$0")"
{ printf '%s' "$name"; for a in "$@"; do printf ' %s' "$a"; done; printf '\\n'; } >>"$STUB_LOG"
S="$STUB_STATE"
lookup() {
  local line
  [ -f "$2" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "\${line%%$'\\t'*}" = "$1" ]; then printf '%s\\n' "\${line#*$'\\t'}"; return 0; fi
  done <"$2"
  return 1
}
case "$name" in
  systemctl)
    case "$1" in
      show) cat "$S/systemctl.show" ;;
      is-active) v="$(lookup "$2" "$S/active" || echo inactive)"; echo "$v"; [ "$v" = active ] ;;
      *) exit 0 ;;
    esac ;;
  readlink) for a in "$@"; do last="$a"; done; lookup "$last" "$S/readlink.map" ;;
  stat) lookup "$2|$3" "$S/stat.map" || { [ -f "$S/stat.map" ] && exit 1; PATH="\${PATH#*:}" exec stat "$@"; } ;;
  df) cat "$S/df" ;;
  du) cat "$S/du" ;;
  id) echo "\${STUB_UID:-0}" ;;
  runuser) cat "$S/runuser.out"; exit "$(cat "$S/runuser.rc")" ;;
  docker)
    case "$1" in
      version) [ -f "$S/docker.version" ] && cat "$S/docker.version" ;;
      inspect) f="$S/docker.inspect.\${!#}"; [ -f "$f" ] && cat "$f" ;;
      image) cat "$S/docker.images" 2>/dev/null; exit 0 ;;
      logs) cat "$S/docker.logs" 2>/dev/null; exit 0 ;;
      *) exit 0 ;;
    esac ;;
  crontab) [ "\${1:-}" = -l ] && [ -f "$S/crontab" ] && cat "$S/crontab" ;;
  curl) cat "$S/curl.out" 2>/dev/null; exit "$(cat "$S/curl.rc" 2>/dev/null || echo 0)" ;;
  virsh)
    shift 2
    case "$1" in
      list) cat "$S/virsh.list" ;;
      snapshot-list) cat "$S/virsh.snapshots" 2>/dev/null; exit 0 ;;
      *) exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
`;

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

interface Box {
  dir: string;
  state: string;
  log: string;
  stubs: string;
  write(rel: string, content: string | Buffer): string;
}

function newBox(): Box {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-preflight-'));
  scratch.push(dir);
  const state = path.join(dir, 'stub-state');
  const stubs = path.join(dir, 'stub-bin');
  mkdirSync(state, { recursive: true });
  mkdirSync(stubs, { recursive: true });
  for (const name of [...WRITERS, ...READERS]) writeFileSync(path.join(stubs, name), STUB, { mode: 0o755 });
  const log = path.join(state, 'calls.log');
  writeFileSync(log, '');
  return {
    dir,
    state,
    log,
    stubs,
    write(rel, content) {
      const file = path.join(dir, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
  };
}

/** Every file under the box except the stub state: path, size, mtime and sha256. */
function snapshot(box: Box): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (full === box.state) continue;
      if (entry.isDirectory()) {
        out.set(`${full}/`, 'dir');
        walk(full);
      } else {
        const st = statSync(full);
        out.set(full, `${st.size} ${st.mtimeMs} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(box.dir);
  return out;
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  rows: { result: string; check: string; detail: string }[];
  calls: string[];
}

function runScript(box: Box, script: Script, args: string[], env: Record<string, string>): Run {
  const before = snapshot(box);
  const exports = Object.entries({ STUB_LOG: posix(box.log), STUB_STATE: posix(box.state), ...env })
    .map(([k, v]) => `export ${k}='${v.replace(/'/g, `'\\''`)}'`)
    .join('; ');
  const cmd = `${exports}; export PATH="$(cd '${posix(box.stubs)}' && pwd -P):$PATH"; bash ops/release/${script} ${args.map((a) => `'${a}'`).join(' ')}`;
  const r = spawnSync(bashPath(), ['-c', cmd], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const stdout = r.stdout ?? '';
  const rows = stdout
    .split(/\r?\n/)
    .map((line) => /^(PASS|WARN|FAIL)\s+(\S+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ result: m[1]!, check: m[2]!, detail: m[3]! }));
  const calls = readFileSync(box.log, 'utf8').split('\n').filter(Boolean);
  // The no-write proof, on every run: no write command, only read-only subcommands, and no file changed.
  expect(forbiddenCalls(calls), `write commands called by ${script}`).toEqual([]);
  expect(snapshot(box), `${script} changed a file`).toEqual(before);
  return { status: r.status ?? -1, stdout, stderr: r.stderr ?? '', rows, calls };
}

/** Calls a read-only script must never make. */
function forbiddenCalls(calls: string[]): string[] {
  return calls.filter((line) => {
    const [name, ...args] = line.split(' ');
    if (WRITERS.includes(name!)) return true;
    switch (name) {
      case 'systemctl':
        return !['show', 'is-active'].includes(args[0]!);
      case 'docker':
        return !(['version', 'inspect', 'logs'].includes(args[0]!) || (args[0] === 'image' && args[1] === 'ls'));
      case 'virsh':
        return !(args[0] === '-c' && ['list', 'snapshot-list'].includes(args[2]!));
      case 'crontab':
        return !(args.length === 1 && args[0] === '-l');
      case 'runuser':
        return !args.includes('preflight');
      default:
        return false;
    }
  });
}

const rowsOf = (r: Run, check: string) => r.rows.filter((x) => x.check === check);
const results = (r: Run) => r.rows.map((x) => x.result);

describe('the preflights only read', () => {
  it('hold no write command, no sudo, no sed -i and no redirection into a file', () => {
    for (const script of SCRIPTS) {
      const text = readFileSync(path.join(root, 'ops/release', script), 'utf8');
      expect(text.includes('\r'), script).toBe(false);
      expect(text.startsWith('#!/usr/bin/env bash\n'), script).toBe(true);
      // Code only: comments dropped, then quoted strings.
      const code = text
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
        .replace(/'[^'\n]*'/g, "''")
        .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
        .replace(/\s#.*$/gm, '');
      expect(code, script).not.toMatch(/\bsed\s+-i/);
      expect(code, script).not.toMatch(/(^|[\s;|&(])sudo\b/);
      expect(code, script).not.toMatch(/\/(usr\/)?s?bin\/(rm|mv|cp|ln|chmod|chown|mkdir|tee|touch|install|dd|truncate)\b/);
      expect(code, script).not.toMatch(/(^|[\s;|&(])(rm|mv|cp|ln|chmod|chown|mkdir|tee|touch|truncate|dd)\s/m);
      // Every '>' is a /dev/null or a descriptor copy.
      const redirects = code.match(/\d*>>?(&\d|\s*[^\s;)|&]+)?/g) ?? [];
      expect(redirects.filter((r) => !/^\d*>(\/dev\/null|&[12])$/.test(r)), script).toEqual([]);
    }
  });

  it('the proof itself catches writes: stubs on PATH log them and every write subcommand is refused', () => {
    const writes = [
      'rm -f x', 'mv a b', 'cp a b',
      'systemctl start meta-lister-worker.service', 'systemctl stop meta-lister-worker.service', 'systemctl restart meta-lister-worker.service',
      'docker run -d x', 'docker rm -f meta-lister-cloud', 'docker stop meta-lister-cloud',
      'virsh -c qemu:///system start meta-lister-vm', 'virsh -c qemu:///system destroy meta-lister-vm', 'virsh -c qemu:///system snapshot-create-as meta-lister-vm s',
      'crontab -',
    ];
    expect(forbiddenCalls(writes)).toEqual(writes);
    expect(forbiddenCalls(['systemctl show x', 'systemctl is-active y', 'docker inspect x', 'docker image ls x', 'docker logs x', 'virsh -c qemu:///system list --all', 'crontab -l'])).toEqual([]);
    // The stub folder really comes first on PATH: a write from bash lands in the log, not on disk.
    const box = newBox();
    const victim = box.write('victim.txt', 'keep me\n');
    const r = spawnSync(
      bashPath(),
      ['-c', `export STUB_LOG='${posix(box.log)}' STUB_STATE='${posix(box.state)}'; export PATH="$(cd '${posix(box.stubs)}' && pwd -P):$PATH"; rm -f '${posix(victim)}'; systemctl restart meta-lister-worker.service; docker rm -f meta-lister-cloud; virsh -c qemu:///system destroy meta-lister-vm`],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(r.status).toBe(0);
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(forbiddenCalls(readFileSync(box.log, 'utf8').split('\n').filter(Boolean))).toHaveLength(4);
  });

  it('refuse unknown arguments with exit 2 and change nothing', () => {
    for (const script of SCRIPTS) {
      const box = newBox();
      const r = runScript(box, script, ['--bogus'], {});
      expect(r.status, script).toBe(2);
      expect(r.stderr, script).toContain('usage:');
    }
  });

  it('ship in the releases: the VM and host ones in the worker tarball, the cloudhost one in the cloud bundle', async () => {
    const { RELEASE_CONTENTS, CLOUD_BUNDLE_CONTENTS } = await import('../ops/release/make-release.js');
    expect(RELEASE_CONTENTS).toContain('ops/release/preflight-vm.sh');
    expect(RELEASE_CONTENTS).toContain('ops/release/preflight-host.sh');
    expect(CLOUD_BUNDLE_CONTENTS).toContain('ops/release/preflight-cloudhost.sh');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// preflight-vm.sh

const MAIN_PID = 100;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

interface OpenProfile {
  holders?: number; // lock holders (node children of the worker with fd 3 = anchor, fd 4 = folder); default 1
  chrome?: boolean; // a Chromium with --user-data-dir=<profile>; default true
  fdinfo3?: boolean; // the holder's fdinfo 3 has the FLOCK WRITE lock; default true
  fdinfo4?: boolean;
  locksAnchor?: number; // FLOCK WRITE lines for the anchor inode in /proc/locks; default 1
  locksDir?: number;
  wrongAnchor?: boolean; // fd 3 points at another profile's anchor
}

interface VmSetup {
  profiles?: string[];
  open?: Record<string, OpenProfile>;
  active?: string;
  nRestarts?: number;
  previous?: boolean;
  lockRoot?: 'ok' | 'bad-mode' | 'absent';
  missingAnchor?: string;
  socketActive?: boolean;
  dfKb?: number;
  memKb?: number;
  dropin?: 'ok' | 'absent' | 'no-cert';
  preflightRc?: number;
  preflightInRelease?: boolean;
  uid?: number;
  /**
   * The inventory agent beside the worker (default 'ok': shipped, set up, the worker told its uid, running).
   * 'not-in-release': the current release carries no agent. 'not-set-up': shipped, nothing on the box yet.
   * 'env-world-readable': agent.env is 0644. 'worker-not-told': the agent runs but the worker's drop-in is missing.
   * 'worker-not-told-stopped': the same with the agent stopped.
   */
  inventory?: 'ok' | 'not-in-release' | 'not-set-up' | 'env-world-readable' | 'worker-not-told' | 'worker-not-told-stopped';
}

const ACC_A = 'acc_0mw6bgls55a342bd784b2ba84';
const ACC_B = 'acc_0mw6bgls99423e33b72da2eb6';
const CURRENT = 'meta-lister-platform-0.1.0-1a2b3c4';
const PREVIOUS = 'meta-lister-platform-0.1.0-26f7a4d';

function vmBox(s: VmSetup = {}): { box: Box; env: Record<string, string>; anchor: (id: string) => string } {
  const box = newBox();
  const P = (rel: string) => posix(path.join(box.dir, rel));
  const app = P('app');
  const data = P('data');
  const locks = P('locks');
  const proc = P('proc');
  const profiles = s.profiles ?? [ACC_A, ACC_B];
  const open: Record<string, OpenProfile> = s.open ?? Object.fromEntries(profiles.map((id) => [id, {}]));
  const readlinks: string[] = [];
  const stats: string[] = [];
  const anchor = (id: string) => `${locks}/${sha256(`${data}/profiles/${id}`)}.lock`;

  box.write(`app/releases/${CURRENT}/RELEASE.json`, `{\n  "name": "${CURRENT}",\n  "git_sha": "1a2b3c4${'0'.repeat(33)}"\n}\n`);
  box.write(`app/releases/${CURRENT}/dist/worker/main.js`, s.preflightInRelease === false ? "if (command === 'run') {}\n" : "if (command === 'preflight') {}\n");
  box.write(`app/releases/${PREVIOUS}/RELEASE.json`, '{}\n');
  readlinks.push(`${app}/current\t${app}/releases/${CURRENT}`);
  if (s.previous !== false) readlinks.push(`${app}/previous\t${app}/releases/${PREVIOUS}`);

  if (s.lockRoot !== 'absent') {
    mkdirSync(path.join(box.dir, 'locks'), { recursive: true });
    stats.push(`%u:%g %a|${locks}\t${s.lockRoot === 'bad-mode' ? '1000:1000 777' : '0:0 755'}`);
  }
  profiles.forEach((id, i) => {
    mkdirSync(path.join(box.dir, 'data', 'profiles', id), { recursive: true });
    stats.push(`%i|${data}/profiles/${id}\t${6001 + i}`);
    if (s.lockRoot !== 'absent' && s.missingAnchor !== id) {
      box.write(path.relative(box.dir, anchor(id).replace(locks, path.join(box.dir, 'locks'))), '');
      stats.push(`%u:%g %a|${anchor(id)}\t0:0 644`);
      stats.push(`%i|${anchor(id)}\t${5001 + i}`);
    }
  });

  // The fake /proc: the worker, its lock holders, an unrelated node child, Chromium per open profile.
  const children: number[] = [];
  const locksLines: string[] = ['1: POSIX  ADVISORY  WRITE 999 fd:01:4242 0 EOF'];
  let pid = 200;
  let lockNo = 2;
  box.write(`proc/${MAIN_PID}/comm`, 'node\n');
  box.write(`proc/${MAIN_PID}/cmdline`, 'node\0dist/worker/main.js\0run\0');
  box.write(`proc/250/comm`, 'node\n'); // a child that is not a lock holder (fd 3 is not under the lock root)
  readlinks.push(`${proc}/250/fd/3\t/dev/null`);
  children.push(250);
  for (const [id, o] of Object.entries(open)) {
    const i = profiles.indexOf(id);
    const aIno = 5001 + i;
    const dIno = 6001 + i;
    for (let h = 0; h < (o.holders ?? 1); h++) {
      pid += 1;
      children.push(pid);
      box.write(`proc/${pid}/comm`, 'node\n');
      box.write(`proc/${pid}/cmdline`, 'node\0-e\0holder\0');
      const otherId = profiles.find((p) => p !== id) ?? id;
      readlinks.push(`${proc}/${pid}/fd/3\t${o.wrongAnchor ? anchor(otherId) : anchor(id)}`);
      readlinks.push(`${proc}/${pid}/fd/4\t${data}/profiles/${id}`);
      const flockPid = 700 + pid; // the flock(1) that took the lock and exited: not in /proc
      box.write(`proc/${pid}/fdinfo/3`, `pos:\t0\nflags:\t0100000\nmnt_id:\t29\nino:\t${aIno}\n${o.fdinfo3 === false ? '' : `lock:\t1: FLOCK  ADVISORY  WRITE ${flockPid} fd:01:${aIno} 0 EOF\n`}`);
      box.write(`proc/${pid}/fdinfo/4`, `pos:\t0\nflags:\t0200000\nmnt_id:\t29\nino:\t${dIno}\n${o.fdinfo4 === false ? '' : `lock:\t1: FLOCK  ADVISORY  WRITE ${flockPid} fd:01:${dIno} 0 EOF\n`}`);
    }
    for (let n = 0; n < (o.locksAnchor ?? 1); n++) locksLines.push(`${lockNo++}: FLOCK  ADVISORY  WRITE ${900 + lockNo} fd:01:${aIno} 0 EOF`);
    for (let n = 0; n < (o.locksDir ?? 1); n++) locksLines.push(`${lockNo++}: FLOCK  ADVISORY  WRITE ${900 + lockNo} fd:01:${dIno} 0 EOF`);
    locksLines.push(`${lockNo}: -> FLOCK  ADVISORY  WRITE 4444 fd:01:${aIno} 0 EOF`); // a waiter: never counted
    if (o.chrome !== false) {
      const cpid = 300 + i;
      box.write(`proc/${cpid}/comm`, 'chrome\n');
      box.write(`proc/${cpid}/cmdline`, `/ms-playwright/chromium/chrome\0--type=browser\0--user-data-dir=${data}/profiles/${id}\0--no-first-run\0`);
    }
  }
  box.write(`proc/${MAIN_PID}/task/${MAIN_PID}/children`, `${children.join(' ')} `);
  box.write('proc/locks', `${locksLines.join('\n')}\n`);
  box.write('proc/meminfo', `MemTotal:       8000000 kB\nMemAvailable:   ${s.memKb ?? 4_000_000} kB\n`);

  const dropin = P('etc/pilot-ca.conf');
  if (s.dropin !== 'absent') {
    box.write('etc/pilot-ca.conf', `[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=${P('etc/pilot-ca.crt')}\n`);
    if (s.dropin !== 'no-cert') box.write('etc/pilot-ca.crt', '-----BEGIN CERTIFICATE-----\n');
  }

  // The inventory agent: its unit and program in the release, its settings file, state folder and the worker's drop-in.
  const inv = s.inventory ?? 'ok';
  const invUid = String(s.uid ?? 0); // the stub id answers this for every user
  const invEnv = P('etc/meta-lister-inventory/agent.env');
  const invState = P('inventory-state');
  const invDropin = P('etc/40-inventory.conf');
  if (inv !== 'not-in-release') {
    box.write(`app/releases/${CURRENT}/ops/vm/meta-lister-inventory.service`, '[Service]\n');
    box.write(`app/releases/${CURRENT}/dist/inventory-agent/main.js`, '// stub\n');
  }
  if (inv !== 'not-in-release' && inv !== 'not-set-up') {
    box.write('etc/meta-lister-inventory/agent.env', 'META_LISTER_INVENTORY_DEVICE_ID=dev_stub\n');
    stats.push(`%U:%G %a|${invEnv}\troot:meta-lister-inventory ${inv === 'env-world-readable' ? '644' : '640'}`);
    mkdirSync(path.join(box.dir, 'inventory-state'), { recursive: true });
    stats.push(`%U:%G %a|${invState}\tmeta-lister-inventory:meta-lister-inventory 755`);
    if (inv !== 'worker-not-told' && inv !== 'worker-not-told-stopped') {
      box.write('etc/40-inventory.conf', `[Service]\nEnvironment=META_LISTER_INVENTORY_UID=${invUid}\nEnvironment=META_LISTER_INVENTORY_UNIT=meta-lister-inventory.service\n`);
    }
  }
  const invActive = inv === 'ok' || inv === 'env-world-readable' || inv === 'worker-not-told';

  const active = s.active ?? 'active';
  writeFileSync(
    path.join(box.state, 'systemctl.show'),
    `ActiveState=${active}\nSubState=${active === 'active' ? 'running' : 'dead'}\nMainPID=${active === 'active' ? MAIN_PID : 0}\nNRestarts=${s.nRestarts ?? 0}\n`,
  );
  writeFileSync(path.join(box.state, 'active'), `meta-lister-profile-anchor.socket\t${s.socketActive === false ? 'inactive' : 'active'}\nmeta-lister-inventory.service\t${invActive ? 'active' : 'inactive'}\n`);
  writeFileSync(path.join(box.state, 'readlink.map'), `${readlinks.join('\n')}\n`);
  writeFileSync(path.join(box.state, 'stat.map'), `${stats.join('\n')}\n`);
  writeFileSync(path.join(box.state, 'df'), `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 40000000 10000000 ${s.dfKb ?? 20_000_000} 30% /\n`);
  const rc = s.preflightRc ?? 0;
  writeFileSync(path.join(box.state, 'runuser.out'), rc === 0 ? 'preflight: lock root ok\npreflight: ready\n' : 'preflight: PROBLEM: profile x: anchor missing\npreflight: NOT ready (1 problem(s))\n');
  writeFileSync(path.join(box.state, 'runuser.rc'), `${rc}\n`);

  const env = {
    META_LISTER_APP_ROOT: app,
    META_LISTER_DATA_DIR: data,
    META_LISTER_LOCK_ROOT: locks,
    META_LISTER_PROC: proc,
    META_LISTER_PILOT_CA_DROPIN: dropin,
    META_LISTER_INVENTORY_ENV_FILE: invEnv,
    META_LISTER_INVENTORY_STATE_DIR: invState,
    META_LISTER_INVENTORY_DROPIN: invDropin,
    STUB_UID: String(s.uid ?? 0),
  };
  return { box, env, anchor };
}

describe('preflight-vm.sh (STUB systemctl/readlink/stat/df/runuser, fake /proc)', () => {
  it('a healthy VM: every row PASS, both open profiles locked exactly once, exit 0', () => {
    const { box, env } = vmBox();
    const r = runScript(box, 'preflight-vm.sh', ['--target', 'meta-lister-platform-0.1.0-9f9f9f9'], env);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(results(r).filter((x) => x !== 'PASS'), r.stdout).toEqual([]);
    expect(r.stdout).toMatch(/^RESULT CHECK\s+DETAIL$/m);
    expect(r.stdout).toMatch(/^preflight-vm: \d+ PASS, 0 WARN, 0 FAIL$/m);
    expect(rowsOf(r, 'current')[0]?.detail).toBe(`${CURRENT} (commit 1a2b3c4${'0'.repeat(33)})`);
    expect(rowsOf(r, 'previous')[0]?.detail).toContain(PREVIOUS);
    expect(rowsOf(r, 'worker')[0]?.detail).toBe(`active (running), MainPID ${MAIN_PID}`);
    expect(rowsOf(r, 'profiles')[0]?.detail).toBe(`2: ${ACC_A} ${ACC_B}`);
    expect(rowsOf(r, 'anchor')).toHaveLength(2);
    const locks = rowsOf(r, 'profile-locks');
    expect(locks.map((x) => x.detail)).toEqual([
      `${ACC_A}: holder 201, anchor inode 5001 and folder inode 6001 each locked once`,
      `${ACC_B}: holder 202, anchor inode 5002 and folder inode 6002 each locked once`,
    ]);
    expect(rowsOf(r, 'preflight')[0]?.detail).toBe('exit 0: preflight: ready');
    // The worker's own preflight ran as the worker user with the lock root and the anchor socket.
    const preflight = r.calls.find((c) => c.startsWith('runuser '))!;
    expect(preflight).toContain('-u meta-lister-worker -- env DREIDAS_LOCK_ROOT=');
    expect(preflight).toContain('META_LISTER_PROFILE_ANCHOR_SOCKET=/run/meta-lister-profile-anchor.sock');
    expect(preflight).toContain('dist/worker/main.js preflight --data-dir');
  });

  it('the old runbook item 7 count is not what is checked: the lock pid in /proc/locks is an exited flock(1)', () => {
    const { box, env } = vmBox();
    // No flock process exists in the fake /proc (pgrep -af flock would print nothing), yet the locks are held.
    const pids = readdirSync(path.join(box.dir, 'proc')).filter((d) => /^\d+$/.test(d));
    const comms = pids.map((p) => readFileSync(path.join(box.dir, 'proc', p, 'comm'), 'utf8').trim());
    expect(comms).not.toContain('flock');
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(rowsOf(r, 'profile-locks').every((x) => x.result === 'PASS')).toBe(true);
    const lockPid = /FLOCK {2}ADVISORY {2}WRITE (\d+) fd:01:5001/.exec(readFileSync(path.join(box.dir, 'proc', 'locks'), 'utf8'))?.[1];
    expect(lockPid).toBeDefined();
    expect(pids).not.toContain(lockPid);
  });

  it('an open profile without a lock holder, and one with two holders, FAIL', () => {
    const { box, env } = vmBox({ open: { [ACC_A]: { holders: 0 }, [ACC_B]: { holders: 2, locksAnchor: 1, locksDir: 1 } } });
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status).toBe(1);
    expect(rowsOf(r, 'profile-locks')).toEqual([
      { result: 'FAIL', check: 'profile-locks', detail: `${ACC_A} is open with 0 lock holders (none); exactly 1 expected` },
      { result: 'FAIL', check: 'profile-locks', detail: `${ACC_B} is open with 2 lock holders (201 202); exactly 1 expected` },
    ]);
    expect(r.stdout).toMatch(/^preflight-vm: \d+ PASS, 0 WARN, 2 FAIL$/m);
  });

  it('a holder without the FLOCK WRITE lock in its fdinfo FAILs (fd 3 and fd 4 each)', () => {
    for (const o of [{ fdinfo3: false }, { fdinfo4: false }] as OpenProfile[]) {
      const { box, env } = vmBox({ profiles: [ACC_A], open: { [ACC_A]: o } });
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status).toBe(1);
      expect(rowsOf(r, 'profile-locks')[0]?.detail).toContain(o.fdinfo3 === false ? 'fdinfo 3 has no FLOCK WRITE lock on the anchor (inode 5001)' : 'fdinfo 4 has no FLOCK WRITE lock on the profile folder (inode 6001)');
    }
  });

  it('/proc/locks with no line, or two lines, for an inode FAILs', () => {
    for (const o of [{ locksAnchor: 2 }, { locksDir: 0 }] as OpenProfile[]) {
      const { box, env } = vmBox({ profiles: [ACC_A], open: { [ACC_A]: o } });
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status).toBe(1);
      expect(rowsOf(r, 'profile-locks')[0]?.detail).toContain(
        `/proc/locks has ${o.locksAnchor ?? 1} FLOCK WRITE line(s) for the anchor and ${o.locksDir ?? 1} for the folder; exactly 1 each expected`,
      );
    }
  });

  it("a holder whose fd 3 is another profile's anchor FAILs", () => {
    const { box, env } = vmBox({ open: { [ACC_A]: { wrongAnchor: true }, [ACC_B]: {} } });
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status).toBe(1);
    const details = rowsOf(r, 'profile-locks').map((x) => `${x.result} ${x.detail}`);
    expect(details.some((d) => d.startsWith('FAIL holder 201: fd 3 is') && d.includes(`not the anchor of ${ACC_A}`))).toBe(true);
    expect(details).toContain(`FAIL ${ACC_A} is open with 0 lock holders (none); exactly 1 expected`);
  });

  it('WARNs but exits 0: no profile open, restarts, no previous release, no pilot-CA drop-in, not root, low memory', () => {
    const { box, env } = vmBox({ open: {}, nRestarts: 2, previous: false, dropin: 'absent', uid: 1000, memKb: 700_000, dfKb: 2_000_000 });
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status, r.stdout).toBe(0);
    expect(results(r)).not.toContain('FAIL');
    const warned = r.rows.filter((x) => x.result === 'WARN').map((x) => x.check);
    expect(warned.sort()).toEqual(['disk', 'memory', 'pilot-ca', 'previous', 'profile-locks', 'restarts', 'user']);
    expect(rowsOf(r, 'profile-locks')[0]?.detail).toContain('no profile is open');
    expect(rowsOf(r, 'restarts')[0]?.detail).toContain('NRestarts 2');
  });

  it('FAILs with exit 1: worker down, lock root with the wrong mode, an anchor missing, socket down, disk full, CA file gone, preflight NOT ready', () => {
    const { box, env } = vmBox({ active: 'failed', lockRoot: 'bad-mode', missingAnchor: ACC_B, socketActive: false, dfKb: 500_000, dropin: 'no-cert', preflightRc: 1 });
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status).toBe(1);
    const failed = new Set(r.rows.filter((x) => x.result === 'FAIL').map((x) => x.check));
    for (const check of ['worker', 'lock-root', 'anchor', 'anchor-socket', 'profile-locks', 'disk', 'pilot-ca', 'preflight']) expect(failed, check).toContain(check);
    expect(rowsOf(r, 'anchor').find((x) => x.result === 'FAIL')?.detail).toContain(`${ACC_B}: no anchor`);
    expect(rowsOf(r, 'lock-root')[0]?.detail).toContain('is 1000:1000 777, must be 0:0 755');
    expect(rowsOf(r, 'preflight')[0]?.detail).toBe('exit 1: preflight: NOT ready (1 problem(s))');
  });

  it('refuses to call the running release a target', () => {
    const { box, env } = vmBox();
    const r = runScript(box, 'preflight-vm.sh', ['--target', CURRENT], env);
    expect(r.status).toBe(1);
    expect(rowsOf(r, 'target')[0]).toEqual({ result: 'FAIL', check: 'target', detail: `${CURRENT} is already the current release: nothing to install` });
  });

  it('a release from before the kernel profile locks only WARNs about the missing lock root and preflight', () => {
    const { box, env } = vmBox({ lockRoot: 'absent', preflightInRelease: false });
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status, r.stdout).toBe(0);
    expect(rowsOf(r, 'lock-root')[0]?.result).toBe('WARN');
    expect(rowsOf(r, 'profile-locks')[0]).toEqual({ result: 'WARN', check: 'profile-locks', detail: 'skipped: no lock root' });
    expect(rowsOf(r, 'preflight')[0]?.result).toBe('WARN');
    expect(r.calls.some((c) => c.startsWith('runuser'))).toBe(false);
  });

  it('no current release FAILs', () => {
    const { box, env } = vmBox();
    writeFileSync(path.join(box.state, 'readlink.map'), '');
    const r = runScript(box, 'preflight-vm.sh', [], env);
    expect(r.status).toBe(1);
    expect(rowsOf(r, 'current')[0]?.result).toBe('FAIL');
  });

  describe('the inventory agent beside the worker (meta-lister-inventory.service)', () => {
    const inventoryRows = (r: Run) => r.rows.filter((x) => x.check.startsWith('inventory-')).map((x) => `${x.result} ${x.check}`);

    it('a healthy box: the unit ships, the user, settings file and state folder are right, the worker is told the uid, the agent runs', () => {
      const { box, env } = vmBox();
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status, r.stdout).toBe(0);
      expect(inventoryRows(r)).toEqual(['PASS inventory-unit', 'PASS inventory-user', 'PASS inventory-env', 'PASS inventory-state', 'PASS inventory-scan', 'PASS inventory-agent']);
      expect(rowsOf(r, 'inventory-env')[0]?.detail).toContain('root:meta-lister-inventory 640');
      expect(rowsOf(r, 'inventory-state')[0]?.detail).toContain('meta-lister-inventory:meta-lister-inventory 755');
      expect(rowsOf(r, 'inventory-scan')[0]?.detail).toContain('the worker is told uid 0');
    });

    it('a release without the agent: one WARN row, exit 0', () => {
      const { box, env } = vmBox({ inventory: 'not-in-release' });
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status, r.stdout).toBe(0);
      expect(inventoryRows(r)).toEqual(['WARN inventory-unit']);
      expect(rowsOf(r, 'inventory-unit')[0]?.detail).toBe(`release ${CURRENT} carries no inventory agent`);
    });

    it('shipped but not set up on this box yet: WARN rows only, exit 0', () => {
      const { box, env } = vmBox({ inventory: 'not-set-up' });
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status, r.stdout).toBe(0);
      expect(results(r)).not.toContain('FAIL');
      expect(inventoryRows(r)).toEqual(['PASS inventory-unit', 'PASS inventory-user', 'WARN inventory-env', 'WARN inventory-state', 'WARN inventory-scan', 'WARN inventory-agent']);
      expect(rowsOf(r, 'inventory-env')[0]?.detail).toContain('not paired or not set up yet');
    });

    it('a settings file everyone can read WARNs', () => {
      const { box, env } = vmBox({ inventory: 'env-world-readable' });
      const r = runScript(box, 'preflight-vm.sh', [], env);
      expect(r.status, r.stdout).toBe(0);
      expect(rowsOf(r, 'inventory-env')[0]).toMatchObject({ result: 'WARN' });
      expect(rowsOf(r, 'inventory-env')[0]?.detail).toContain('must not be readable by everyone');
    });

    it('a running agent the worker was not told about FAILs (every browser launch would be refused); stopped, it only WARNs', () => {
      const running = vmBox({ inventory: 'worker-not-told' });
      const r = runScript(running.box, 'preflight-vm.sh', [], running.env);
      expect(r.status).toBe(1);
      expect(rowsOf(r, 'inventory-scan')[0]).toMatchObject({ result: 'FAIL' });
      expect(rowsOf(r, 'inventory-scan')[0]?.detail).toContain('the worker refuses every browser launch');
      const stopped = vmBox({ inventory: 'worker-not-told-stopped' });
      const s = runScript(stopped.box, 'preflight-vm.sh', [], stopped.env);
      expect(s.status, s.stdout).toBe(0);
      expect(rowsOf(s, 'inventory-scan')[0]).toMatchObject({ result: 'WARN' });
      expect(rowsOf(s, 'inventory-agent')[0]).toMatchObject({ result: 'WARN' });
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// preflight-host.sh

interface HostSetup {
  state?: string | null; // the VM's state in virsh list; null = not defined
  snapshots?: string[];
  memKb?: number;
  dfKb?: number;
  rebootRequired?: boolean;
}

function hostBox(s: HostSetup = {}): { box: Box; env: Record<string, string> } {
  const box = newBox();
  const vmState = s.state === undefined ? 'running' : s.state;
  const list = [' Id   Name             State', '---------------------------------', ' -    old-test-vm      shut off'];
  if (vmState !== null) list.push(vmState === 'running' ? ' 1    meta-lister-vm   running' : ` -    meta-lister-vm   ${vmState}`);
  writeFileSync(path.join(box.state, 'virsh.list'), `${list.join('\n')}\n\n`);
  writeFileSync(path.join(box.state, 'virsh.snapshots'), `${(s.snapshots ?? ['day1-working']).join('\n')}\n\n`);
  writeFileSync(path.join(box.state, 'df'), `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/nvme0n1p2 400000000 100000000 ${s.dfKb ?? 200_000_000} 25% /\n`);
  box.write('proc/meminfo', `MemTotal:       32000000 kB\nMemAvailable:   ${s.memKb ?? 20_000_000} kB\n`);
  if (s.rebootRequired) box.write('reboot-required', '*** System restart required ***\n');
  return {
    box,
    env: { META_LISTER_PROC: posix(path.join(box.dir, 'proc')), META_LISTER_REBOOT_FLAG: posix(path.join(box.dir, 'reboot-required')), META_LISTER_IMAGES_DIR: '/var/lib/libvirt/images' },
  };
}

describe('preflight-host.sh (STUB virsh/df, fake /proc)', () => {
  it('a healthy G10 host: every row PASS, exit 0, and virsh is only asked to list', () => {
    const { box, env } = hostBox();
    const r = runScript(box, 'preflight-host.sh', ['--snapshot', 'pre-release-1a2b3c4'], env);
    expect(r.status, r.stdout).toBe(0);
    expect(results(r).filter((x) => x !== 'PASS'), r.stdout).toEqual([]);
    expect(rowsOf(r, 'vm')[0]?.detail).toBe('meta-lister-vm running');
    expect(rowsOf(r, 'snapshots')[0]?.detail).toBe('day1-working');
    expect(rowsOf(r, 'snapshot-name')[0]?.detail).toBe('pre-release-1a2b3c4 is free');
    expect(r.calls.filter((c) => c.startsWith('virsh '))).toEqual(['virsh -c qemu:///system list --all', 'virsh -c qemu:///system snapshot-list meta-lister-vm --name']);
    expect(r.stdout).toMatch(/^preflight-host: 6 PASS, 0 WARN, 0 FAIL$/m);
  });

  it('FAILs on a VM that is not running, an existing snapshot name, low disk and low memory', () => {
    const { box, env } = hostBox({ state: 'shut off', memKb: 500_000, dfKb: 3_000_000 });
    const r = runScript(box, 'preflight-host.sh', ['--snapshot', 'day1-working'], env);
    expect(r.status).toBe(1);
    expect(rowsOf(r, 'vm')[0]).toEqual({ result: 'FAIL', check: 'vm', detail: "meta-lister-vm is 'shut off', not running" });
    expect(rowsOf(r, 'snapshot-name')[0]?.detail).toBe('day1-working already exists: choose another name');
    expect(rowsOf(r, 'disk')[0]?.result).toBe('FAIL');
    expect(rowsOf(r, 'memory')[0]?.result).toBe('FAIL');
  });

  it('FAILs when the VM is not defined; WARNs on no snapshot and a pending host reboot (approval C)', () => {
    const { box, env } = hostBox({ state: null, snapshots: [], rebootRequired: true, dfKb: 7_000_000 });
    const r = runScript(box, 'preflight-host.sh', [], env);
    expect(r.status).toBe(1);
    expect(rowsOf(r, 'vm')[0]?.detail).toBe('meta-lister-vm is not defined on this host');
    expect(rowsOf(r, 'snapshots')[0]?.result).toBe('WARN');
    expect(rowsOf(r, 'reboot')[0]?.detail).toContain('approval C');
    expect(rowsOf(r, 'disk')[0]?.result).toBe('WARN');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// preflight-cloudhost.sh

interface BoxSetup {
  testmarketRunning?: boolean;
  cloudImage?: string;
  backup?: 'ok' | 'corrupt' | 'no-manifest' | 'none';
  backupAgeHours?: number;
  cron?: boolean;
  pausedCrontab?: boolean;
  healthz?: boolean;
  dataKb?: number;
  availKb?: number;
  runArgs?: boolean;
  srcFor?: string;
  logs?: string;
}

function cloudhostBox(s: BoxSetup = {}): { box: Box; env: Record<string, string> } {
  const box = newBox();
  const P = 'home/meta-lister-pilot';
  box.write(`${P}/lan-ip`, '192.168.50.23\n');
  box.write(`${P}/secrets.env`, 'PILOT_ADMIN_PASSWORD=not-read-by-the-preflight\n');
  box.write(`${P}/data/tls/ca.crt`, '-----BEGIN CERTIFICATE-----\n');
  box.write(`${P}/data/cloud.sqlite`, 'pilot data\n');
  if (s.runArgs !== false) box.write(`${P}/cloud-run.args`, 'image meta-lister-pilot:6f6b6ea\n');
  if (s.srcFor) box.write(`${P}/src-${s.srcFor}/package.json`, '{}\n');
  if (s.pausedCrontab) box.write(`${P}/crontab.before-upgrade-20261113-101500`, '0 */6 * * * backup\n');
  box.write(`${P}/backup.log`, '2026-11-13T06:00:01+00:00 ok backups/20261113-060000 3 1234\n2026-11-13T06:00:01+00:00 backup backups/20261113-060000 ok\n');
  if ((s.backup ?? 'ok') !== 'none') {
    const b = `${P}/backups/20261113-060000`;
    const content = 'pilot data\n';
    box.write(`${b}/cloud.sqlite`, s.backup === 'corrupt' ? 'pilot dat4\n' : content);
    if (s.backup !== 'no-manifest') box.write(`${b}/SHA256SUMS`, `${sha256(content)}  ./cloud.sqlite\n`);
    const when = (Date.now() - (s.backupAgeHours ?? 1) * 3_600_000) / 1000;
    utimesSync(path.join(box.dir, b), when, when);
  }
  const started = '2026-11-10T08:00:00.123456789Z';
  writeFileSync(path.join(box.state, 'docker.version'), '27.3.1\n');
  writeFileSync(path.join(box.state, 'docker.inspect.meta-lister-cloud'), `${'a'.repeat(64)} true ${started} ${s.cloudImage ?? 'meta-lister-pilot:6f6b6ea'}\n`);
  writeFileSync(path.join(box.state, 'docker.inspect.meta-lister-testmarket'), `${'7'.repeat(64)} ${s.testmarketRunning === false ? 'false' : 'true'} ${started} meta-lister-pilot:6f6b6ea\n`);
  writeFileSync(path.join(box.state, 'docker.images'), '6f6b6ea\n');
  writeFileSync(
    path.join(box.state, 'docker.logs'),
    s.logs ?? '{"level":"info","msg":"migrated"}\n{"level":"info","svc":"cloud","msg":"cloud listening","port":8443,"migrations_applied":["0001_init","0002_enrollment"]}\n',
  );
  if (s.cron !== false) writeFileSync(path.join(box.state, 'crontab'), '0 */6 * * * /home/opsuser/meta-lister-pilot/backup.sh >> /home/opsuser/meta-lister-pilot/backup.log 2>&1\n');
  writeFileSync(path.join(box.state, 'curl.out'), s.healthz === false ? 'curl: (7) Failed to connect\n' : '{"ok":true}');
  writeFileSync(path.join(box.state, 'curl.rc'), s.healthz === false ? '7\n' : '0\n');
  writeFileSync(path.join(box.state, 'du'), `${s.dataKb ?? 200_000}\t${posix(path.join(box.dir, P, 'data'))}\n`);
  writeFileSync(path.join(box.state, 'df'), `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda2 400000000 100000000 ${s.availKb ?? 50_000_000} 25% /\n`);
  return { box, env: { HOME: posix(path.join(box.dir, 'home')) } };
}

describe('preflight-cloudhost.sh (STUB docker/curl/crontab/du/df)', () => {
  it('a healthy pilot cloud: every row PASS, exit 0, docker only asked to inspect, list and print logs', () => {
    const { box, env } = cloudhostBox({ srcFor: '1a2b3c4' });
    const r = runScript(box, 'preflight-cloudhost.sh', ['--release', '1a2b3c4def'], env);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(results(r).filter((x) => x !== 'PASS'), r.stdout).toEqual([]);
    expect(rowsOf(r, 'meta-lister-cloud')[0]?.detail).toBe(`id aaaaaaaaaaaa, started 2026-11-10T08:00:00.123456789Z, image meta-lister-pilot:6f6b6ea`);
    expect(rowsOf(r, 'meta-lister-testmarket')[0]?.result).toBe('PASS');
    expect(rowsOf(r, 'backup-manifest')[0]?.detail).toBe('20261113-060000 matches its SHA256SUMS');
    expect(rowsOf(r, 'backup-age')[0]?.detail).toBe('20261113-060000, 1 h old');
    expect(rowsOf(r, 'migrations')[0]?.detail).toBe('at the last start: ["0001_init","0002_enrollment"]');
    expect(rowsOf(r, 'healthz')[0]?.detail).toBe('https://192.168.50.23:8443/healthz {"ok":true}');
    expect(rowsOf(r, 'release')[0]?.detail).toBe('src-1a2b3c4 extracted');
    // The CA is used for healthz; the secrets file is only checked for presence, never printed.
    expect(r.calls.find((c) => c.startsWith('curl '))).toContain('--cacert');
    expect(r.stdout).not.toContain('not-read-by-the-preflight');
    expect(r.stdout).toMatch(/^preflight-cloudhost: \d+ PASS, 0 WARN, 0 FAIL$/m);
  });

  it('FAILs: testmarket stopped, a backup that does not match its manifest, healthz down, too little disk', () => {
    const { box, env } = cloudhostBox({ testmarketRunning: false, backup: 'corrupt', healthz: false, dataKb: 30_000_000, availKb: 40_000_000 });
    const r = runScript(box, 'preflight-cloudhost.sh', [], env);
    expect(r.status).toBe(1);
    const failed = r.rows.filter((x) => x.result === 'FAIL').map((x) => x.check).sort();
    expect(failed).toEqual(['backup-manifest', 'disk', 'healthz', 'meta-lister-testmarket']);
    expect(rowsOf(r, 'backup-manifest')[0]?.detail).toBe('20261113-060000 does NOT match its SHA256SUMS');
  });

  it('WARNs and exits 0: an old backup without a manifest, no cron, a paused crontab left behind, no cloud-run.args, no listening line', () => {
    const { box, env } = cloudhostBox({ backup: 'no-manifest', backupAgeHours: 30, cron: false, pausedCrontab: true, runArgs: false, logs: 'nothing\n' });
    const r = runScript(box, 'preflight-cloudhost.sh', [], env);
    expect(r.status, r.stdout).toBe(0);
    const warned = r.rows.filter((x) => x.result === 'WARN').map((x) => x.check).sort();
    expect(warned).toEqual(['backup-age', 'backup-manifest', 'cron', 'cron-paused', 'migrations', 'run-args']);
    expect(rowsOf(r, 'backup-age')[0]?.detail).toBe('20261113-060000 is 30 h old (backups run every 6 h)');
  });

  it('FAILs on no backup at all, a release not extracted yet, and a release the cloud already runs', () => {
    const missing = cloudhostBox({ backup: 'none' });
    const r1 = runScript(missing.box, 'preflight-cloudhost.sh', ['--release', '1a2b3c4'], missing.env);
    expect(r1.status).toBe(1);
    expect(rowsOf(r1, 'backup')[0]?.result).toBe('FAIL');
    expect(rowsOf(r1, 'release')[0]?.detail).toContain('no ');
    const same = cloudhostBox({ srcFor: '6f6b6ea' });
    const r2 = runScript(same.box, 'preflight-cloudhost.sh', ['--release', '6f6b6ea'], same.env);
    expect(r2.status).toBe(1);
    expect(rowsOf(r2, 'release').map((x) => x.detail)).toContain('the cloud already runs meta-lister-pilot:6f6b6ea');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// docs/ops/PILOT_RELEASE.md: the one checkpoint these preflights serve.

describe('docs/ops/PILOT_RELEASE.md', () => {
  const doc = readFileSync(path.join(root, 'docs/ops/PILOT_RELEASE.md'), 'utf8');
  const steps = doc.split(/^### /m).slice(1);

  it('has one approval line at the top and marks every real-host step NOT RUN', () => {
    expect(doc.match(/^\*\*Owner approval/gm)).toHaveLength(1);
    expect(doc.indexOf('**Owner approval')).toBeLessThan(200);
    expect(doc).toContain('**Status: NOT RUN.**');
    expect(steps.map((s) => s.split('\n')[0])).toEqual([
      'Step 1. A0: build and verify the release (dev PC, Claude in a clean release worktree, D91). NOT RUN',
      'Step 2. Preflights on all three machines (read-only). NOT RUN',
      'Step 3. Cloud upgrade on cloudhost. NOT RUN',
      'Step 4. Snapshot the VM (G10 host). NOT RUN',
      'Step 5. Worker install on the VM. NOT RUN',
      'Step 6. Post-checks. NOT RUN',
      'Step 7. Evidence to keep. NOT RUN',
    ]);
  });

  it('gives every changing step its undo and the scripts it uses', () => {
    for (const n of [1, 3, 4, 5]) expect(steps[n - 1], `step ${n}`).toMatch(/\*\*Undo/);
    expect(steps[2]).toContain('upgrade-cloud.sh');
    expect(steps[2]).toContain('rollback-cloud.sh');
    expect(steps[4]).toContain('install-worker.sh');
    expect(steps[4]).toContain('rollback-worker.sh');
    expect(steps[4]).toMatch(/snapshot revert[\s\S]*What it loses/);
  });

  it('carries the Cycle 1 runbook fixes and the pending markers', () => {
    expect(doc).toContain('**`admin.sh diagnose` and `admin.sh disable-account` do not exist there.**');
    expect(doc).toContain('**No version has a sign-in command.**');
    expect(doc).toContain('**`$P/backup.log`**');
    expect(doc).toContain('`gate1.probe` testmarket user');
    expect(doc).toContain('replaces Cycle 1 runbook item 7');
    expect(doc).toContain('PENDING EVIDENCE');
    expect(doc.match(/\| PENDING REHEARSAL \|/g)).toHaveLength(3);
    for (const script of SCRIPTS) expect(doc).toContain(script);
  });
});
