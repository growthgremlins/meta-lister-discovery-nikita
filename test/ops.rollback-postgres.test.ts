import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';

/**
 * Issues #465 and #517: rollback-cloud.sh with PostgreSQL. #517 (cutover B2) rolls an upgrade back on PostgreSQL (tested end
 * to end in test/ops.cloud-upgrade.test.ts); this file keeps the refusals of every setup it cannot handle safely. Before
 * #517 the rollback swapped PGlite data folders only, so with the cloud configured for
 * PostgreSQL (DATABASE_URL in cloud.env, in cloud-run.args or in the cloud container) it must refuse (exit 2) before
 * anything changes and point at docs/ops/POSTGRES_BACKUPS.md. On the PGlite path a failed start of the old image says
 * the cloud's exit code and what it means (4: another cloud holds the data folder or the database lock 7314002; 5: the
 * lock was lost; #459, PR #461). The helpers are ops/pilot-linux/cloud-db.sh.
 * Runs the real scripts with bash on a temp HOME laid out like cloudhost's ~/meta-lister-pilot after an upgrade; docker,
 * crontab, df and sleep are stubs on PATH. Every result here is STUB, not a cloudhost run.
 */

const root = process.cwd();
const OLD = 'meta-lister-pilot:6f6b6ea';
const OLD_ID = `sha256:${'1'.repeat(64)}`;
const NEW = 'meta-lister-pilot:abc1234';
const ID = 'pre-upgrade-20261210-010203-6f6b6ea-to-abc1234';
const PASSWORD = 'pgPw8Rt2Lm5Qx9Zr3Vb7Nc1';
const URL = `postgres://metalister:${PASSWORD}@meta-lister-postgres:5432/metalister`;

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
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const DOCKER_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >>"$STUB_CALLS"
S="$STUB_STATE"
last="\${@: -1}"
nosuch() { echo "Error: No such object: $1" >&2; exit 1; }
odd() { echo "stub docker: unexpected call: docker $*" >&2; exit 1; }
case "\${1:-}" in
  inspect)
    [ "\${2:-}" = -f ] || odd "$@"
    case "$last" in
      meta-lister-cloud)
        [ -f "$S/cloud.image" ] || nosuch "$last"
        case "$3" in
          '{{.Id}}') echo "cid-cloud" ;;
          '{{.State.Running}}') cat "$S/cloud.running" ;;
          '{{.State.ExitCode}}') cat "$S/cloud.exit" ;;
          '{{range .Config.Env}}{{println .}}{{end}}') cat "$S/cloud.env-lines" ;;
          *) odd "$@" ;;
        esac ;;
      meta-lister-testmarket) echo "tm-id 2026-11-10T08:00:00.123456789Z" ;;
      meta-lister-postgres) [ -f "$S/pg.running" ] || nosuch "$last"; cat "$S/pg.running" ;;
      *) nosuch "$last" ;;
    esac ;;
  image)
    [ "\${2:-}" = inspect ] || odd "$@"
    case "$last" in
      '${OLD}' | '${OLD_ID}') echo '${OLD_ID}' ;;
      *) echo "Error: No such image: $last" >&2; exit 1 ;;
    esac ;;
  stop) echo false >"$S/cloud.running"; echo "$last" ;;
  rm) rm -f "$S/cloud.image" "$S/cloud.running" "$S/cloud.exit"; : >"$S/cloud.env-lines"; echo "$last" ;;
  run)
    image=''
    for a in "$@"; do case "$a" in meta-lister-pilot:* | sha256:*) image="$a" ;; esac; done
    echo "$image" >"$S/cloud.image"
    # The old image stops at once with STUB_EXIT_CODE (the tests never let it reach "cloud listening").
    echo false >"$S/cloud.running"
    echo "\${STUB_EXIT_CODE:-1}" >"$S/cloud.exit"
    echo cid-cloud ;;
  logs) exit 0 ;;
  *) odd "$@" ;;
esac
`;
const CRONTAB_STUB = '#!/usr/bin/env bash\nprintf \'crontab %s\\n\' "$*" >>"$STUB_CALLS"\n[ "${1:-}" != -l ] || { echo "no crontab for pilot" >&2; exit 1; }\n';
const DF_STUB = '#!/usr/bin/env bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/stub 999999999 1000000 50000000 1% /"\n';

type Pilot = { home: string; folder: string; p: string; bin: string; state: string; calls: string };

function bash(script: string, env: Record<string, string> = {}) {
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, DATABASE_URL: '', ...env } });
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${spawn}`, out: `${r.stdout ?? ''}${r.stderr ?? ''}${spawn}` };
}

/** Every file under dir, ./relative, as sha256sum -c reads them. */
function manifest(dir: string): string {
  const files: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d)) {
      const full = path.join(d, name);
      if (statSync(full).isDirectory()) walk(full, `${rel}${name}/`);
      else files.push(`${rel}${name}`);
    }
  };
  walk(dir, '');
  return files
    .sort()
    .map((f) => `${createHash('sha256').update(readFileSync(path.join(dir, f))).digest('hex')}  ./${f}\n`)
    .join('');
}

function dataFolder(dir: string, marker: string) {
  mkdirSync(path.join(dir, 'pglite'), { recursive: true });
  mkdirSync(path.join(dir, 'tls'), { recursive: true });
  writeFileSync(path.join(dir, 'pglite', 'PG_VERSION'), '17\n');
  writeFileSync(path.join(dir, 'lease-signing-key.json'), '{"privateKeyPem":"stub lease key"}\n');
  for (const f of ['ca.crt', 'server.crt', 'server.key']) writeFileSync(path.join(dir, 'tls', f), `stub ${f}\n`);
  writeFileSync(path.join(dir, `marker-${marker}`), `${marker}\n`);
}

/**
 * ~/meta-lister-pilot after an upgrade to NEW that is to be rolled back: its record in upgrade-history.log, the verified
 * pre-upgrade backup, data/ as the new code left it, cloud-run.args (with `extraArgs`) and cloud.env (`cloudEnv`).
 * The cloud container runs NEW with `containerEnv` as its environment.
 */
type Rec = 'pglite' | 'same' | 'dump';
/** The fields upgrade-cloud.sh adds to its record (#517): none on PGlite; on PostgreSQL the database and the dump. */
const recFields = (rec: Rec, database = 'metalister') =>
  rec === 'pglite' ? '' : ` database=${database} dump=${rec === 'same' ? 'none' : `backups/${ID}-pg/${database}.dump`} new_migrations=${rec === 'same' ? 'none' : '0003_stub_new'}`;

/** How the upgrade's record ends: `ok`, or (#531) `failed-at-healthz`, an upgrade that failed while held (on PGlite a hand
 * restore after `result=ok` is refused). */
function pilot(opts: { cloudEnv?: string; extraArgs?: string[] | ((p: string) => string[]); containerEnv?: string[]; record?: Rec; recordDb?: string; ended?: string } = {}): Pilot {
  const base = mkdtempSync(path.join(tmpdir(), 'rollback-pg-'));
  temps.push(base);
  const home = path.join(base, 'home');
  const folder = path.join(home, 'meta-lister-pilot');
  const bin = path.join(base, 'bin');
  const state = path.join(base, 'state');
  for (const d of [folder, bin, state]) mkdirSync(d, { recursive: true });
  const canon = bash(`cd ${quote(posix(home))} && pwd -P`);
  expect(canon.status, canon.out).toBe(0);
  const p = `${canon.stdout.trim()}/meta-lister-pilot`;
  writeFileSync(path.join(bin, 'docker'), DOCKER_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'crontab'), CRONTAB_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'df'), DF_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(folder, 'lan-ip'), '192.168.50.23\n');
  writeFileSync(path.join(folder, 'cloud.env'), opts.cloudEnv ?? '');
  const args = ['--restart', 'unless-stopped', '--network', 'bridge', '-p', '0.0.0.0:8443:8443', '-v', `${p}/data:/data`, '-e', 'CLOUD_DATA_DIR=/data', '--env-file', `${p}/cloud.env`, ...(typeof opts.extraArgs === 'function' ? opts.extraArgs(p) : (opts.extraArgs ?? []))];
  writeFileSync(
    path.join(folder, 'cloud-run.args'),
    ['# meta-lister-cloud run arguments (test fixture)', ...args.map((a) => `arg ${a}`), `image ${NEW}`, 'cmd node', 'cmd dist/cloud/main.js', ''].join('\n'),
  );
  const extra = recFields(opts.record ?? 'pglite', opts.recordDb);
  writeFileSync(
    path.join(folder, 'upgrade-history.log'),
    `2026-12-10T01:02:03Z upgrade ${ID} old=${OLD} old_id=${OLD_ID} new=${NEW} new_id=sha256:${'2'.repeat(64)} backup=backups/${ID}${extra} result=started\n` +
      `2026-12-10T01:04:00Z upgrade ${ID} old=${OLD} old_id=${OLD_ID} new=${NEW} new_id=sha256:${'2'.repeat(64)} backup=backups/${ID}${extra} result=${opts.ended ?? 'ok'}\n`,
  );
  if (opts.record === 'dump') {
    const dumpDir = path.join(folder, 'backups', `${ID}-pg`);
    mkdirSync(dumpDir, { recursive: true });
    writeFileSync(path.join(dumpDir, 'metalister.dump'), 'PGDMP stub custom archive\nrow written-before-upgrade\n');
    writeFileSync(path.join(dumpDir, 'SHA256SUMS'), manifest(dumpDir));
  }
  writeFileSync(path.join(state, 'pg.running'), 'true\n');
  const backup = path.join(folder, 'backups', ID);
  dataFolder(backup, 'before-upgrade');
  writeFileSync(path.join(backup, 'SHA256SUMS'), manifest(backup));
  dataFolder(path.join(folder, 'data'), 'after-upgrade');
  writeFileSync(path.join(state, 'cloud.image'), `${NEW}\n`);
  writeFileSync(path.join(state, 'cloud.running'), 'true\n');
  writeFileSync(path.join(state, 'cloud.exit'), '0\n');
  writeFileSync(path.join(state, 'cloud.env-lines'), [...(opts.containerEnv ?? ['PATH=/usr/local/bin:/usr/bin', 'CLOUD_DATA_DIR=/data']), ''].join('\n'));
  const calls = path.join(base, 'calls.log');
  writeFileSync(calls, '');
  return { home, folder, p, bin, state, calls };
}

function rollback(h: Pilot, env: Record<string, string> = {}) {
  writeFileSync(h.calls, '');
  return bash(
    [
      `export HOME="$(cd ${quote(posix(h.home))} && pwd -P)"`,
      `export PATH="$(cd ${quote(posix(h.bin))} && pwd -P):$PATH"`,
      `export STUB_CALLS=${quote(posix(h.calls))}`,
      `export STUB_STATE=${quote(posix(h.state))}`,
      `bash ${quote(posix(path.join(root, 'ops', 'pilot-linux', 'rollback-cloud.sh')))} --yes-replace-data </dev/null`,
    ].join('\n'),
    env,
  );
}

const callLines = (h: Pilot) => readFileSync(h.calls, 'utf8').split('\n').filter((l) => l !== '');
/** A docker call that stops, removes, starts or replaces a container. */
const changing = (h: Pilot) => callLines(h).filter((l) => /^docker (stop|start|restart|rm|kill|run|update|pause)\b/.test(l));
const failedFolders = (h: Pilot) => readdirSync(h.folder).filter((n) => n.startsWith('data.failed-'));
const history = (h: Pilot) => readFileSync(path.join(h.folder, 'upgrade-history.log'), 'utf8').split('\n').filter((l) => l !== '');

// Each test runs the scripts under Git Bash with stub tools: a few seconds alone, slower while the whole suite runs.
const SCRIPT_TESTS = { timeout: 180_000 };

// #517 (cutover B2): rollback-cloud.sh now rolls an upgrade back on PostgreSQL (the old image on the same database, or
// the pre-upgrade dump restored into a new one: test/ops.cloud-upgrade.test.ts). It still refuses every setup it cannot
// handle safely, before anything changes.
describe('rollback-cloud.sh refuses a PostgreSQL setup it cannot roll back safely (STUB: docker, crontab, df)', SCRIPT_TESTS, () => {
  const envUrl = `CLOUD_PORT=8443\nDATABASE_URL=${URL}\n`;
  const inContainer = ['PATH=/usr/bin', `DATABASE_URL=${URL}`];
  const cases: Array<{ what: string; where: (h: Pilot) => string; says: string; opts: Parameters<typeof pilot>[0]; env?: Record<string, string>; files?: Record<string, string> }> = [
    { what: 'an upgrade made on PGlite (its record names no database)', where: (h) => `${h.p}/cloud.env`, says: 'made on PGlite', opts: { cloudEnv: envUrl, containerEnv: inContainer } },
    { what: 'DATABASE_URL in cloud.env, indented and quoted', where: (h) => `${h.p}/cloud.env`, says: 'not postgres://', opts: { cloudEnv: `  DATABASE_URL="${URL}"\n`, record: 'same' } },
    { what: '-e DATABASE_URL=... in cloud-run.args', where: (h) => `${h.p}/cloud-run.args (-e DATABASE_URL)`, says: 'only in', opts: { extraArgs: ['-e', `DATABASE_URL=${URL}`], record: 'same' } },
    { what: '--env DATABASE_URL=... in cloud-run.args', where: (h) => `${h.p}/cloud-run.args (--env DATABASE_URL)`, says: 'only in', opts: { extraArgs: ['--env', `DATABASE_URL=${URL}`], record: 'same' } },
    { what: '--env=DATABASE_URL=... in cloud-run.args', where: (h) => `${h.p}/cloud-run.args (--env=DATABASE_URL)`, says: 'only in', opts: { extraArgs: [`--env=DATABASE_URL=${URL}`], record: 'same' } },
    {
      what: '-e DATABASE_URL by name, set in the environment the rollback runs in',
      where: (h) => `${h.p}/cloud-run.args (-e DATABASE_URL, from this shell)`,
      says: 'only in',
      opts: { extraArgs: ['-e', 'DATABASE_URL'], record: 'same' },
      env: { DATABASE_URL: URL },
    },
    {
      what: 'another --env-file that sets it',
      where: (h) => `${h.p}/pg.env (--env-file in ${h.p}/cloud-run.args)`,
      says: 'only in',
      opts: { extraArgs: (p) => ['--env-file', `${p}/pg.env`], record: 'same' },
      files: { 'pg.env': `DATABASE_URL=${URL}\n` },
    },
    { what: 'only the running cloud container', where: () => 'the container meta-lister-cloud', says: 'only in', opts: { containerEnv: inContainer, record: 'same' } },
    {
      what: 'a cloud container started with another DATABASE_URL than cloud.env names',
      where: (h) => `${h.p}/cloud.env`,
      says: 'another DATABASE_URL',
      opts: { cloudEnv: envUrl, containerEnv: ['PATH=/usr/bin', `DATABASE_URL=${URL.replace('/metalister', '/other')}`], record: 'same' },
    },
    {
      what: 'cloud.env naming another database than the upgrade ran on',
      where: (h) => `${h.p}/cloud.env`,
      says: 'ran on the database metalister_old',
      opts: { cloudEnv: envUrl, containerEnv: inContainer, record: 'same', recordDb: 'metalister_old' },
    },
    {
      what: 'a pre-upgrade dump that does not match its SHA256SUMS',
      where: (h) => `${h.p}/cloud.env`,
      says: 'SHA256SUMS',
      opts: { cloudEnv: envUrl, containerEnv: inContainer, record: 'dump' },
      files: { [`backups/${ID}-pg/metalister.dump`]: 'PGDMP changed after the upgrade\n' },
    },
    {
      what: 'the PostgreSQL container stopped',
      where: (h) => `${h.p}/cloud.env`,
      says: 'meta-lister-postgres',
      opts: { cloudEnv: envUrl, containerEnv: inContainer, record: 'dump' },
      files: { '../../state/pg.running': 'false\n' },
    },
  ];
  for (const c of cases) {
    it(`${c.what}: exit 2, nothing stopped, moved or started, the address never shown`, () => {
      const h = pilot(c.opts);
      for (const [name, text] of Object.entries(c.files ?? {})) writeFileSync(path.join(h.folder, name), text);
      const argsBefore = readFileSync(path.join(h.folder, 'cloud-run.args'), 'utf8');
      const envBefore = readFileSync(path.join(h.folder, 'cloud.env'), 'utf8');
      const r = rollback(h, c.env);
      expect(r.status, r.out).toBe(2);
      expect(r.stderr).toContain('REFUSED');
      expect(r.stderr).toContain('configured for PostgreSQL');
      expect(r.stderr).toContain(c.where(h));
      expect(r.stderr).toContain(c.says);
      expect(readFileSync(path.join(h.folder, 'cloud.env'), 'utf8')).toBe(envBefore);
      expect(callLines(h).filter((l) => l.startsWith('docker exec'))).toEqual([]);
      expect(r.stderr).toContain('docs/ops/POSTGRES_BACKUPS.md');
      expect(r.stderr).toContain('Nothing was changed');
      expect(changing(h), callLines(h).join('\n')).toEqual([]);
      expect(callLines(h).filter((l) => l.startsWith('crontab ') && l !== 'crontab -l')).toEqual([]);
      expect(failedFolders(h)).toEqual([]);
      expect(existsSync(path.join(h.folder, 'data', 'marker-after-upgrade'))).toBe(true);
      expect(history(h)).toHaveLength(2);
      expect(readFileSync(path.join(h.folder, 'cloud-run.args'), 'utf8')).toBe(argsBefore);
      expect(readFileSync(path.join(h.state, 'cloud.image'), 'utf8').trim()).toBe(NEW);
      expect(r.out).not.toContain(PASSWORD);
      expect(r.out).not.toContain(URL);
      expect(readFileSync(h.calls, 'utf8')).not.toContain(PASSWORD);
    });
  }

  it('an upgrade made on PostgreSQL while the cloud is now on PGlite: exit 2, nothing changed', () => {
    const h = pilot({ record: 'dump' });
    const r = rollback(h);
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toContain('REFUSED');
    expect(r.stderr).toContain('ran on PostgreSQL');
    expect(r.stderr).toContain('Nothing was changed');
    expect(changing(h), callLines(h).join('\n')).toEqual([]);
    expect(failedFolders(h)).toEqual([]);
    expect(history(h)).toHaveLength(2);
  });
});

describe('rollback-cloud.sh on PGlite: a failed start of the old image says what its exit code means (STUB)', SCRIPT_TESTS, () => {
  const codes: Array<{ code: string; says: string[] }> = [
    { code: '4', says: ['exited with code 4', 'another cloud', '7314002'] },
    { code: '5', says: ['exited with code 5', 'lost the database'] },
  ];
  for (const c of codes) {
    it(`exit code ${c.code}: the rollback goes on past the PostgreSQL check and reports the code at "fail start"`, () => {
      // An empty DATABASE_URL, a commented one and another name are PGlite. #531: a record whose upgrade failed while held.
      const h = pilot({ cloudEnv: `DATABASE_URL=\n# DATABASE_URL=${URL}\nOLD_DATABASE_URL=${URL}\n`, ended: 'failed-at-healthz' });
      const r = rollback(h, { STUB_EXIT_CODE: c.code });
      expect(r.status, r.out).toBe(1);
      expect(r.stderr).not.toContain('configured for PostgreSQL');
      for (const s of c.says) expect(r.stderr).toContain(s);
      expect(callLines(h).filter((l) => l.startsWith('docker run '))).toHaveLength(1);
      expect(callLines(h).find((l) => l.startsWith('docker run '))).toContain(OLD);
      expect(history(h).at(-1)).toMatch(new RegExp(`^\\S+ rollback ${ID} .* result=failed-at-start$`));
      expect(failedFolders(h)).toHaveLength(1);
      expect(r.out).not.toContain(PASSWORD);
    });
  }
});

describe('cloud-db.sh helpers', () => {
  const lib = (body: string, env: Record<string, string> = {}) =>
    bash(
      [
        `export HOME="$(mktemp -d)"`,
        `source ${quote(posix(path.join(root, 'ops', 'pilot-linux', 'cloud-lib.sh')))}`,
        `source ${quote(posix(path.join(root, 'ops', 'pilot-linux', 'cloud-db.sh')))}`,
        body,
      ].join('\n'),
      env,
    );

  it('cloud_exit_meaning names the cloud exit codes of src/cloud/main.ts (#459: 4 and 5)', () => {
    const r = lib('for c in 1 2 3 4 5 137 143 99; do printf "%s=%s\\n" "$c" "$(cloud_exit_meaning "$c")"; done');
    expect(r.status, r.out).toBe(0);
    const meaning = Object.fromEntries(r.stdout.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(meaning['1']).toContain('could not start');
    expect(meaning['2']).toContain('docs/ops/CLOUD_SETTINGS.md');
    expect(meaning['3']).toContain('maintenance.lock');
    expect(meaning['4']).toContain('another cloud');
    expect(meaning['4']).toContain('7314002');
    expect(meaning['5']).toContain('lost the database');
    expect(meaning['137']).toContain('killed');
    expect(meaning['143']).toContain('stopped');
    expect(meaning['99']).toContain('docker logs');
  });

  it('cloud_postgres_settings is empty for a PGlite cloud with no cloud.env, no cloud-run.args and no container', () => {
    const r = lib('out="$(cloud_postgres_settings)"; printf "[%s]" "$out"', { PATH: `/nonexistent:${process.env['PATH'] ?? ''}` });
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toBe('[]');
  });

  it('cloud_migration_ids reads the MIGRATIONS list of src/cloud/db/migrate.ts, the list the upgrade compatibility check uses (#517)', () => {
    const r = lib(`cloud_migration_ids ${quote(posix(path.join(root, 'src', 'cloud', 'db', 'migrate.ts')))}`);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(MIGRATIONS.map((m) => m.id));
  });

  it('_pg_parse reads role, host and database from DATABASE_URL and decodes the password, printing nothing (#517)', () => {
    const encoded = 'postgres://metalister:p%40ss%2Fw0rd@meta-lister-postgres:5432/metalister?sslmode=disable';
    const r = lib(`u=${quote(encoded)}; _pg_parse "$u" && [ "$PG_PASSWORD" = 'p@ss/w0rd' ] && echo "$PG_ROLE $PG_HOST $PG_DB"; _pg_parse 'postgres://Meta:x@h/Db' || echo refused`);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toBe('metalister meta-lister-postgres metalister\nrefused\n');
  });

  it('pg_max_wal_kb reads SHOW max_wal_size as KB (a bare number is MB); anything else is not read (#517)', () => {
    const r = lib(
      [
        'pg_super_value() { printf "%s\\n" "$WAL"; }',
        'for WAL in 1GB 4GB 1536MB 512kB 1TB 64 "" lots 1.5GB -1GB "4 GB"; do printf "[%s]=%s\\n" "$WAL" "$(pg_max_wal_kb || echo fail)"; done',
      ].join('\n'),
    );
    expect(r.status, r.out).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual([
      '[1GB]=1048576',
      '[4GB]=4194304',
      '[1536MB]=1572864',
      '[512kB]=512',
      '[1TB]=1073741824',
      '[64]=65536',
      '[]=fail',
      '[lots]=fail',
      '[1.5GB]=fail',
      '[-1GB]=fail',
      '[4 GB]=fail',
    ]);
  });

  it('pg_restore_room needs the database size plus max_wal_size free in the PostgreSQL volume, else says why (#517)', () => {
    // 4450000000 bytes = 4345703 KB; 4GB of WAL = 4194304 KB; together 8540007 KB.
    const r = lib(
      [
        'PG_HOST=meta-lister-postgres',
        'PG_DB=metalister',
        'pg_super_value() { printf "%s\\n" "$WAL"; }',
        'pg_volume_free_kb() { [ -n "$FREE" ] || return 1; printf "%s\\n" "$FREE"; }',
        'WAL=4GB; FREE=8540007; if pg_restore_room 4450000000; then echo "fits [$PG_PROBLEM]"; fi',
        'WAL=4GB; FREE=8540006; pg_restore_room 4450000000 || echo "short: $PG_PROBLEM"',
        'WAL=lots; FREE=99999999; pg_restore_room 4450000000 || echo "wal: $PG_PROBLEM"',
        'WAL=1GB; FREE=; pg_restore_room 4450000000 || echo "df: $PG_PROBLEM"',
        'WAL=1GB; FREE=99999999; pg_restore_room "" || echo "size: $PG_PROBLEM"',
      ].join('\n'),
    );
    expect(r.status, r.out).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('fits []');
    expect(lines[1]).toMatch(/^short: not enough free space in the PostgreSQL volume of meta-lister-postgres: /);
    expect(lines[1]).toContain('metalister');
    expect(lines[1]).toContain('max_wal_size');
    expect(lines[2]).toMatch(/^wal: cannot read max_wal_size/);
    expect(lines[3]).toMatch(/^df: cannot read the free space of the PostgreSQL volume/);
    expect(lines[4]).toMatch(/^size: /);
  });

  it('the upgrade and rollback scripts state the cloud exit codes the way src/cloud/main.ts does', () => {
    const main = readFileSync(path.join(root, 'src', 'cloud', 'main.ts'), 'utf8');
    for (const code of ['process.exit(2)', 'process.exit(3)', 'process.exit(4)']) expect(main).toContain(code);
    const rollbackText = readFileSync(path.join(root, 'ops', 'pilot-linux', 'rollback-cloud.sh'), 'utf8');
    expect(rollbackText).toContain('source "$DIR/cloud-db.sh"');
    expect(rollbackText).toContain('$(cloud_exit_note)');
  });
});
