import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Issue #451: the cloudhost backups live on the second disk, and nothing that writes a backup may start without it.
 * Issue #516 (PostgreSQL cutover B1): when cloud_postgres_settings (ops/pilot-linux/cloud-db.sh) finds DATABASE_URL,
 * backup.sh never stops the cloud, copies data/ without pglite*, then runs pg-backup.sh; on PGlite it does what it did.
 * Runs the real scripts with bash on temp folders: ops/cloudhost/host-scripts/backup.sh, ops/pilot-linux/backup-drive.sh
 * (through backup.sh and cloud-lib.sh), cloud-db.sh, pg-backup.sh and prune-backups.sh. docker, mountpoint, findmnt and
 * flock are stubs on PATH (this PC has none of them; the PostgreSQL tests use the #465 stubs in test/fixtures/ops-pg/);
 * every result here is STUB, not a cloudhost run.
 */

const root = process.cwd();
const UUID = '00000000-0000-4000-8000-0000000000d1';
const STUBS_465 = path.join(root, 'test', 'fixtures', 'ops-pg');
const PG_PASSWORD = 'pgPw516Kd9Lm2Qx7Zr1Vb8Nc3';
const PG_URL = `postgres://metalister:${PG_PASSWORD}@meta-lister-postgres:5432/metalister`;
/** cloud_postgres_settings' read-only look at the cloud container's environment. */
const INSPECT_ENV = 'docker inspect -f {{range .Config.Env}}{{println .}}{{end}} meta-lister-cloud';
const DUMP_CALL = 'docker exec meta-lister-postgres pg_dump -Fc --lock-wait-timeout=60s -U metalister -d metalister';
/** A docker call that would stop, start, remove, restart or replace a container. */
const changesAContainer = (line: string) => /^docker (stop|start|restart|rm|kill|run|update|pause)\b/.test(line);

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
const posix = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p);
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

type Host = { home: string; pilot: string; disk: string; target: string; bin: string; calls: string; state?: string };
/** Where a PostgreSQL cloud has DATABASE_URL (cloud_postgres_settings looks at all three). */
type PgPlace = 'cloud.env' | 'cloud-run.args' | 'container';

const STUBS: Record<string, string> = {
  docker: '#!/usr/bin/env bash\necho "docker $*" >>"$STUB_CALLS"\nexit 0\n',
  mountpoint: '#!/usr/bin/env bash\necho "mountpoint $*" >>"$STUB_CALLS"\n[ "${STUB_MOUNTED:-1}" = 1 ]\n',
  findmnt: `#!/usr/bin/env bash\necho "\${STUB_UUID:-${UUID}}"\n`,
  flock: '#!/usr/bin/env bash\nexit 0\n',
};

/**
 * #516 stubs over the #465 ones (test/fixtures/ops-pg/), for the PostgreSQL tests:
 * - docker: the cloud container's environment for cloud_postgres_settings ($STUB_STATE/cloud-env; "No such object"
 *   without it), everything else to the #465 stub docker (which refuses stop, start and anything it does not know).
 * - flock: logs the call; with STUB_FLOCK_BUSY_FROM=<n> the n-th flock and later find the lock taken (another backup
 *   took it between backup.sh and its pg-backup.sh).
 */
const PG_STUBS: Record<string, string> = {
  docker: [
    '#!/usr/bin/env bash',
    `if [ "\${1:-}" = inspect ] && [ "\${2:-}" = -f ] && [[ "\${3:-}" == *'.Config.Env'* ]]; then`,
    '  printf \'docker %s\\n\' "$*" >>"$STUB_CALLS"',
    '  [ -f "$STUB_STATE/cloud-env" ] || { echo "Error: No such object: ${4:-}" >&2; exit 1; }',
    '  cat "$STUB_STATE/cloud-env"',
    '  exit 0',
    'fi',
    'exec "$(dirname "$0")/docker-465" "$@"',
    '',
  ].join('\n'),
  flock: [
    '#!/usr/bin/env bash',
    'echo "flock $*" >>"$STUB_CALLS"',
    'n=$(( $(cat "$STUB_STATE/flock-count" 2>/dev/null || echo 0) + 1 ))',
    'echo "$n" >"$STUB_STATE/flock-count"',
    '[ -z "${STUB_FLOCK_BUSY_FROM:-}" ] || [ "$n" -lt "$STUB_FLOCK_BUSY_FROM" ]',
    '',
  ].join('\n'),
};

/**
 * ~/meta-lister-pilot as cloudhost has it after the move: data/, backup.sh with backup-drive.sh, cloud-db.sh (#516) and
 * prune-backups.sh beside it, backup-drive naming the "disk" (a temp folder), and backups/ a link into it (a junction on
 * Windows). With `pg`, as after the cutover (POSTGRES_CUTOVER.md step g): DATABASE_URL in that place, pg-backup.sh
 * beside backup.sh, data/pglite.pre-cutover-<time> beside data/pglite, the live PostgreSQL container running, and the
 * #465 stubs on PATH.
 */
function host(opts: { link?: boolean; conf?: boolean; cloudDb?: boolean; pg?: PgPlace } = {}): Host {
  const base = mkdtempSync(path.join(tmpdir(), 'backup-drive-'));
  temps.push(base);
  const home = path.join(base, 'home');
  const pilot = path.join(home, 'meta-lister-pilot');
  const disk = path.join(base, 'disk');
  const target = path.join(disk, 'meta-lister', 'backups');
  const bin = path.join(base, 'bin');
  for (const d of [path.join(pilot, 'data', 'pglite', 'base'), path.join(pilot, 'data', 'tls'), target, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(pilot, 'data', 'pglite', 'PG_VERSION'), '17\n');
  writeFileSync(path.join(pilot, 'data', 'pglite', 'base', '16384'), 'stub table pages\n'.repeat(500));
  writeFileSync(path.join(pilot, 'data', 'lease-signing-key.json'), '{"privateKeyPem":"stub"}\n');
  writeFileSync(path.join(pilot, 'data', 'tls', 'ca.crt'), 'stub ca\n');
  copyFileSync(path.join(root, 'ops', 'cloudhost', 'host-scripts', 'backup.sh'), path.join(pilot, 'backup.sh'));
  copyFileSync(path.join(root, 'ops', 'pilot-linux', 'backup-drive.sh'), path.join(pilot, 'backup-drive.sh'));
  copyFileSync(path.join(root, 'ops', 'pilot-linux', 'prune-backups.sh'), path.join(pilot, 'prune-backups.sh'));
  if (opts.cloudDb !== false) copyFileSync(path.join(root, 'ops', 'pilot-linux', 'cloud-db.sh'), path.join(pilot, 'cloud-db.sh'));
  if (opts.link !== false) symlinkSync(target, path.join(pilot, 'backups'), 'junction');
  else mkdirSync(path.join(pilot, 'backups'));
  const calls = path.join(base, 'calls.log');
  writeFileSync(calls, '');
  let state: string | undefined;
  if (opts.pg) {
    state = path.join(base, 'state');
    for (const name of readdirSync(STUBS_465)) {
      copyFileSync(path.join(STUBS_465, name), path.join(bin, name === 'docker' ? 'docker-465' : name));
      chmodSync(path.join(bin, name === 'docker' ? 'docker-465' : name), 0o755);
    }
    for (const [name, body] of Object.entries(PG_STUBS)) writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    const live = path.join(state, 'containers', 'meta-lister-postgres');
    mkdirSync(live, { recursive: true });
    mkdirSync(path.join(state, 'networks'));
    for (const [f, v] of Object.entries({ running: 'true\n', id: 'id-meta-lister-postgres\n', ports: '', nets: 'ml-net \n', image: 'postgres:18.6\n' })) writeFileSync(path.join(live, f), v);
    writeFileSync(path.join(state, 'archive'), 'public.accounts 2\npublic.schema_migrations 5\npublic.vehicle_photos 4\n');
    copyFileSync(path.join(root, 'ops', 'pilot-linux', 'pg-backup.sh'), path.join(pilot, 'pg-backup.sh'));
    // After the cutover: the PGlite database renamed aside (step g), and the files the cloud still keeps in data/.
    const aside = path.join(pilot, 'data', 'pglite.pre-cutover-20261214-030000');
    mkdirSync(path.join(aside, 'base'), { recursive: true });
    writeFileSync(path.join(aside, 'PG_VERSION'), '17\n');
    writeFileSync(path.join(aside, 'base', '16384'), 'stub table pages\n'.repeat(500));
    mkdirSync(path.join(pilot, 'data', 'model-credentials'));
    writeFileSync(path.join(pilot, 'data', 'model-credentials', 'openai.json'), '{"key":"stub"}\n');
    writeFileSync(path.join(pilot, 'data', 'ghl-token.key'), 'stub ghl key\n');
    writeFileSync(path.join(pilot, 'data', '.cloud-note'), 'a dot file\n');
    if (opts.pg === 'cloud.env') writeFileSync(path.join(pilot, 'cloud.env'), `CLOUD_HOST=0.0.0.0\nDATABASE_URL=${PG_URL}\n`);
    if (opts.pg === 'cloud-run.args') writeFileSync(path.join(pilot, 'cloud-run.args'), `arg --network\narg ml-net\narg -e\narg DATABASE_URL=${PG_URL}\nimage meta-lister-cloud:abc1234\ncmd node\n`);
    if (opts.pg === 'container') writeFileSync(path.join(state, 'cloud-env'), `PATH=/usr/local/bin\nDATABASE_URL=${PG_URL}\n`);
  } else {
    for (const [name, body] of Object.entries(STUBS)) writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  const h = { home, pilot, disk, target, bin, calls, state };
  if (opts.conf !== false) bash(h, `l="$HOME/meta-lister-pilot/backups"; if [ -L "$l" ]; then m="$(dirname "$(dirname "$(readlink -f "$l")")")"; else m="$(readlink -f ${quote(posix(disk))})"; fi; printf '%s %s\\n' "$m" ${UUID} >"$HOME/meta-lister-pilot/backup-drive"`);
  return h;
}

function bash(h: Host, script: string, env: Record<string, string> = {}) {
  const preamble = [
    `export HOME="$(cd ${quote(posix(h.home))} && pwd -P)"`,
    `export PATH="$(cd ${quote(posix(h.bin))} && pwd -P):$PATH"`,
    `export STUB_CALLS=${quote(posix(h.calls))}`,
    ...(h.state ? [`export STUB_STATE=${quote(posix(h.state))}`] : []),
  ].join('\n');
  const r = spawnSync(bashPath(), ['-c', `${preamble}\n${script}`], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env, TZ: 'UTC' },
  });
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}${spawn}` };
}
const backup = (h: Host, env: Record<string, string> = {}) => bash(h, 'bash "$HOME/meta-lister-pilot/backup.sh" </dev/null', { MIN_FREE_GB: '0', ...env });
const callLines = (h: Host) => readFileSync(h.calls, 'utf8').split('\n').filter((l) => l !== '');
const dockerCalls = (h: Host) => callLines(h).filter((l) => l.startsWith('docker '));
const status = (h: Host) => JSON.parse(readFileSync(path.join(h.pilot, 'status', 'backup.json'), 'utf8')) as Record<string, unknown>;
const backupsOnDisk = (h: Host) => readdirSync(h.target).filter((n) => !n.startsWith('.'));
/** The 6-hourly folders backup.sh names YYYYMMDD-HHMMSS, and pg-backup.sh's pg-YYYYMMDD-HHMMSS. */
const timeFolders = (h: Host) => readdirSync(h.target).filter((n) => /^\d{8}-\d{6}$/.test(n)).sort();
const pgFolders = (h: Host) => readdirSync(h.target).filter((n) => /^pg-\d{8}-\d{6}$/.test(n)).sort();
/** Every file under a folder, as relative paths with forward slashes, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...filesUnder(path.join(dir, e.name), `${prefix}${e.name}/`));
    else out.push(`${prefix}${e.name}`);
  }
  return out.sort();
}
const bytesOf = (dir: string) => filesUnder(dir).filter((f) => f !== 'SHA256SUMS').reduce((s, f) => s + statSync(path.join(dir, f)).size, 0);
/** The line restore.sh and scan.sh take for a complete PGlite backup ("<date> backup backups/<YYYYmmdd-HHMMSS> ok"). */
const RESTORABLE_LINE = / backup backups\/\d{8}-\d{6} ok$/m;
/** Real flock (util-linux, Linux CI); Git Bash on Windows has none. */
const REAL_FLOCK = (() => {
  try {
    return spawnSync(bashPath(), ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();
// Each PostgreSQL test runs backup.sh and pg-backup.sh under Git Bash with stub tools: a few seconds alone, slower in the suite.
const SCRIPT_TESTS = { timeout: 180_000 };

describe('backup.sh with the backup disk (STUB: docker, mountpoint, findmnt, flock)', () => {
  it('copies data/ to the backup disk, checks it there, and logs ok only after the check; the cloud stops only for the SSD copy', () => {
    const h = host();
    const r = backup(h);
    expect(r.status, r.out).toBe(0);
    // #516: first the read-only look that tells PGlite from PostgreSQL (cloud_postgres_settings), then the short stop.
    expect(dockerCalls(h)).toEqual([INSPECT_ENV, 'docker stop -t 30 meta-lister-cloud', 'docker start meta-lister-cloud']);
    const names = backupsOnDisk(h);
    expect(names).toHaveLength(1);
    const b = path.join(h.target, names[0]!);
    expect(readFileSync(path.join(b, 'pglite', 'PG_VERSION'), 'utf8')).toBe('17\n');
    const manifest = readFileSync(path.join(b, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(manifest).toHaveLength(4);
    expect(bash(h, `cd ${quote(posix(b))} && sha256sum -c --strict --quiet SHA256SUMS`).status).toBe(0);
    expect(r.out).toMatch(new RegExp(`backup backups/${names[0]} ok`));
    expect(status(h)).toMatchObject({ result: 'ok', backup: `backups/${names[0]}` });
    expect(readdirSync(path.join(h.pilot, 'staging'))).toEqual([]);
    expect(readdirSync(h.target).filter((n) => n.startsWith('.incoming-'))).toEqual([]);
  });

  it('#516 regression: on PGlite (no DATABASE_URL anywhere) the same steps and output as before, and pg-backup.sh is not run', () => {
    const h = host();
    // Beside it as after B1's install, and files cp -a data/. has always copied: a dot file, another top-level file.
    writeFileSync(path.join(h.pilot, 'pg-backup.sh'), 'echo ran >"$HOME/pg-backup-ran"\n');
    writeFileSync(path.join(h.pilot, 'data', '.cloud-note'), 'a dot file\n');
    writeFileSync(path.join(h.pilot, 'data', 'ghl-token.key'), 'stub ghl key\n');
    writeFileSync(path.join(h.pilot, 'cloud.env'), 'CLOUD_HOST=0.0.0.0\nDATABASE_URL=\n');
    const r = backup(h);
    expect(r.status, r.out).toBe(0);

    // The steps: the cloud stopped for the SSD copy and started again; any other docker call is the read-only look.
    const calls = dockerCalls(h);
    expect(calls.filter(changesAContainer)).toEqual(['docker stop -t 30 meta-lister-cloud', 'docker start meta-lister-cloud']);
    expect(calls.filter((l) => !changesAContainer(l)).every((l) => l === INSPECT_ENV), calls.join('\n')).toBe(true);
    expect(existsSync(path.join(h.home, 'pg-backup-ran'))).toBe(false);

    // The backup: all of data/, pglite included, with its manifest, checked on the disk.
    const names = backupsOnDisk(h);
    expect(names).toHaveLength(1);
    const name = names[0]!;
    expect(name).toMatch(/^\d{8}-\d{6}$/);
    const b = path.join(h.target, name);
    expect(filesUnder(b)).toEqual(['.cloud-note', 'SHA256SUMS', 'ghl-token.key', 'lease-signing-key.json', 'pglite/PG_VERSION', 'pglite/base/16384', 'tls/ca.crt']);
    expect(readFileSync(path.join(b, 'SHA256SUMS'), 'utf8').trim().split('\n')).toHaveLength(6);
    expect(bash(h, `cd ${quote(posix(b))} && sha256sum -c --strict --quiet SHA256SUMS`).status).toBe(0);

    // The output: exactly the two lines it has always written, the first the one restore.sh and scan.sh look for.
    const bytes = bytesOf(b);
    const lines = r.out.trimEnd().split('\n');
    expect(lines, r.out).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^\\S+ backup backups/${name} ok$`));
    expect(lines[1]).toMatch(new RegExp(`^\\S+ cloud stopped \\d+s; 6 files, ${bytes} bytes on the backup disk, SHA256SUMS checked; \\d+ GB free there$`));

    // The status the readiness report reads: the same shape and values.
    const s = status(h);
    expect(Object.keys(s)).toEqual(['result', 'backup', 'started_at', 'finished_at', 'cloud_stopped_seconds', 'bytes', 'backup_disk_free_kb', 'detail']);
    expect(s).toMatchObject({ result: 'ok', backup: `backups/${name}`, bytes, detail: 'checked against SHA256SUMS on the backup disk' });
    expect(typeof s['cloud_stopped_seconds']).toBe('number');
    expect(readdirSync(path.join(h.pilot, 'staging'))).toEqual([]);
  });

  it('#516: refuses (exit 2, nothing stopped or copied) when cloud-db.sh is not installed beside it: it cannot tell PGlite from PostgreSQL', () => {
    const h = host({ cloudDb: false });
    const r = backup(h);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('cloud-db.sh is missing');
    expect(dockerCalls(h)).toEqual([]);
    expect(backupsOnDisk(h)).toEqual([]);
    expect(status(h)).toMatchObject({ result: 'refused' });
  });

  it('refuses without stopping the cloud when the backup disk is not mounted', () => {
    const h = host();
    const r = backup(h, { STUB_MOUNTED: '0' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('the backup disk is not mounted');
    expect(dockerCalls(h)).toEqual([]);
    expect(backupsOnDisk(h)).toEqual([]);
    expect(status(h)).toMatchObject({ result: 'refused' });
  });

  it('refuses when another filesystem is mounted there', () => {
    const h = host();
    const r = backup(h, { STUB_UUID: '00000000-0000-0000-0000-000000000000' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('not the backup disk');
    expect(dockerCalls(h)).toEqual([]);
  });

  it('writes a readable status file when the reason contains quotes, backslashes or a tab', () => {
    const h = host();
    const r = backup(h, { STUB_UUID: 'odd"uuid\\x\tend' });
    expect(r.status, r.out).toBe(2);
    expect(status(h)).toMatchObject({ result: 'refused' });
    expect(String(status(h).detail)).toContain('odd"uuid\\x\tend');
  });

  it('refuses when backups/ is a plain folder on the SSD instead of the link to the disk', () => {
    const h = host({ link: false });
    const r = backup(h);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('is not the link to the backup disk');
    expect(dockerCalls(h)).toEqual([]);
    expect(readdirSync(path.join(h.pilot, 'backups'))).toEqual([]);
  });

  it('refuses when the backup disk has less free space than one copy plus MIN_FREE_GB', () => {
    const h = host();
    const r = backup(h, { MIN_FREE_GB: '999999999' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('not enough free space on the backup disk');
    // Only the read-only look at the cloud's settings (#516), which the space needed depends on; nothing stopped.
    expect(dockerCalls(h)).toEqual([INSPECT_ENV]);
  });

  it('without a configured backup disk it keeps backups beside data/ as before', () => {
    const h = host({ conf: false, link: false });
    const r = backup(h);
    expect(r.status, r.out).toBe(0);
    expect(readdirSync(path.join(h.pilot, 'backups')).filter((n) => !n.startsWith('.'))).toHaveLength(1);
  });
});

describe('backup.sh on PostgreSQL (#516, cutover B1; STUB: docker, mountpoint, findmnt, flock, pgrep, sync)', SCRIPT_TESTS, () => {
  /** The data/ files a PostgreSQL cloud keeps (host({ pg })): everything but data/pglite and data/pglite.pre-cutover-*. */
  const FILES = ['.cloud-note', 'SHA256SUMS', 'ghl-token.key', 'lease-signing-key.json', 'model-credentials/openai.json', 'tls/ca.crt'];

  it('DATABASE_URL in cloud.env: never stops the cloud, copies data/ without pglite* with SHA256SUMS, then runs pg-backup.sh', () => {
    const h = host({ pg: 'cloud.env' });
    const r = backup(h);
    expect(r.status, r.out).toBe(0);

    // Nothing stopped, started or replaced; it looked at the cloud's settings, and pg-backup.sh dumped the database.
    const calls = dockerCalls(h);
    expect(calls.filter(changesAContainer), calls.join('\n')).toEqual([]);
    expect(calls).toContain(INSPECT_ENV);
    expect(calls).toContain(DUMP_CALL);

    // The files of data/, without pglite*, checked against SHA256SUMS on the backup disk.
    const names = timeFolders(h);
    expect(names).toHaveLength(1);
    const b = path.join(h.target, names[0]!);
    expect(filesUnder(b)).toEqual(FILES);
    expect(readFileSync(path.join(b, 'SHA256SUMS'), 'utf8').trim().split('\n')).toHaveLength(FILES.length - 1);
    expect(readFileSync(path.join(b, 'SHA256SUMS'), 'utf8')).not.toContain('pglite');
    expect(bash(h, `cd ${quote(posix(b))} && sha256sum -c --strict --quiet SHA256SUMS`).status).toBe(0);
    // data/ itself is untouched: the renamed PGlite database is still there.
    expect(existsSync(path.join(h.pilot, 'data', 'pglite.pre-cutover-20261214-030000', 'PG_VERSION'))).toBe(true);

    // Then the database: pg-backup.sh's folder, after the files were checked.
    const pg = pgFolders(h);
    expect(pg).toHaveLength(1);
    expect(filesUnder(path.join(h.target, pg[0]!))).toEqual(['INFO', 'SHA256SUMS', `${pg[0]}.dump`]);
    const filesLine = r.stdout.search(new RegExp(`^\\S+ files backup backups/${names[0]} checked: `, 'm'));
    const dumpLine = r.stdout.search(new RegExp(`^\\S+ backup backups/${pg[0]} ok$`, 'm'));
    expect(filesLine, r.out).toBeGreaterThanOrEqual(0);
    expect(dumpLine, r.out).toBeGreaterThan(filesLine);
    expect(r.stdout).toContain(`files backup backups/${names[0]} checked: data/ without pglite*, 5 files, ${bytesOf(b)} bytes, SHA256SUMS checked on the backup disk; the cloud was not stopped (it runs on PostgreSQL:`);
    // Never the line restore.sh and scan.sh take for a PGlite backup: this folder has no pglite/ to restore.
    expect(r.stdout).not.toMatch(RESTORABLE_LINE);

    // The status the readiness report reads is pg-backup.sh's: ok, the dump, the cloud never stopped.
    expect(status(h)).toMatchObject({ result: 'ok', backup: `backups/${pg[0]}`, cloud_stopped_seconds: 0 });
    expect(readdirSync(path.join(h.pilot, 'staging'))).toEqual([]);
    expect(readdirSync(h.target).filter((n) => n.startsWith('.incoming-'))).toEqual([]);

    // The database address holds the role's password: never in the log, the status or the backup.
    expect(r.out).not.toContain(PG_PASSWORD);
    expect(readFileSync(path.join(h.pilot, 'status', 'backup.json'), 'utf8')).not.toContain(PG_PASSWORD);
    for (const f of filesUnder(b)) expect(readFileSync(path.join(b, f), 'utf8'), f).not.toContain(PG_PASSWORD);
  });

  for (const place of ['cloud-run.args', 'container'] as const) {
    it(`finds PostgreSQL from ${place === 'container' ? "the cloud container's environment" : place} too: no stop, no pglite*, pg-backup.sh runs`, () => {
      const h = host({ pg: place });
      const r = backup(h);
      expect(r.status, r.out).toBe(0);
      expect(dockerCalls(h).filter(changesAContainer)).toEqual([]);
      expect(dockerCalls(h)).toContain(DUMP_CALL);
      expect(filesUnder(path.join(h.target, timeFolders(h)[0]!))).toEqual(FILES);
      expect(pgFolders(h)).toHaveLength(1);
      expect(r.out).not.toContain(PG_PASSWORD);
    });
  }

  it('refuses (exit 2) without the backup disk before it looks at the cloud: nothing copied, pg-backup.sh not run', () => {
    const h = host({ pg: 'cloud.env' });
    const r = backup(h, { STUB_MOUNTED: '0' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('the backup disk is not mounted');
    expect(dockerCalls(h)).toEqual([]);
    expect(callLines(h).filter((l) => l.startsWith('flock '))).toEqual(['flock -n 9']);
    expect(readdirSync(h.target)).toEqual([]);
    expect(status(h)).toMatchObject({ result: 'refused' });
  });

  it('refuses (exit 2, nothing copied) when pg-backup.sh is not installed beside it: the database would not be backed up', () => {
    const h = host({ pg: 'cloud.env' });
    rmSync(path.join(h.pilot, 'pg-backup.sh'));
    const r = backup(h);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('pg-backup.sh is missing');
    expect(r.out).toContain('meta-lister-pilot/cloud.env');
    expect(r.out).not.toContain(PG_PASSWORD);
    expect(dockerCalls(h)).toEqual([INSPECT_ENV]);
    expect(readdirSync(h.target)).toEqual([]);
    expect(status(h)).toMatchObject({ result: 'refused' });
  });

  it('a failed pg_dump fails the run (exit 1): pg-backup.sh\'s "failed" status stays, the files backup is kept, the cloud never stopped', () => {
    const h = host({ pg: 'cloud.env' });
    const r = backup(h, { STUB_DUMP_FAIL: '1' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('pg_dump failed');
    expect(r.out).toMatch(/backup FAILED: pg-backup\.sh failed \(exit 1\)/);
    expect(dockerCalls(h).filter(changesAContainer)).toEqual([]);
    expect(timeFolders(h)).toHaveLength(1);
    expect(pgFolders(h)).toEqual([]);
    const s = status(h);
    expect(s).toMatchObject({ result: 'failed', cloud_stopped_seconds: 0 });
    expect(String(s['detail'])).toContain('pg_dump failed');
  });

  it('when another backup takes backup.lock before pg-backup.sh does, backup.sh writes the "refused" status itself (exit 2)', () => {
    const h = host({ pg: 'cloud.env' });
    const r = backup(h, { STUB_FLOCK_BUSY_FROM: '2' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('another backup is still running');
    expect(r.out).toMatch(/backup REFUSED: pg-backup\.sh refused \(exit 2\)/);
    expect(callLines(h).filter((l) => l.startsWith('flock '))).toEqual(['flock -n 9', 'flock -n 9']);
    expect(dockerCalls(h).filter((l) => changesAContainer(l) || l.includes(' pg_dump '))).toEqual([]);
    expect(timeFolders(h)).toHaveLength(1);
    const s = status(h);
    expect(s).toMatchObject({ result: 'refused', backup: `backups/${timeFolders(h)[0]}`, cloud_stopped_seconds: 0 });
    expect(String(s['detail'])).toContain('pg-backup.sh refused (exit 2) before it wrote its status');
  });

  it('closes its backup.lock descriptor before it starts pg-backup.sh (pg-backup.sh takes the same lock; every platform)', () => {
    const text = readFileSync(path.join(root, 'ops', 'cloudhost', 'host-scripts', 'backup.sh'), 'utf8');
    const take = text.indexOf('exec 9>"$P/backup.lock"');
    const release = text.search(/^exec 9>&-$/m);
    const run = text.indexOf('bash "$P/pg-backup.sh"');
    expect(take).toBeGreaterThan(0);
    expect(release).toBeGreaterThan(take);
    expect(run).toBeGreaterThan(release);
  });

  it.skipIf(!REAL_FLOCK)('lets go of backup.lock before pg-backup.sh takes it (real flock, Linux only)', () => {
    const h = host({ pg: 'cloud.env' });
    rmSync(path.join(h.bin, 'flock'));
    const r = backup(h);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('another backup is still running');
    expect(pgFolders(h)).toHaveLength(1);
  });
});

describe('cloud-lib.sh require_backup_disk (used by upgrade-cloud.sh and compact-cloud-db.sh before anything stops)', () => {
  const lib = posix(path.join(root, 'ops', 'pilot-linux', 'cloud-lib.sh'));
  const check = (h: Host, env: Record<string, string> = {}) => bash(h, `source ${quote(lib)}; require_backup_disk 1024; echo PASSED`, env);

  it('passes with the disk mounted and linked', () => {
    const r = check(host());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('PASSED');
  });

  it('refuses (exit 2) when the disk is missing', () => {
    const r = check(host(), { STUB_MOUNTED: '0' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('the backup disk is not mounted');
    expect(r.out).toContain('nothing was stopped or changed');
  });

  it('upgrade-cloud.sh and compact-cloud-db.sh check the disk before their first docker stop', () => {
    for (const script of ['upgrade-cloud.sh', 'compact-cloud-db.sh']) {
      const text = readFileSync(path.join(root, 'ops', 'pilot-linux', script), 'utf8');
      const check = text.indexOf('require_backup_disk ');
      expect(check, script).toBeGreaterThan(0);
      const stop = text.search(/^\s*docker stop /m);
      expect(stop, script).toBeGreaterThan(0);
      expect(check, script).toBeLessThan(stop);
    }
  });
});

describe('prune-backups.sh retention numbers (KEEP_*)', () => {
  const DAY = 86_400;
  const NOW = Date.UTC(2026, 11, 12, 6, 30, 0) / 1000;
  function folder(names: Record<string, number>): string {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'prune-keep-')), 'backups');
    temps.push(path.dirname(dir));
    mkdirSync(dir);
    for (const [name, ageDays] of Object.entries(names)) {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, 'PG_VERSION'), '17\n');
      utimesSync(path.join(dir, name), NOW - ageDays * DAY, NOW - ageDays * DAY);
    }
    return dir;
  }
  const prune = (dir: string, env: Record<string, string>) => spawnSync(bashPath(), [path.join(root, 'ops', 'pilot-linux', 'prune-backups.sh'), dir], {
    cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env, NOW: String(NOW), TZ: 'UTC' },
  });

  it('keeps a 9-day-old pre-upgrade backup and a 6-day-old midnight backup with the backup disk numbers', () => {
    const names = {
      '20261206-000001': 6, '20261210-000001': 2, '20261211-000001': 1, '20261211-060001': 1, '20261211-120001': 1,
      '20261211-180001': 0, '20261212-000001': 0, '20261212-060001': 0, 'pre-upgrade-20261203-000000-a-to-b': 9,
    };
    const dir = folder(names);
    const r = prune(dir, { KEEP_SIX_HOURLY_HOURS: '24', KEEP_MIDNIGHT_DAYS: '7', KEEP_OTHER_DAYS: '10' });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(Object.keys(names).filter((n) => n !== '20261211-060001').sort());
  });

  it('refuses a number that is not whole', () => {
    const r = prune(folder({ x: 1 }), { KEEP_OTHER_DAYS: 'ten' });
    expect(r.status).toBe(2);
  });
});
