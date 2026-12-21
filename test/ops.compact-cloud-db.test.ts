import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * fix-cloud-freeze-planner-bloat: STUB tests for ops/pilot-linux/compact-cloud-db.sh, the "compact the cloud database
 * now" step on cloudhost. This PC has no Docker and never contacts cloudhost: stub `docker`, `curl`, `crontab`,
 * `df` and `sleep` on PATH record every call (one argument per line) and keep a small state (whether the cloud runs, the
 * crontab); `docker run` keeps the program it got on standard input. HOME is a temp folder laid out like
 * ~/meta-lister-pilot. Every result here is STUB, not a cloudhost run; testmarket only.
 */

const root = process.cwd();
const posix = (p: string) => p.split(path.sep).join('/');
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

const IMAGE = 'meta-lister-pilot:abc1234';
const LAN_IP = '192.168.50.23';
const END = '--- end of call ---';
const CRON_LINE = '0 */6 * * * /home/x/meta-lister-pilot/backup.sh >> /home/x/meta-lister-pilot/backup.log 2>&1';

const DOCKER_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
S="$STUB_STATE"
case "\${1:-}" in
  inspect)
    case "$*" in
      *'{{.State.Running}}'*meta-lister-cloud) cat "$S/cloud.running" ;;
      *'{{.Config.Image}}'*meta-lister-cloud) echo '${IMAGE}' ;;
      *) echo "stub docker: unexpected inspect: $*" >&2; exit 1 ;;
    esac ;;
  stop) echo false >"$S/cloud.running"; echo "$3" ;;
  start)
    [ -z "\${STUB_START_FAIL:-}" ] || { echo 'stub docker: start failed' >&2; exit 1; }
    echo true >"$S/cloud.running"; echo "$2" ;;
  run)
    [ "$(cat "$S/cloud.running")" = false ] || { echo 'stub docker: the cloud still runs during docker run' >&2; exit 1; }
    cat >"$S/program.mjs"
    [ -z "\${STUB_RUN_FAIL:-}" ] || { echo 'stub docker: VACUUM FULL failed' >&2; exit 1; }
    echo '[meta-lister] tables before: 935329792 bytes (largest: jobs 935264256)'
    echo '[meta-lister] VACUUM (FULL, ANALYZE) took 5123 ms; tables after: 1048576 bytes (largest: jobs 98304)' ;;
  logs) echo '{"level":"info","msg":"cloud listening","migrations_applied":[]}' ;;
  *) echo "stub docker: unexpected command: $*" >&2; exit 1 ;;
esac
`;
const CURL_STUB = `#!/usr/bin/env bash
{ echo '[curl]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
echo '{"ok":true}'
`;
const CRONTAB_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ echo '[crontab]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
case "\${1:-}" in
  -l) cat "$STUB_STATE/crontab" ;;
  -) cat >"$STUB_STATE/crontab" ;;
  *) cp "$1" "$STUB_STATE/crontab" ;;
esac
`;

const DF_STUB = `#!/usr/bin/env bash
set -euo pipefail
echo 'Filesystem     1024-blocks      Used Available Capacity Mounted on'
echo "/dev/stub        999999999   1000000 \${STUB_DF_AVAIL_KB:-50000000}      1% /"
`;

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  home: string;
  pilot: string;
  state: string;
  log: string;
}

function fixture(cloudRunning = true): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), 'meta-lister-compact-'));
  made.push(home);
  const pilot = path.join(home, 'meta-lister-pilot');
  const state = path.join(home, 'stub-state');
  const bin = path.join(home, 'stub-bin');
  for (const dir of [path.join(pilot, 'data', 'pglite', 'base'), path.join(pilot, 'data', 'tls'), state, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(pilot, 'lan-ip'), `${LAN_IP}\n`);
  writeFileSync(path.join(pilot, 'data', 'pglite', 'PG_VERSION'), '18\n');
  writeFileSync(path.join(pilot, 'data', 'pglite', 'base', '16384'), 'x'.repeat(4096));
  writeFileSync(path.join(pilot, 'data', 'tls', 'ca.crt'), 'stub ca\n');
  writeFileSync(path.join(pilot, 'data', 'lease-signing-key.json'), '{"stub":true}\n');
  writeFileSync(path.join(state, 'cloud.running'), `${cloudRunning}\n`);
  writeFileSync(path.join(state, 'crontab'), `${CRON_LINE}\n`);
  const tool = { mode: 0o755 };
  writeFileSync(path.join(bin, 'docker'), DOCKER_STUB, tool);
  writeFileSync(path.join(bin, 'curl'), CURL_STUB, tool);
  writeFileSync(path.join(bin, 'crontab'), CRONTAB_STUB, tool);
  writeFileSync(path.join(bin, 'df'), DF_STUB, tool);
  writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', tool);
  return { home, pilot, state, log: path.join(state, 'calls.log') };
}

/** ~/meta-lister-pilot as the script sees it in bash. */
function seen(f: Fixture): string {
  const r = spawnSync(bashPath(), ['-c', `cd ${quote(posix(f.pilot))} && pwd -P`], { encoding: 'utf8', timeout: 30_000 });
  const dir = (r.stdout ?? '').trim();
  if (r.status !== 0 || !dir.startsWith('/')) throw new Error(`cannot resolve ${f.pilot} in bash: ${r.stderr}`);
  return dir;
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[][];
}

function run(f: Fixture, args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}): Run {
  const env = Object.entries(opts.env ?? {})
    .map(([k, v]) => `${k}=${quote(v)} `)
    .join('');
  const script =
    // Paths as bash sees them (pwd -P): a Windows "C:/..." in PATH would split at its colon.
    `export HOME="$(cd ${quote(posix(f.home))} && pwd -P)"; ` +
    `export PATH="$(cd ${quote(posix(path.join(f.home, 'stub-bin')))} && pwd -P):$PATH"; ` +
    `export STUB_LOG=${quote(posix(f.log))} STUB_STATE=${quote(posix(f.state))}; ` +
    `${opts.stdin === undefined ? '' : `printf '%s\\n' ${quote(opts.stdin)} | `}` +
    `${env}bash ${quote(`${posix(root)}/ops/pilot-linux/compact-cloud-db.sh`)} ${args.map(quote).join(' ')}` +
    `${opts.stdin === undefined ? ' </dev/null' : ''}`;
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const raw = existsSync(f.log) ? readFileSync(f.log, 'utf8').replace(/\r\n/g, '\n') : '';
  const calls = raw
    .split(`${END}\n`)
    .filter((c) => c.trim())
    .map((c) => c.split('\n').filter((l) => l !== ''));
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${spawn}`, calls };
}

const named = (r: Run, first: string) => r.calls.filter((c) => c[0] === first);
const order = (r: Run) =>
  r.calls
    .map((c) => (c[0] === '[curl]' ? 'curl' : c[0] === '[crontab]' ? `crontab ${c[1] === '-l' || c[1] === '-' ? c[1] : '<file>'}` : c[0] === 'inspect' || c[0] === 'logs' ? '' : c[0]!))
    .filter(Boolean);
const backups = (f: Fixture) => {
  const dir = path.join(f.pilot, 'backups');
  return existsSync(dir) ? readdirSync(dir) : [];
};
const crontab = (f: Fixture) => readFileSync(path.join(f.state, 'crontab'), 'utf8').trim();
const running = (f: Fixture) => readFileSync(path.join(f.state, 'cloud.running'), 'utf8').trim();

describe('compact-cloud-db.sh (STUB, fix-cloud-freeze-planner-bloat)', () => {
  it('stops the cloud, backs up data/ with a checked manifest, runs VACUUM (FULL, ANALYZE) on data/pglite, starts the cloud', () => {
    const f = fixture();
    const r = run(f, ['--yes']);
    expect(r.status, r.stderr).toBe(0);

    // Backups paused, the cloud stopped, the compaction in a one-off container, the cloud started, the crontab back.
    expect(order(r)).toEqual(['crontab -l', 'crontab -', 'stop', 'run', 'start', 'curl', 'curl', 'crontab <file>']);
    expect(named(r, 'stop')[0]).toEqual(['stop', '-t', '30', 'meta-lister-cloud']);
    const dockerRun = named(r, 'run')[0]!;
    expect(dockerRun).toEqual(
      expect.arrayContaining(['--rm', '-i', '--network', 'none', '-v', `${seen(f)}/data:/data`, IMAGE, 'node', '--input-type=module', '-']),
    );
    expect(dockerRun).not.toContain('-p');
    const program = readFileSync(path.join(f.state, 'program.mjs'), 'utf8');
    expect(program).toContain("PGlite.create('/data/pglite')");
    expect(program).toContain("db.exec('VACUUM (FULL, ANALYZE)')");
    expect(named(r, 'start')[0]).toEqual(['start', 'meta-lister-cloud']);
    expect(running(f)).toBe('true');
    expect(crontab(f)).toBe(CRON_LINE);

    // The backup: a full copy of data/ whose SHA256SUMS lists and matches every file.
    const [backup] = backups(f);
    expect(backup).toMatch(/^pre-compact-\d{8}-\d{6}$/);
    const dir = path.join(f.pilot, 'backups', backup!);
    expect(readFileSync(path.join(dir, 'pglite', 'base', '16384'), 'utf8')).toBe('x'.repeat(4096));
    const sums = readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8');
    for (const file of ['./pglite/PG_VERSION', './pglite/base/16384', './tls/ca.crt', './lease-signing-key.json']) expect(sums).toContain(file);

    expect(r.stdout).toContain('[meta-lister] stopping meta-lister-cloud');
    expect(r.stdout).toContain(`[meta-lister] backup backups/${backup}`);
    expect(r.stdout).toContain('[meta-lister] tables before: 935329792 bytes');
    expect(r.stdout).toContain('tables after: 1048576 bytes');
    expect(r.stdout).toContain('[meta-lister] cloud: {"ok":true}');
    expect(r.stdout).toMatch(/\[meta-lister\] compacted: data\/pglite \d+ KB -> \d+ KB; the backup backups\/pre-compact-/);
    expect(readFileSync(path.join(f.pilot, 'upgrade-history.log'), 'utf8')).toMatch(/ compact pre-compact-\S+ image=meta-lister-pilot:abc1234 .*result=ok\n$/);
  });

  it('dates the backup folder now, so backup.sh keeps it 7 days however old data/ is', () => {
    const f = fixture();
    // cp -a data/. copies data/'s own times onto the backup folder; backup.sh removes folders older than 7 days.
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    utimesSync(path.join(f.pilot, 'data'), old, old);
    const r = run(f, ['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const [backup] = backups(f);
    const age = Date.now() - statSync(path.join(f.pilot, 'backups', backup!)).mtimeMs;
    expect(age).toBeLessThan(24 * 3600 * 1000);
  });

  it('asks to type COMPACT, and changes nothing without it', () => {
    const f = fixture();
    const no = run(f, [], { stdin: 'yes' });
    expect(no.status).toBe(2);
    expect(no.stderr).toContain('not confirmed');
    expect(named(no, 'stop')).toEqual([]);
    expect(backups(f)).toEqual([]);
    expect(running(f)).toBe('true');

    const yes = run(fixture(), [], { stdin: 'COMPACT' });
    expect(yes.status, yes.stderr).toBe(0);
    expect(yes.stdout).toContain('Type COMPACT');
  });

  it('refuses when the cloud is not running or the data folder is missing, before changing anything', () => {
    const stopped = fixture(false);
    const r = run(stopped, ['--yes']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('meta-lister-cloud is not running');
    expect(named(r, 'stop')).toEqual([]);

    const empty = fixture();
    rmSync(path.join(empty.pilot, 'data', 'pglite'), { recursive: true });
    const r2 = run(empty, ['--yes']);
    expect(r2.status).toBe(2);
    expect(r2.stderr).toContain('data/pglite/PG_VERSION is missing');
    expect(r2.calls).toEqual([]);

    const full = fixture();
    const r3 = run(full, ['--yes'], { env: { STUB_DF_AVAIL_KB: '1000' } });
    expect(r3.status).toBe(2);
    expect(r3.stderr).toContain('not enough free disk');
    expect(named(r3, 'stop')).toEqual([]);
  });

  it('a failed VACUUM FULL starts the cloud again and keeps the backup, naming how to put it back', () => {
    const f = fixture();
    const r = run(f, ['--yes'], { env: { STUB_RUN_FAIL: '1' } });
    expect(r.status).toBe(1);
    expect(running(f)).toBe('true');
    expect(crontab(f)).toBe(CRON_LINE);
    const [backup] = backups(f);
    expect(backup).toMatch(/^pre-compact-/);
    expect(r.stderr).toContain('VACUUM (FULL, ANALYZE) failed');
    expect(r.stderr).toContain(`restore.sh --real --from ${seen(f)}/backups/${backup}`);
    expect(r.stderr).toContain('the cloud runs again');
    expect(readFileSync(path.join(f.pilot, 'upgrade-history.log'), 'utf8')).toMatch(/result=failed/);
  });

  it('says so when the cloud does not start again', () => {
    const f = fixture();
    const r = run(f, ['--yes'], { env: { STUB_START_FAIL: '1' } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('did not start again: docker start meta-lister-cloud, then docker logs meta-lister-cloud');
    expect(crontab(f)).toBe(CRON_LINE);
  });

  it('--help prints the usage; an unknown argument is refused', () => {
    const f = fixture();
    const help = run(f, ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: bash compact-cloud-db.sh [--yes]');
    const odd = run(f, ['--now']);
    expect(odd.status).toBe(2);
    expect(odd.calls).toEqual([]);
  });
});
