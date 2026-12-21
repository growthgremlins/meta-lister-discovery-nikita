import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Issue #465: online PostgreSQL backups to the backup disk (ops/pilot-linux/pg-backup.sh) and the isolated restore
 * drill (ops/pilot-linux/pg-restore-drill.sh). Runs the real scripts with bash on temp folders laid out like
 * ~/meta-lister-pilot on cloudhost (the scripts installed beside backup-drive.sh, backups/ a link into the "disk").
 * docker, mountpoint, findmnt, flock, pgrep, sync and stat are stubs on PATH (test/fixtures/ops-pg/); this PC has no
 * Docker and no PostgreSQL. Every result here is STUB, not a cloudhost run.
 */

const root = process.cwd();
const UUID = '00000000-0000-4000-8000-0000000000d1';
const STUBS = path.join(root, 'test', 'fixtures', 'ops-pg');
const PASSWORD = 'pgPw4Kd9Lm2Qx7Zr1Vb8Nc3';
const LIVE = 'meta-lister-postgres';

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

type Host = { home: string; pilot: string; disk: string; target: string; bin: string; state: string; calls: string };

/** What the stub pg_dump puts in a dump: three tables and their rows. */
const ARCHIVE: Array<[string, number]> = [
  ['public.accounts', 2],
  ['public.schema_migrations', 5],
  ['public.vehicle_photos', 4],
];

function container(h: Host, name: string, opts: { running?: boolean; ports?: string; nets?: string; image?: string } = {}) {
  const dir = path.join(h.state, 'containers', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'running'), `${opts.running === false ? 'false' : 'true'}\n`);
  writeFileSync(path.join(dir, 'id'), `id-${name}\n`);
  writeFileSync(path.join(dir, 'ports'), opts.ports ?? '');
  writeFileSync(path.join(dir, 'nets'), `${opts.nets ?? 'meta-lister-db '}\n`);
  writeFileSync(path.join(dir, 'image'), `${opts.image ?? 'postgres:18.6'}\n`);
}
function network(h: Host, name: string, internal: boolean) {
  writeFileSync(path.join(h.state, 'networks', name), `${internal}\n`);
}

/**
 * ~/meta-lister-pilot after #455 and #465: data/, pg-backup.sh and pg-restore-drill.sh with backup-drive.sh beside them,
 * backup-drive naming the "disk" (a temp folder) and backups/ a link into it (a junction on Windows). The live
 * PostgreSQL container meta-lister-postgres runs on the (not internal) network meta-lister-db.
 */
function host(opts: { link?: boolean; conf?: boolean } = {}): Host {
  const base = mkdtempSync(path.join(tmpdir(), 'pg-backup-'));
  temps.push(base);
  const home = path.join(base, 'home');
  const pilot = path.join(home, 'meta-lister-pilot');
  const disk = path.join(base, 'disk');
  const target = path.join(disk, 'meta-lister', 'backups');
  const bin = path.join(base, 'bin');
  const state = path.join(base, 'state');
  for (const d of [path.join(pilot, 'data', 'pglite'), target, bin, path.join(state, 'containers'), path.join(state, 'networks')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(pilot, 'data', 'pglite', 'PG_VERSION'), '17\n');
  // pg-restore-drill.sh is copied in by drillHost(), for the drill tests only.
  for (const f of ['pg-backup.sh', 'backup-drive.sh']) copyFileSync(path.join(root, 'ops', 'pilot-linux', f), path.join(pilot, f));
  if (opts.link !== false) symlinkSync(target, path.join(pilot, 'backups'), 'junction');
  else mkdirSync(path.join(pilot, 'backups'));
  for (const name of readdirSync(STUBS)) {
    copyFileSync(path.join(STUBS, name), path.join(bin, name));
    chmodSync(path.join(bin, name), 0o755);
  }
  const calls = path.join(base, 'calls.log');
  writeFileSync(calls, '');
  writeFileSync(path.join(state, 'archive'), ARCHIVE.map(([t, n]) => `${t} ${n}\n`).join(''));
  const h = { home, pilot, disk, target, bin, state, calls };
  container(h, LIVE);
  network(h, 'meta-lister-db', false);
  if (opts.conf !== false) {
    bash(h, `l="$HOME/meta-lister-pilot/backups"; if [ -L "$l" ]; then m="$(dirname "$(dirname "$(readlink -f "$l")")")"; else m="$(readlink -f ${quote(posix(disk))})"; fi; printf '%s %s\\n' "$m" ${UUID} >"$HOME/meta-lister-pilot/backup-drive"`);
  }
  return h;
}

function bash(h: Host, script: string, env: Record<string, string> = {}) {
  const preamble = [
    `export HOME="$(cd ${quote(posix(h.home))} && pwd -P)"`,
    `export PATH="$(cd ${quote(posix(h.bin))} && pwd -P):$PATH"`,
    `export STUB_CALLS=${quote(posix(h.calls))}`,
    `export STUB_STATE=${quote(posix(h.state))}`,
  ].join('\n');
  const r = spawnSync(bashPath(), ['-c', `${preamble}\n${script}`], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env, TZ: 'UTC' },
  });
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}${spawn}` };
}

const pgBackup = (h: Host, env: Record<string, string> = {}) => {
  writeFileSync(h.calls, '');
  return bash(h, 'bash "$HOME/meta-lister-pilot/pg-backup.sh" </dev/null', { MIN_FREE_GB: '0', ...env });
};
const callLines = (h: Host) => readFileSync(h.calls, 'utf8').split('\n').filter((l) => l !== '');
const dockerCalls = (h: Host) => callLines(h).filter((l) => l.startsWith('docker '));
const statusOf = (h: Host) => JSON.parse(readFileSync(path.join(h.pilot, 'status', 'backup.json'), 'utf8')) as Record<string, unknown>;
const pgFolders = (h: Host) => readdirSync(h.target).filter((n) => /^pg-\d{8}-\d{6}$/.test(n)).sort();
const incoming = (h: Host) => readdirSync(h.target).filter((n) => n.startsWith('.incoming-'));
const DUMP_CALL = `docker exec ${LIVE} pg_dump -Fc --lock-wait-timeout=60s -U metalister -d metalister`;
/** A docker call that would stop, start, remove, restart or replace a container. */
const changesAContainer = (line: string) => /^docker (stop|start|restart|rm|kill|run|update|pause)\b/.test(line);

// Each test runs the scripts under Git Bash with stub tools: a few seconds alone, slower while the whole suite runs.
const SCRIPT_TESTS = { timeout: 180_000 };

describe('pg-backup.sh: online PostgreSQL backup to the backup disk (STUB: docker, mountpoint, findmnt, flock, pgrep, sync)', SCRIPT_TESTS, () => {
  it('with the cloud running: pg_dump into backups/pg-<time>/ on the backup disk, SHA256SUMS checked, ok logged, nothing stopped', () => {
    const h = host();
    const r = pgBackup(h);
    expect(r.status, r.out).toBe(0);
    const names = pgFolders(h);
    expect(names).toHaveLength(1);
    const name = names[0]!;
    const folder = path.join(h.target, name);
    expect(readdirSync(folder).sort()).toEqual(['INFO', 'SHA256SUMS', `${name}.dump`]);
    expect(readFileSync(path.join(folder, `${name}.dump`), 'utf8')).toMatch(/^PGDMP/);
    expect(bash(h, `cd ${quote(posix(folder))} && sha256sum -c --strict --quiet SHA256SUMS`).status).toBe(0);
    expect(readFileSync(path.join(folder, 'SHA256SUMS'), 'utf8').trim().split('\n')).toHaveLength(2);
    const info = readFileSync(path.join(folder, 'INFO'), 'utf8');
    expect(info).toContain('table_data_entries=3\n');
    expect(info).toContain('server_version_num=180006\n');
    expect(info).toContain('pg_dump=pg_dump (PostgreSQL) 18.6\n');
    expect(r.stdout).toMatch(new RegExp(`backup backups/${name} ok\\n`));

    // The dump runs inside the live container, with the cloud running: nothing is stopped, started or replaced.
    const calls = dockerCalls(h);
    expect(calls).toContain(DUMP_CALL);
    expect(calls.filter(changesAContainer), calls.join('\n')).toEqual([]);
    expect(callLines(h)).toContain('flock -n 9');
    expect(incoming(h)).toEqual([]);

    const s = statusOf(h);
    expect(s).toMatchObject({ result: 'ok', backup: `backups/${name}`, cloud_stopped_seconds: 0, bytes: statSync(path.join(folder, `${name}.dump`)).size });
    expect(Object.keys(s)).toEqual(['result', 'backup', 'started_at', 'finished_at', 'cloud_stopped_seconds', 'bytes', 'backup_disk_free_kb', 'detail']);
    expect(typeof s['backup_disk_free_kb']).toBe('number');
    expect(s['started_at']).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  const refusals: Array<{ what: string; says: string; env?: Record<string, string>; host?: () => Host }> = [
    { what: 'the backup disk is not mounted', says: 'the backup disk is not mounted', env: { STUB_MOUNTED: '0' } },
    { what: 'another filesystem is mounted there', says: 'not the backup disk', env: { STUB_UUID: '00000000-0000-0000-0000-000000000000' } },
    { what: 'backups/ is a plain folder on the SSD', says: 'is not the link to the backup disk', host: () => host({ link: false }) },
    {
      what: 'an upgrade is running',
      says: 'upgrade-cloud.sh is running',
      env: { STUB_PGREP: '4242 bash /home/pilot/meta-lister-pilot/src-abc1234/ops/pilot-linux/upgrade-cloud.sh abc1234' },
    },
    {
      what: 'the PostgreSQL container is stopped',
      says: `${LIVE} is not running`,
      host: () => {
        const h = host();
        container(h, LIVE, { running: false });
        return h;
      },
    },
    { what: 'there is no such container', says: 'meta-lister-pg-nope is not running', env: { PG_CONTAINER: 'meta-lister-pg-nope' } },
    { what: 'the database cannot be read', says: 'cannot read the size of the database', env: { STUB_PSQL_FAIL: '1' } },
    { what: 'the backup disk has too little room', says: 'not enough free space on the backup disk', env: { MIN_FREE_GB: '999999999' } },
    { what: 'a retention number that is not whole', says: 'whole number', env: { KEEP_PG_DAYS: 'seven' } },
  ];
  for (const c of refusals) {
    it(`refuses (exit 2, nothing dumped) when ${c.what}`, () => {
      const h = c.host ? c.host() : host();
      const r = pgBackup(h, c.env);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain(c.says);
      expect(dockerCalls(h).filter((l) => l.includes(' pg_dump -Fc') || changesAContainer(l)), r.out).toEqual([]);
      expect(pgFolders(h)).toEqual([]);
      expect(statusOf(h)).toMatchObject({ result: 'refused', cloud_stopped_seconds: 0 });
      expect(String(statusOf(h)['detail'])).toContain(c.says);
    });
  }

  it('refuses while another backup holds the lock, and leaves status/backup.json to that backup', () => {
    const h = host();
    const r = pgBackup(h, { STUB_FLOCK_BUSY: '1' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('another backup is still running');
    expect(dockerCalls(h)).toEqual([]);
    expect(existsSync(path.join(h.pilot, 'status', 'backup.json'))).toBe(false);
  });

  const failures: Array<{ what: string; says: string; env: (h: Host) => Record<string, string> }> = [
    { what: 'pg_dump fails part way', says: 'pg_dump failed', env: () => ({ STUB_DUMP_FAIL: '1' }) },
    { what: 'the dump cannot be read back', says: 'cannot be read back', env: () => ({ STUB_TOC_FAIL: '1' }) },
    { what: 'the copy on the disk changes after sync', says: 'does not match its SHA256SUMS', env: (h) => ({ STUB_CORRUPT_ON_SYNC: posix(h.target) }) },
  ];
  for (const c of failures) {
    it(`fails (exit 1) when ${c.what}: no backup kept, the half-written dump removed, never logged ok`, () => {
      const h = host();
      const r = pgBackup(h, c.env(h));
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(c.says);
      expect(r.out).not.toMatch(/ backup backups\/pg-\S+ ok/);
      expect(pgFolders(h)).toEqual([]);
      expect(incoming(h)).toEqual([]);
      expect(statusOf(h)).toMatchObject({ result: 'failed', cloud_stopped_seconds: 0 });
      expect(dockerCalls(h).filter(changesAContainer)).toEqual([]);
    });
  }

  it('hands the role password from a mode-600 file to the container by name: never in an argument, a log or the status', () => {
    const h = host();
    writeFileSync(path.join(h.pilot, 'postgres-password'), `${PASSWORD}\n`);
    const r = pgBackup(h, { STUB_MODE: '600' });
    expect(r.status, r.out).toBe(0);
    const handed = readFileSync(path.join(h.state, 'exec-env'), 'utf8').trim().split('\n');
    expect(handed.length).toBeGreaterThanOrEqual(2);
    for (const line of handed) expect(line).toBe(`${LIVE} PGPASSWORD=${PASSWORD}`);
    expect(readFileSync(h.calls, 'utf8')).not.toContain(PASSWORD);
    expect(r.out).not.toContain(PASSWORD);
    expect(readFileSync(path.join(h.pilot, 'status', 'backup.json'), 'utf8')).not.toContain(PASSWORD);
    const folder = path.join(h.target, pgFolders(h)[0]!);
    expect(readFileSync(path.join(folder, 'INFO'), 'utf8')).not.toContain(PASSWORD);
  });

  it('refuses a password file others can read, before any database call', () => {
    const h = host();
    writeFileSync(path.join(h.pilot, 'postgres-password'), `${PASSWORD}\n`);
    const r = pgBackup(h, { STUB_MODE: '644' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('mode 600 or 400');
    expect(dockerCalls(h).filter((l) => l.startsWith('docker exec'))).toEqual([]);
    expect(r.out).not.toContain(PASSWORD);
  });

  it('without a password file it hands no password at all (local socket connection inside the container)', () => {
    const h = host();
    const r = pgBackup(h);
    expect(r.status, r.out).toBe(0);
    expect(existsSync(path.join(h.state, 'exec-env'))).toBe(false);
  });

  it('retention: keeps the newest, every dump of the last 24 h and the newest of each of the last 7 days; leaves other folders alone', () => {
    const h = host();
    const old = [
      'pg-20261120-060001', 'pg-20261119-180001', 'pg-20261119-060001', 'pg-20261118-180001', 'pg-20261118-060001',
      'pg-20261114-000001', 'pg-20261112-120001', 'pg-20261101-000001',
    ];
    for (const n of [...old, 'pg-manual', '20261101-000001', '.incoming-pg-20261120-000001']) {
      mkdirSync(path.join(h.target, n));
      writeFileSync(path.join(h.target, n, 'x'), 'x\n');
    }
    // Retention reads the time from the folder names; NOW (seconds) is 2026-11-20 12:00:00 UTC.
    const r = pgBackup(h, { NOW: String(Date.UTC(2026, 10, 20, 12, 0, 0) / 1000), KEEP_PG_NEWEST: '1' });
    expect(r.status, r.out).toBe(0);
    const fresh = pgFolders(h).filter((n) => !old.includes(n));
    expect(fresh).toHaveLength(1);
    const left = readdirSync(h.target).sort();
    expect(left).toEqual(
      ['20261101-000001', 'pg-20261114-000001', 'pg-20261118-180001', 'pg-20261119-180001', 'pg-20261120-060001', 'pg-manual', fresh[0]!].sort(),
    );
    for (const gone of ['pg-20261119-060001', 'pg-20261118-060001', 'pg-20261112-120001', 'pg-20261101-000001']) {
      expect(r.stdout).toContain(`removed backups/${gone}`);
    }
  });
});

// --- pg-restore-drill.sh: the isolated restore drill (#465). ---

/** The isolated PostgreSQL container the drill restores into (the coordinating session uses cloudhost's ml-rehearsal-pg). */
const DRILL = 'ml-rehearsal-pg';
const DRILL_NET = 'ml-rehearsal-net';

/** host() plus pg-restore-drill.sh beside pg-backup.sh, and the isolated server on its internal network. */
function drillHost(): Host {
  const h = host();
  copyFileSync(path.join(root, 'ops', 'pilot-linux', 'pg-restore-drill.sh'), path.join(h.pilot, 'pg-restore-drill.sh'));
  container(h, DRILL, { nets: `${DRILL_NET} ` });
  network(h, DRILL_NET, true);
  return h;
}

/** A finished backup folder as pg-backup.sh leaves it: <name>.dump (the stub archive), INFO and SHA256SUMS. */
function makeBackup(h: Host, name: string, rows: Array<[string, number]> = ARCHIVE): string {
  const folder = path.join(h.target, name);
  mkdirSync(folder);
  writeFileSync(path.join(folder, `${name}.dump`), `PGDMP stub custom archive\n${rows.map(([t, n]) => `${t} ${n}\n`).join('')}`);
  writeFileSync(path.join(folder, 'INFO'), `database=metalister\ncontainer=${LIVE}\nserver_version_num=180006\nstarted_at=2026-12-12T06:00:01Z\n`);
  const sum = (f: string) => createHash('sha256').update(readFileSync(path.join(folder, f))).digest('hex');
  writeFileSync(path.join(folder, 'SHA256SUMS'), ['INFO', `${name}.dump`].map((f) => `${sum(f)}  ./${f}\n`).join(''));
  return folder;
}

/** A database that already exists in a container of the stub, with its tables and row counts. */
function database(h: Host, where: string, name: string, rows: Array<[string, number]> = ARCHIVE) {
  mkdirSync(path.join(h.state, 'dbs', where), { recursive: true });
  writeFileSync(path.join(h.state, 'dbs', where, name), rows.map(([t, n]) => `${t} ${n}\n`).join(''));
}

const drill = (h: Host, args: string[] = [], env: Record<string, string> = {}) => {
  writeFileSync(h.calls, '');
  return bash(h, `bash "$HOME/meta-lister-pilot/pg-restore-drill.sh" ${args.map(quote).join(' ')} </dev/null`, { DRILL_PG_CONTAINER: DRILL, ...env });
};
const databasesIn = (h: Host, where: string) => (existsSync(path.join(h.state, 'dbs', where)) ? readdirSync(path.join(h.state, 'dbs', where)).sort() : []);
const created = (h: Host) => dockerCalls(h).filter((l) => l.includes('CREATE DATABASE'));
const restores = (h: Host) => dockerCalls(h).filter((l) => l.includes(' pg_restore --exit-on-error'));
const drops = (h: Host) => dockerCalls(h).filter((l) => l.includes('DROP DATABASE'));
/** The throwaway database a drill made (from its CREATE DATABASE call). */
const throwaway = (h: Host) => /CREATE DATABASE (\S+)/.exec(created(h)[0] ?? '')?.[1] ?? '';

describe('pg-restore-drill.sh: restore a backup into a throwaway database on an isolated server (STUB: docker)', SCRIPT_TESTS, () => {
  it('restores the newest backup: pg_restore --list, SHA256SUMS, restore, counts, timings; the throwaway database is dropped', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    expect(pgBackup(h).status).toBe(0);
    const newest = pgFolders(h).at(-1)!;
    expect(newest).not.toBe('pg-20261101-000001');

    const r = drill(h);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain(`drill backups/${newest} ok`);
    expect(r.out).not.toContain('pg-20261101-000001');

    // pg_restore --list first, then SHA256SUMS, then the restore into a database the drill made, then the counts.
    const calls = dockerCalls(h);
    const list = calls.indexOf(`docker exec -i ${DRILL} pg_restore --list`);
    const create = calls.findIndex((l) => l.startsWith(`docker exec ${DRILL} psql `) && l.includes('CREATE DATABASE drill_'));
    const db = throwaway(h);
    expect(db).toMatch(/^drill_\d{8}_\d{6}$/);
    const restore = calls.findIndex((l) => l.startsWith(`docker exec -i ${DRILL} pg_restore --exit-on-error --no-owner --no-privileges `) && l.endsWith(` -d ${db}`));
    const count = calls.findIndex((l) => l.startsWith(`docker exec ${DRILL} psql `) && l.includes(` -d ${db} `) && l.includes('query_to_xml'));
    const drop = calls.findIndex((l) => l.startsWith(`docker exec ${DRILL} psql `) && l.includes(`DROP DATABASE IF EXISTS ${db} `));
    expect(list, calls.join('\n')).toBeGreaterThanOrEqual(0);
    expect([list < create, create < restore, restore < count, count < drop], calls.join('\n')).toEqual([true, true, true, true]);
    expect(r.out.indexOf('pg_restore --list')).toBeLessThan(r.out.indexOf('SHA256SUMS checked'));
    expect(r.out.indexOf('SHA256SUMS checked')).toBeLessThan(r.out.indexOf(`created ${db}`));

    // Counts per table, every table the dump holds data for is there; no source given, so nothing compared.
    for (const [t, n] of ARCHIVE) expect(r.out).toContain(`${t} ${n}\n`);
    expect(r.out).toContain('every table the dump holds data for is there: 3 tables, 11 rows');
    expect(r.out).toContain('row counts not compared with a source');
    expect(r.out).toMatch(/timings: list \d+ s, checksums \d+ s, restore \d+ s, counts \d+ s, total \d+ s/);
    expect(r.out).toContain(`dropped the throwaway database ${db}`);

    // The throwaway database is gone; the live server was only looked at; no container was started, stopped or changed.
    expect(databasesIn(h, DRILL)).toEqual([]);
    expect(calls.filter((l) => l.includes(LIVE) && !l.startsWith('docker inspect ')), calls.join('\n')).toEqual([]);
    expect(calls.filter(changesAContainer), calls.join('\n')).toEqual([]);
    expect(databasesIn(h, LIVE)).toEqual([]);
  });

  it('restores a named backup: by folder name, by its backups/ path or by its dump file', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    makeBackup(h, 'pg-20261102-000001');
    for (const arg of ['pg-20261101-000001', 'backups/pg-20261101-000001/', 'backups/pg-20261101-000001/pg-20261101-000001.dump']) {
      const r = drill(h, [arg]);
      expect(r.status, `${arg}: ${r.out}`).toBe(0);
      expect(r.stdout, arg).toContain('drill backups/pg-20261101-000001 ok');
      expect(r.out, arg).not.toContain('pg-20261102-000001');
    }
  });

  it('compares the row counts with a read-only source when given one, in read-only transactions', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    container(h, 'ml-source-pg', { nets: `${DRILL_NET} ` });
    database(h, 'ml-source-pg', 'metalister');
    const r = drill(h, [], { DRILL_SOURCE_CONTAINER: 'ml-source-pg', DRILL_SOURCE_DATABASE: 'metalister' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('row counts match the source metalister in ml-source-pg: 3 tables');
    const source = dockerCalls(h).filter((l) => l.startsWith('docker exec -e PGOPTIONS ml-source-pg psql '));
    expect(source).toHaveLength(1);
    expect(source[0]).toContain('query_to_xml');
    expect(readFileSync(path.join(h.state, 'exec-env'), 'utf8').trim().split('\n')).toEqual(['ml-source-pg PGOPTIONS=-c default_transaction_read_only=on']);
    // Nothing but the count was asked of the source, and it is unchanged.
    expect(dockerCalls(h).filter((l) => l.includes('ml-source-pg') && !l.startsWith('docker inspect ')), dockerCalls(h).join('\n')).toEqual(source);
    expect(databasesIn(h, 'ml-source-pg')).toEqual(['metalister']);
  });

  it('warns (and goes on) when the server is on a network that is not internal or publishes a port', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    container(h, DRILL, { nets: 'bridge ', ports: '{"5432/tcp":[{"HostIp":"0.0.0.0","HostPort":"55432"}]}' });
    network(h, 'bridge', false);
    const r = drill(h);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('bridge is not an internal network');
    expect(r.out).toContain(`${DRILL} publishes a port`);
  });

  const refusals: Array<{ what: string; says: string; env?: Record<string, string>; args?: string[]; setup?: (h: Host) => void }> = [
    { what: 'no isolated server is named', says: 'DRILL_PG_CONTAINER', env: { DRILL_PG_CONTAINER: '' } },
    { what: 'the server named is the live one', says: `${LIVE} is the live PostgreSQL container`, env: { DRILL_PG_CONTAINER: LIVE } },
    {
      what: 'the server named is the live one under another name',
      says: 'is the live PostgreSQL container',
      env: { DRILL_PG_CONTAINER: 'pg-alias' },
      setup: (h) => {
        container(h, 'pg-alias');
        writeFileSync(path.join(h.state, 'containers', 'pg-alias', 'id'), `id-${LIVE}\n`);
      },
    },
    {
      what: "the cloud's DATABASE_URL points at the server",
      says: "the cloud's DATABASE_URL points at",
      setup: (h) => writeFileSync(path.join(h.pilot, 'cloud.env'), `CLOUD_PORT=8443\nDATABASE_URL=postgres://metalister:${PASSWORD}@${DRILL}:5432/metalister\n`),
    },
    { what: 'the throwaway database would be the live database', says: 'the live database', env: { DRILL_DATABASE: 'metalister' } },
    {
      // Seen on cloudhost 2026-12-12 (PR #466 drill run): the cloud container only drew warnings, and the drill went on to
      // run pg_restore inside it.
      what: "the server named is the cloud's own container",
      says: "is the cloud's own container",
      env: { DRILL_PG_CONTAINER: 'meta-lister-cloud' },
      setup: (h) => container(h, 'meta-lister-cloud', { image: 'meta-lister-pilot:e5b6c57', nets: 'bridge ', ports: '{"8443/tcp":[{"HostIp":"","HostPort":"8443"}]}' }),
    },
    {
      what: 'the server named runs an image that is not postgres',
      says: 'not a postgres image',
      env: { DRILL_PG_CONTAINER: 'some-app' },
      setup: (h) => container(h, 'some-app', { image: 'docker.io/library/redis:7', nets: `${DRILL_NET} ` }),
    },
    { what: 'the throwaway database would be the source', says: 'the source database', env: { DRILL_DATABASE: 'src_copy', DRILL_SOURCE_DATABASE: 'src_copy' } },
    { what: 'the throwaway database name is not a plain name', says: 'not a plain database name', env: { DRILL_DATABASE: 'drill; DROP TABLE x' } },
    {
      what: 'the server is not running',
      says: `${DRILL} is not running`,
      setup: (h) => container(h, DRILL, { running: false, nets: `${DRILL_NET} ` }),
    },
    { what: 'there is no backup', says: 'no backup' },
    { what: 'the named backup does not exist', says: 'no backup pg-20200101-000000', args: ['pg-20200101-000000'] },
  ];
  for (const c of refusals) {
    it(`refuses (exit 2, nothing created or restored) when ${c.what}`, () => {
      const h = drillHost();
      if (c.what !== 'there is no backup') makeBackup(h, 'pg-20261101-000001');
      c.setup?.(h);
      const r = drill(h, c.args, c.env);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain('drill REFUSED');
      expect(r.out).toContain(c.says);
      expect(created(h), r.out).toEqual([]);
      expect(restores(h)).toEqual([]);
      expect(drops(h)).toEqual([]);
      expect(dockerCalls(h).filter(changesAContainer)).toEqual([]);
      expect(r.out).not.toContain(PASSWORD);
    });
  }

  it('refuses (exit 2) a database name that already exists, and never drops a database it did not make', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    database(h, DRILL, 'keep_me');
    const r = drill(h, [], { DRILL_DATABASE: 'keep_me' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('cannot create the throwaway database keep_me');
    expect(restores(h)).toEqual([]);
    expect(drops(h)).toEqual([]);
    expect(databasesIn(h, DRILL)).toEqual(['keep_me']);
  });

  const failures: Array<{ what: string; says: string; env?: Record<string, string>; spoil?: (folder: string) => void; made: boolean }> = [
    {
      what: 'the dump does not match its SHA256SUMS',
      says: 'does not match its SHA256SUMS',
      spoil: (folder) => writeFileSync(path.join(folder, 'pg-20261101-000001.dump'), 'PGDMP stub custom archive\npublic.accounts 9\n'),
      made: false,
    },
    { what: 'pg_restore --list cannot read the dump', says: 'pg_restore --list cannot read', env: { STUB_TOC_FAIL: '1' }, made: false },
    { what: 'the restore fails', says: 'pg_restore failed', env: { STUB_RESTORE_FAIL: '1' }, made: true },
    { what: 'a table the dump holds data for is missing after the restore', says: 'missing after the restore: public.accounts', env: { STUB_SKIP_TABLE: 'public.accounts' }, made: true },
  ];
  for (const c of failures) {
    it(`fails (exit 1) when ${c.what}; a throwaway database it made is dropped`, () => {
      const h = drillHost();
      c.spoil?.(makeBackup(h, 'pg-20261101-000001'));
      if (!c.spoil) makeBackup(h, 'pg-20261101-000001');
      const r = drill(h, [], c.env);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('drill FAILED');
      expect(r.out).toContain(c.says);
      expect(r.stdout).not.toMatch(/drill backups\/\S+ ok/);
      expect(created(h).length, r.out).toBe(c.made ? 1 : 0);
      if (c.made) expect(drops(h)[0]).toContain(`DROP DATABASE IF EXISTS ${throwaway(h)} `);
      expect(databasesIn(h, DRILL)).toEqual([]);
    });
  }

  const mismatches: Array<{ what: string; says: string; env: Record<string, string> }> = [
    { what: 'a table lost a row', says: 'public.vehicle_photos: 3 restored, 4 in the source', env: { STUB_LOSE_ROW: 'public.vehicle_photos' } },
    { what: 'the restore has a table the source does not', says: 'public.leftover: 0 restored, not in the source', env: { STUB_EXTRA_TABLE: 'public.leftover' } },
  ];
  for (const c of mismatches) {
    it(`fails (exit 1) when the counts differ from the source: ${c.what}`, () => {
      const h = drillHost();
      makeBackup(h, 'pg-20261101-000001');
      database(h, DRILL, 'metalister_src');
      const r = drill(h, [], { DRILL_SOURCE_DATABASE: 'metalister_src', ...c.env });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('drill FAILED');
      expect(r.out).toContain(c.says);
      expect(databasesIn(h, DRILL)).toEqual(['metalister_src']);
    });
  }

  it('a throwaway database that cannot be dropped fails the drill (exit 1) and says how to drop it by hand', () => {
    const h = drillHost();
    makeBackup(h, 'pg-20261101-000001');
    const r = drill(h, [], { STUB_DROP_FAIL: '1' });
    expect(r.status, r.out).toBe(1);
    const db = throwaway(h);
    expect(r.out).toContain(`could not drop the throwaway database ${db}`);
    expect(r.out).toContain(`docker exec ${DRILL} psql -U postgres -d postgres -c 'DROP DATABASE ${db} WITH (FORCE)'`);
  });
});
