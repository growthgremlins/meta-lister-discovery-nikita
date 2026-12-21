import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * STUB tests for ops/pilot-linux/pg-cutover.sh (#518, B3 of the PostgreSQL cutover runbook, docs/ops/POSTGRES_CUTOVER.md):
 * install, cutover and rollback, each also with --dry-run. This PC has no Docker and never contacts cloudhost: the stubs
 * in test/fixtures/ops-cutover (docker, curl, crontab, df, stat, mountpoint, findmnt, sleep) log every call and keep a
 * small state (the containers, the PostgreSQL role's password, the rows a copy brought, the crontab). The folders are a
 * temp HOME laid out like ~/meta-lister-pilot, with a temp "backup disk". Every result here is STUB, not a cloudhost run.
 */

const root = process.cwd();
const posix = (p: string) => p.split(path.sep).join('/');
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const STUBS = path.join(root, 'test', 'fixtures', 'ops-cutover');
const SCRIPT = path.join(root, 'ops', 'pilot-linux', 'pg-cutover.sh');
const SCRIPT_TESTS = { timeout: 300_000 };

const PG_IMAGE = 'postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6';
const CLOUD_IMAGE = 'meta-lister-pilot:abc1234';
const CLOUD_ID = `sha256:${'2'.repeat(64)}`;
const ADMIN_PASSWORD = 'adminPw7Qz1Lm9XcV2bN4kR8tY6';
const PG_PASSWORD = 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d5e6f7081';
const PG_SUPER = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a59687';
const SUMMARY = 'account acc-1 reply_mode=REVIEW status=ACTIVE\ndevices ONLINE 3\njobs SYNC_INBOX VERIFIED 12\nlistings ACTIVE 5\n';
const LIVE_NAMES = [/\bmeta-lister-cloud\b/, /\bmeta-lister-postgres\b/, /\bml-net\b/, /\bml-hold-net\b/, /\bmeta-lister-pg\b/];
const CHANGING = /^docker (run|stop|start|rm|kill|restart|network (create|connect|disconnect|rm)|volume create)\b|^crontab write/m;
/** The `docker run -d --name <cloud>` lines, in order. */
const cloudRuns = (c: string, name = 'meta-lister-cloud') => c.split('\n').filter((l) => l.startsWith(`docker run -d --name ${name} `));

function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

function bash(script: string, input = ''): Result {
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout: 240_000, input });
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${spawn}` };
}

interface Host {
  base: string;
  home: string;
  pilot: string;
  disk: string;
  rehearsal: string;
  bin: string;
  state: string;
  calls: string;
}

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function put(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function preamble(h: Host, env: Record<string, string> = {}): string {
  const lines = [
    `export HOME="$(cd ${quote(posix(h.home))} && pwd -P)"`,
    `export PATH="$(cd ${quote(posix(h.bin))} && pwd -P):$PATH"`,
    `export STUB_STATE="$(cd ${quote(posix(h.state))} && pwd -P)"`,
    `export STUB_CALLS="$(cd ${quote(posix(h.base))} && pwd -P)/calls.log"`,
    `export PG_BACKUP_SCRIPT="$(cd ${quote(posix(h.bin))} && pwd -P)/fake-pg-backup"`,
    `export REHEARSAL="$(cd ${quote(posix(path.dirname(h.rehearsal)))} && pwd -P)/rehearsal"`,
  ];
  for (const [k, v] of Object.entries(env)) lines.push(`export ${k}=${quote(v)}`);
  return lines.join('\n');
}

/** pg-cutover.sh with these arguments ($REHEARSAL is the rehearsal folder), as the scripts see it in bash. */
function run(h: Host, args: string, opts: { env?: Record<string, string>; input?: string } = {}): Result {
  return bash(`${preamble(h, opts.env)}\nbash ${quote(posix(SCRIPT))} ${args}`, opts.input ?? '');
}

/**
 * ~/meta-lister-pilot on cloudhost before the cutover: the cloud runs on PGlite (data/pglite), started from
 * cloud-run.args on the default bridge with its published ports; backup-drive names the "disk" and backups/ is a link
 * into it (a junction on Windows) holding one 6-hourly backup; backup.sh has B1 (it runs pg-backup.sh); the crontab
 * holds the backup line. A space in the temp path on purpose.
 */
function host(): Host {
  const base = mkdtempSync(path.join(tmpdir(), 'pg cutover-'));
  temps.push(base);
  const home = path.join(base, 'home');
  const pilot = path.join(home, 'meta-lister-pilot');
  const disk = path.join(base, 'disk');
  const h: Host = { base, home, pilot, disk, rehearsal: path.join(base, 'srv', 'rehearsal'), bin: path.join(base, 'bin'), state: path.join(base, 'state'), calls: path.join(base, 'calls.log') };
  put(path.join(pilot, 'data', 'pglite', 'PG_VERSION'), '18\n');
  put(path.join(pilot, 'data', 'pglite', 'base', '16384', '2619'), 'pglite rows '.repeat(200));
  put(path.join(pilot, 'data', 'pglite', 'global', 'pg_control'), 'control');
  put(path.join(pilot, 'data', 'tls', 'ca.crt'), '-----BEGIN CERTIFICATE-----\nstub\n');
  put(path.join(pilot, 'data', 'lease-signing-key.json'), '{"kty":"stub"}\n');
  put(path.join(pilot, 'status', 'backup.json'), '{}\n');
  put(path.join(pilot, 'cloud.env'), 'CLOUD_PUBLIC_URL=https://cloud.example.test\n');
  put(path.join(pilot, 'secrets.env'), `PILOT_ADMIN_EMAIL=ops@example.test\nPILOT_ADMIN_PASSWORD=${ADMIN_PASSWORD}\n`);
  put(path.join(pilot, 'lan-ip'), '192.168.50.23\n');
  put(path.join(pilot, 'upgrade-history.log'), '');
  // backup.sh's lock file (it exists once backup.sh has run; the cutover opens it without writing to it).
  put(path.join(pilot, 'backup.lock'), '');
  put(path.join(pilot, 'pg-backup.sh'), '#!/usr/bin/env bash\necho installed pg-backup.sh\n');
  put(path.join(pilot, 'backup.sh'), '#!/usr/bin/env bash\n# B1: on PostgreSQL, copy data/ without pglite*, then run pg-backup.sh\n');
  mkdirSync(path.join(disk, 'meta-lister', 'backups'), { recursive: true });
  symlinkSync(path.join(disk, 'meta-lister', 'backups'), path.join(pilot, 'backups'), 'junction');
  mkdirSync(h.bin, { recursive: true });
  mkdirSync(path.dirname(h.rehearsal), { recursive: true });
  for (const name of readdirSync(STUBS)) {
    copyFileSync(path.join(STUBS, name), path.join(h.bin, name));
    chmodSync(path.join(h.bin, name), 0o755);
  }
  const cloud = path.join(h.state, 'c', 'meta-lister-cloud');
  put(path.join(h.state, 'images'), `${CLOUD_IMAGE} ${CLOUD_ID}\n${PG_IMAGE} sha256:${'3'.repeat(64)}\n`);
  put(path.join(cloud, 'image'), `${CLOUD_IMAGE}\n`);
  put(path.join(cloud, 'running'), 'true\n');
  put(path.join(cloud, 'exit'), '0\n');
  put(path.join(cloud, 'net'), 'bridge\n');
  put(path.join(cloud, 'kind'), 'cloud\n');
  put(path.join(cloud, 'db'), 'pglite\n');
  put(path.join(cloud, 'env'), 'CLOUD_PUBLIC_URL=https://cloud.example.test\n');
  put(path.join(cloud, 'ports'), '8443:8443 127.0.0.1:8480:8480 ');
  put(path.join(h.state, 'n', 'bridge'), 'false\n');
  put(path.join(h.state, 'summary'), SUMMARY);
  put(path.join(h.state, 'jobs'), 'job-create-1 1\njob-reply-2 0\n');
  put(path.join(h.state, 'crontab'), '0 */6 * * * $HOME/meta-lister-pilot/backup.sh >>$HOME/meta-lister-pilot/backup.log 2>&1\n');
  writeFileSync(h.calls, '');
  const setup = bash(`${preamble(h)}
set -euo pipefail
P="$HOME/meta-lister-pilot"
{
  echo '# meta-lister-cloud run arguments (test)'
  for a in --restart unless-stopped --init --network bridge -p 8443:8443 -p 127.0.0.1:8480:8480 -v "$P/data:/data" \\
    -v "$P/status:/status:ro" --env-file "$P/cloud.env" -e CLOUD_BACKUP_STATUS_FILE=/status/backup.json \\
    --log-driver=journald --log-opt=tag=meta-lister-cloud; do printf 'arg %s\\n' "$a"; done
  echo 'image ${CLOUD_IMAGE}'
  for a in node --enable-source-maps dist/cloud/main.js; do printf 'cmd %s\\n' "$a"; done
} >"$P/cloud-run.args"
m="$(dirname "$(dirname "$(readlink -f "$P/backups")")")"
printf '%s %s\\n' "$m" 00000000-0000-4000-8000-0000000000d1 >"$P/backup-drive"
b="$P/backups/20261213-060001"
mkdir "$b" && cp -a "$P/data/." "$b/"
(cd "$b" && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) >"$b/SHA256SUMS"
echo ok`);
  if (setup.stdout.trim() !== 'ok') throw new Error(`fixture setup failed: ${setup.stderr}`);
  return h;
}

/** meta-lister-postgres as step 1 leaves it (empty, on ml-net, no port), without running install. */
function seedPg(h: Host, name = 'meta-lister-postgres', net = 'ml-net', dir = h.pilot) {
  const c = path.join(h.state, 'c', name);
  put(path.join(c, 'image'), `${PG_IMAGE}\n`);
  put(path.join(c, 'running'), 'true\n');
  put(path.join(c, 'exit'), '0\n');
  put(path.join(c, 'net'), `${net}\n`);
  put(path.join(c, 'kind'), 'pg\n');
  put(path.join(c, 'memory'), '2g\n');
  put(path.join(c, 'ports'), '');
  put(path.join(c, 'cmd'), '-c max_wal_size=4GB -c checkpoint_timeout=15min -c shared_buffers=512MB\n');
  const pg = path.join(h.state, 'pg', name);
  put(path.join(pg, 'password'), PG_PASSWORD);
  put(path.join(pg, 'super'), PG_SUPER);
  put(path.join(pg, 'nosuper'), 'true\n');
  put(path.join(pg, 'set'), 'true\n');
  put(path.join(pg, 'db'), 'UTF8 C C.UTF-8\n');
  put(path.join(h.state, 'n', net), net === 'ml-net' ? 'false\n' : 'true\n');
  put(path.join(h.state, 'v', name === 'meta-lister-postgres' ? 'meta-lister-pg' : 'ml-rehearsal-pg-data'), '');
  put(path.join(dir, 'postgres-password'), `${PG_PASSWORD}\n`);
  put(path.join(dir, 'postgres-superuser-password'), `${PG_SUPER}\n`);
}

/** Every file under a folder (links not followed) with its sha256: a byte-for-byte picture. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) out[path.relative(dir, p)] = 'link';
      else if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

const read = (f: string) => readFileSync(f, 'utf8');
const calls = (h: Host) => read(h.calls);
const cloudState = (h: Host, name = 'meta-lister-cloud', file = 'running') => read(path.join(h.state, 'c', name, file)).trim();
const lastStamp = (h: Host) => {
  const m = /cutover (\d{8}-\d{6}) /.exec(read(path.join(h.pilot, 'upgrade-history.log')));
  if (!m) throw new Error('no cutover line in upgrade-history.log');
  return m[1]!;
};
const both = (r: Result) => `${r.stdout}\n${r.stderr}`;
function noSecret(h: Host, r: Result, extra: string[] = []) {
  const text = [both(r), calls(h), read(path.join(h.pilot, 'upgrade-history.log'))].join('\n');
  for (const s of [ADMIN_PASSWORD, PG_PASSWORD, PG_SUPER, ...extra]) expect(text).not.toContain(s);
}

describe('pg-cutover.sh install (step 1, STUB)', () => {
  it('makes ml-net, the volume, two random password files and an empty metalister database, prints each check, and never names the cloud', SCRIPT_TESTS, () => {
    const h = host();
    const r = run(h, 'install');
    expect(r.status, both(r)).toBe(0);
    const c = calls(h);
    expect(c).toContain('docker network create ml-net\n');
    expect(c).toContain('docker volume create meta-lister-pg\n');
    expect(c).toMatch(/^docker run -d --name meta-lister-postgres --network ml-net --restart unless-stopped --memory 2g -e POSTGRES_PASSWORD_FILE=\/run\/secrets\/postgres-superuser-password -v [^\n]*\/meta-lister-pilot\/postgres-superuser-password:\/run\/secrets\/postgres-superuser-password:ro -v meta-lister-pg:\/var\/lib\/postgresql postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6 -c max_wal_size=4GB -c checkpoint_timeout=15min -c shared_buffers=512MB$/m);
    expect(c).not.toMatch(/-e POSTGRES_PASSWORD[ =]/);
    expect(c).not.toMatch(/ -p /);
    expect(c).not.toContain('meta-lister-cloud');
    expect(c).not.toMatch(/^crontab write/m);
    const pw = read(path.join(h.pilot, 'postgres-password')).trim();
    const sup = read(path.join(h.pilot, 'postgres-superuser-password')).trim();
    expect(pw).toMatch(/^[0-9a-f]{48}$/);
    expect(sup).toMatch(/^[0-9a-f]{48}$/);
    expect(pw).not.toBe(sup);
    expect(read(path.join(h.state, 'pg', 'meta-lister-postgres', 'password'))).toBe(pw);
    expect(read(path.join(h.state, 'pg', 'meta-lister-postgres', 'super'))).toBe(sup);
    for (const check of ['server settings 4GB 15min 512MB', 'memory limit 2147483648', 'database UTF8 C C.UTF-8', 'metalister is not a superuser and holds SET on session_replication_role', 'TCP login as metalister: 0 tables', 'no published port', 'on the network ml-net']) {
      expect(r.stdout).toContain(`check ok: ${check}`);
    }
    noSecret(h, r, [pw, sup]);
    expect(cloudState(h)).toBe('true');
  });

  it('refuses, changing nothing, when the container, the volume or a password file already exists', SCRIPT_TESTS, () => {
    const h = host();
    seedPg(h);
    const before = snapshot(h.pilot);
    const r = run(h, 'install');
    expect(r.status, both(r)).toBe(2);
    expect(r.stderr).toMatch(/REFUSED: .*meta-lister-postgres already exists/);
    expect(calls(h)).not.toMatch(CHANGING);
    expect(snapshot(h.pilot)).toEqual(before);

    const h2 = host();
    put(path.join(h2.pilot, 'postgres-password'), 'old\n');
    const r2 = run(h2, 'install');
    expect(r2.status, both(r2)).toBe(2);
    expect(r2.stderr).toMatch(/REFUSED: .*postgres-password already exists/);
    expect(calls(h2)).not.toMatch(CHANGING);
  });

  it('--dry-run installs ml-rehearsal-pg on an --internal network with its passwords in the rehearsal folder only', SCRIPT_TESTS, () => {
    const h = host();
    const before = snapshot(h.pilot);
    const r = run(h, 'install --dry-run --rehearsal-dir "$REHEARSAL"');
    expect(r.status, both(r)).toBe(0);
    const c = calls(h);
    expect(c).toContain('docker network create --internal ml-rehearsal-net\n');
    expect(c).toContain('docker run -d --name ml-rehearsal-pg --network ml-rehearsal-net --restart no --memory 2g');
    for (const live of LIVE_NAMES) expect(c).not.toMatch(live);
    expect(existsSync(path.join(path.dirname(h.rehearsal), 'rehearsal', 'postgres-password'))).toBe(true);
    expect(snapshot(h.pilot)).toEqual(before);
  });
});

describe('pg-cutover.sh cutover (step 2, STUB)', () => {
  it('runs steps a to j in order, copies to PostgreSQL, renames data/pglite, writes DATABASE_URL from the file and restarts the cloud on ml-net', SCRIPT_TESTS, () => {
    const h = host();
    const crontab = read(path.join(h.state, 'crontab'));
    const env = read(path.join(h.pilot, 'cloud.env'));
    expect(run(h, 'install').status).toBe(0);
    const pw = read(path.join(h.pilot, 'postgres-password')).trim();
    const r = run(h, 'cutover --yes');
    expect(r.status, both(r)).toBe(0);
    const T = lastStamp(h);
    // The steps, in order, each with its measured time.
    let at = -1;
    for (const step of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
      const i = r.stdout.search(new RegExp(`step ${step} [^\\n]*: \\d+ s`));
      expect(i, `step ${step} in\n${r.stdout}`).toBeGreaterThan(at);
      at = i;
    }
    expect(r.stdout).toMatch(/cloud down \(c to h\): \d+ s/);
    const c = calls(h);
    const order = ['docker stop -t 30 meta-lister-cloud', '--from /copy/pglite', 'docker rm meta-lister-cloud', 'docker run -d --name meta-lister-cloud'].map((s) => c.indexOf(s));
    expect(order.every((i) => i >= 0), c).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(c).toMatch(/docker run --rm --network ml-net -e COPY_TARGET_URL -v [^\n]*:\/copy meta-lister-pilot:abc1234 node dist\/cloud\/db\/copy-to-postgres-cli.js --from \/copy\/pglite --to-env COPY_TARGET_URL/);
    // The cloud: same ports, on ml-net, on PostgreSQL.
    expect(cloudState(h)).toBe('true');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pg');
    expect(cloudState(h, 'meta-lister-cloud', 'net')).toBe('ml-net');
    expect(cloudState(h, 'meta-lister-cloud', 'ports')).toBe('8443:8443 127.0.0.1:8480:8480');
    // h, part 1: held on the --internal hold network that only PostgreSQL also joins, with no published port and never
    // on ml-net (which reaches the internet: GHL, webhooks, the dealer feeds).
    const runs = cloudRuns(c);
    expect(runs, c).toHaveLength(2);
    expect(runs[0]).toMatch(/^docker run -d --name meta-lister-cloud --restart unless-stopped --init --network ml-hold-net -v /);
    expect(runs[0]).not.toMatch(/ -p |--publish|ml-net/);
    expect(c.indexOf('docker network create --internal ml-hold-net\n')).toBeGreaterThan(c.indexOf('--from /copy/pglite'));
    expect(c.indexOf('docker network connect ml-hold-net meta-lister-postgres\n')).toBeGreaterThan(c.indexOf('docker network create --internal ml-hold-net\n'));
    expect(c.indexOf(runs[0]!)).toBeGreaterThan(c.indexOf('docker network connect ml-hold-net meta-lister-postgres\n'));
    // h, part 2: the marker, then reopened on ml-net with the ports; then PostgreSQL leaves the hold network, which goes.
    expect(runs[1]).toMatch(/^docker run -d --name meta-lister-cloud --restart unless-stopped --init --network ml-net -p 8443:8443 -p 127\.0\.0\.1:8480:8480 /);
    expect(runs[1]).not.toMatch(/ml-hold-net/);
    expect(c.indexOf(runs[1]!)).toBeGreaterThan(c.indexOf(runs[0]!));
    expect(c.indexOf('docker network disconnect ml-hold-net meta-lister-postgres\n')).toBeGreaterThan(c.indexOf(runs[1]!));
    expect(c.indexOf('docker network rm ml-hold-net\n')).toBeGreaterThan(c.indexOf('docker network disconnect ml-hold-net meta-lister-postgres\n'));
    expect(existsSync(path.join(h.state, 'n', 'ml-hold-net'))).toBe(false);
    expect(cloudState(h, 'meta-lister-postgres', 'net')).toBe('ml-net');
    expect(read(path.join(h.disk, 'meta-lister', 'cutover', T, 'production-reopened'))).toContain('production work reopened on PostgreSQL');
    // backup.sh's lock, held from the start (before the stop), let go of before step i's pg-backup.sh takes it.
    expect(c.indexOf('flock -n 9\n')).toBeGreaterThanOrEqual(0);
    expect(c.indexOf('flock -n 9\n')).toBeLessThan(c.indexOf('docker stop -t 30 meta-lister-cloud'));
    expect(c.indexOf('flock -u 9\n')).toBeGreaterThan(c.indexOf(runs[1]!));
    expect(c.indexOf('flock -u 9\n')).toBeLessThan(c.indexOf('pg-backup live'));
    expect(read(path.join(h.pilot, 'backup.lock'))).toBe('');
    expect(read(path.join(h.pilot, 'cloud.env'))).toBe(`${env}DATABASE_URL=postgres://metalister:${pw}@meta-lister-postgres:5432/metalister\n`);
    expect(read(path.join(h.pilot, 'cloud.env.pre-cutover-' + T))).toBe(env);
    expect(read(path.join(h.pilot, 'cloud-run.args'))).toContain('arg --network\narg ml-net\n');
    expect(read(path.join(h.pilot, `cloud-run.args.pre-cutover-${T}`))).toContain('arg --network\narg bridge\n');
    expect(existsSync(path.join(h.pilot, 'data', 'pglite'))).toBe(false);
    expect(existsSync(path.join(h.pilot, 'data', `pglite.pre-cutover-${T}`, 'PG_VERSION'))).toBe(true);
    // The records on the backup disk.
    const cut = path.join(h.disk, 'meta-lister', 'cutover');
    expect(read(path.join(cut, `pre-cutover-${T}`, 'SHA256SUMS'))).toMatch(/\.\/pglite\/PG_VERSION/);
    expect(read(path.join(cut, T, 'copy-report.json'))).toContain('"outcome":"match"');
    expect(read(path.join(cut, T, 'jobs-at-cutover.txt'))).toBe('job-create-1 1\njob-reply-2 0\n');
    expect(read(path.join(cut, T, 'baseline', 'summary.txt'))).toBe(`${SUMMARY}inventory_runs_running 0\n`);
    expect(read(path.join(cut, T, 'timings.txt'))).toMatch(/^c .*\d+$/m);
    expect(readdirSync(h.pilot).filter((f) => f.startsWith('cutover-work-'))).toEqual([]);
    // Backups paused and put back; one pg-backup.sh ran afterwards.
    expect(c.match(/^crontab write/gm)).toHaveLength(2);
    expect(read(path.join(h.state, 'crontab'))).toBe(crontab);
    expect(c).toContain('pg-backup live meta-lister-postgres');
    expect(c.indexOf('pg-backup live')).toBeGreaterThan(c.indexOf('docker run -d --name meta-lister-cloud'));
    const hist = read(path.join(h.pilot, 'upgrade-history.log'));
    expect(hist).toMatch(new RegExp(`cutover ${T} image=meta-lister-pilot:abc1234 result=started`));
    expect(hist).toMatch(new RegExp(`cutover-reopened ${T}\n`));
    expect(hist).toMatch(new RegExp(`cutover ${T} image=meta-lister-pilot:abc1234 result=ok stop_seconds=\\d+`));
    noSecret(h, r, [pw]);
  });

  const refusals: [string, string, (h: Host) => Record<string, string> | void, RegExp][] = [
    ['data/pglite is missing', 'cutover --yes', (h) => rmSync(path.join(h.pilot, 'data', 'pglite', 'PG_VERSION')), /data\/pglite/],
    ['an earlier cutover left data/pglite.pre-cutover-*', 'cutover --yes', (h) => put(path.join(h.pilot, 'data', 'pglite.pre-cutover-20261201-071000', 'PG_VERSION'), '18\n'), /pre-cutover/],
    ['the cloud is already configured for PostgreSQL', 'cutover --yes', (h) => put(path.join(h.pilot, 'cloud.env'), 'DATABASE_URL=postgres://x\n'), /already configured for PostgreSQL/],
    ['the cloud is not running', 'cutover --yes', (h) => put(path.join(h.state, 'c', 'meta-lister-cloud', 'running'), 'false\n'), /not running/],
    ['the cloud runs on another network', 'cutover --yes', (h) => { put(path.join(h.pilot, 'cloud-run.args'), read(path.join(h.pilot, 'cloud-run.args')).replace('arg bridge', 'arg other-net')); }, /--network other-net/],
    ['the running image is not the one in cloud-run.args', 'cutover --yes', (h) => put(path.join(h.state, 'c', 'meta-lister-cloud', 'imageid'), `sha256:${'9'.repeat(64)}\n`), /image/],
    ['the image has no copy tool', 'cutover --yes', () => ({ STUB_NO_COPY_TOOL: '1' }), /copy tool/],
    ['PostgreSQL publishes a port', 'cutover --yes', (h) => put(path.join(h.state, 'c', 'meta-lister-postgres', 'ports'), '5432:5432 '), /port/],
    ['the password file is readable by others', 'cutover --yes', () => ({ STUB_MODE: '644' }), /mode 644/],
    ['the database already holds rows', 'cutover --yes', (h) => put(path.join(h.state, 'pg', 'meta-lister-postgres', 'rows'), '7\n'), /holds 7 rows/],
    ['B1 is not installed', 'cutover --yes', (h) => put(path.join(h.pilot, 'backup.sh'), '#!/usr/bin/env bash\n# the PGlite backup\n'), /B1/],
    ['the SSD is short of space', 'cutover --yes', () => ({ STUB_DF_SSD_KB: '1000' }), /SSD/],
    ['the backup disk is not mounted', 'cutover --yes', () => ({ STUB_MOUNTED: '0' }), /not mounted/],
    ['the backup disk is short of space', 'cutover --yes', () => ({ STUB_DF_DISK_KB: '1000' }), /backup disk/],
    ['the founder does not type CUTOVER', 'cutover', () => undefined, /not confirmed/],
    ['a job is CLAIMED', 'cutover --yes', () => ({ STUB_JOBS_CLAIMED: '1' }), /1 job CLAIMED/],
    ['a job is SENDING', 'cutover --yes', () => ({ STUB_JOBS_SENDING: '2' }), /2 jobs SENDING/],
    ['the admin API does not answer', 'cutover --yes', () => ({ STUB_API_DOWN: '1' }), /did not answer/],
    ['an inventory run is RUNNING', 'cutover --yes', () => ({ STUB_INVENTORY_RUNNING: '1' }), /inventory run/],
    ['a backup holds backup.lock', 'cutover --yes', () => ({ STUB_BACKUP_LOCK_HELD: '1' }), /backup\.lock/],
    ['a leftover hold network is not --internal', 'cutover --yes', (h) => put(path.join(h.state, 'n', 'ml-hold-net'), 'false\n'), /ml-hold-net .*--internal/],
    ['--rehearsal-dir is given without --dry-run', 'cutover --yes --rehearsal-dir "$REHEARSAL"', () => undefined, /--rehearsal-dir .*--dry-run/],
    ['--from-backup is given without --dry-run', 'cutover --yes --from-backup 20261213-060001', () => undefined, /--from-backup .*--dry-run/],
    ['a value flag comes last with no value', 'cutover --yes --from-backup', () => undefined, /--from-backup needs a value/],
    ['a value flag is followed by another flag', 'cutover --rehearsal-dir --dry-run', () => undefined, /--rehearsal-dir needs a value/],
  ];
  it.each(refusals)('refuses and changes nothing when %s', SCRIPT_TESTS, (_why, args, setup, message) => {
    const h = host();
    seedPg(h);
    const env = setup(h) ?? {};
    const pilot = snapshot(h.pilot);
    const disk = snapshot(h.disk);
    const crontab = read(path.join(h.state, 'crontab'));
    const r = run(h, args, { env, input: 'no\n' });
    expect(r.status, both(r)).toBe(2);
    expect(r.stderr).toMatch(/REFUSED: /);
    expect(r.stderr).toMatch(message);
    expect(calls(h)).not.toMatch(CHANGING);
    expect(snapshot(h.pilot)).toEqual(pilot);
    expect(snapshot(h.disk)).toEqual(disk);
    expect(read(path.join(h.state, 'crontab'))).toBe(crontab);
    expect(cloudState(h)).toBe(_why === 'the cloud is not running' ? 'false' : 'true');
    noSecret(h, r);
  });

  it('a failure at f (the copy) starts the old cloud again on its untouched data/', SCRIPT_TESTS, () => {
    const h = host();
    seedPg(h);
    const env = read(path.join(h.pilot, 'cloud.env'));
    const args = read(path.join(h.pilot, 'cloud-run.args'));
    const crontab = read(path.join(h.state, 'crontab'));
    const r = run(h, 'cutover --yes', { env: { STUB_COPY_EXIT: '1' } });
    expect(r.status, both(r)).toBe(1);
    expect(cloudState(h)).toBe('true');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pglite');
    expect(calls(h)).toContain('docker start meta-lister-cloud');
    expect(existsSync(path.join(h.pilot, 'data', 'pglite', 'PG_VERSION'))).toBe(true);
    expect(read(path.join(h.pilot, 'cloud.env'))).toBe(env);
    expect(read(path.join(h.pilot, 'cloud-run.args'))).toBe(args);
    expect(readdirSync(h.pilot).filter((f) => f.startsWith('cutover-work-'))).toEqual([]);
    expect(read(path.join(h.state, 'crontab'))).toBe(crontab);
    noSecret(h, r);
  });

  it('a failure at h (the start on PostgreSQL) takes no automatic action and names the rollback', SCRIPT_TESTS, () => {
    const h = host();
    seedPg(h);
    const crontab = read(path.join(h.state, 'crontab'));
    const r = run(h, 'cutover --yes', { env: { STUB_CLOUD_FAIL: '1' } });
    expect(r.status, both(r)).toBe(1);
    const T = lastStamp(h);
    expect(both(r)).toContain(`pg-cutover.sh rollback --to ${T}`);
    expect(existsSync(path.join(h.pilot, 'data', `pglite.pre-cutover-${T}`))).toBe(true);
    expect(calls(h)).not.toContain('docker start meta-lister-cloud');
    expect(existsSync(path.join(h.disk, 'meta-lister', 'cutover', T, 'production-reopened'))).toBe(false);
    expect(existsSync(path.join(h.state, 'c', 'meta-lister-cloud'))).toBe(false);
    expect(read(path.join(h.state, 'crontab'))).toBe(crontab);
    noSecret(h, r);
  });

  it('a failure in h, part 1 (held) stops and removes the held cloud, so nothing keeps running; no marker, so a rollback stays allowed', SCRIPT_TESTS, () => {
    const h = host();
    seedPg(h);
    const r = run(h, 'cutover --yes', { env: { STUB_NO_LOCK: '1' } });
    expect(r.status, both(r)).toBe(1);
    const T = lastStamp(h);
    const c = calls(h);
    const runs = cloudRuns(c);
    // The held cloud ran (on the hold network only), failed the lock check, then was stopped and removed.
    expect(runs, c).toHaveLength(1);
    expect(runs[0]).toMatch(/--network ml-hold-net /);
    expect(runs[0]).not.toMatch(/ -p |ml-net/);
    const after = c.slice(c.indexOf(runs[0]!));
    expect(after).toContain('docker stop -t 30 meta-lister-cloud\n');
    expect(after.indexOf('docker rm meta-lister-cloud\n')).toBeGreaterThan(after.indexOf('docker stop -t 30 meta-lister-cloud\n'));
    expect(existsSync(path.join(h.state, 'c', 'meta-lister-cloud'))).toBe(false);
    expect(c).not.toContain('docker start meta-lister-cloud');
    // PostgreSQL keeps running on ml-net; the hold network is gone.
    expect(cloudState(h, 'meta-lister-postgres')).toBe('true');
    expect(cloudState(h, 'meta-lister-postgres', 'net')).toBe('ml-net');
    expect(existsSync(path.join(h.state, 'n', 'ml-hold-net'))).toBe(false);
    expect(existsSync(path.join(h.disk, 'meta-lister', 'cutover', T, 'production-reopened'))).toBe(false);
    expect(read(path.join(h.pilot, 'upgrade-history.log'))).not.toMatch(/cutover-reopened/);
    expect(r.stderr).toMatch(/held cloud .*stopped and removed/);
    expect(both(r)).toContain(`pg-cutover.sh rollback --to ${T}`);
    noSecret(h, r);
  });

  it('reuses a leftover --internal hold network, with PostgreSQL still attached, and removes it at the end', SCRIPT_TESTS, () => {
    const h = host();
    seedPg(h);
    put(path.join(h.state, 'n', 'ml-hold-net'), 'true\n');
    put(path.join(h.state, 'c', 'meta-lister-postgres', 'net'), 'ml-net ml-hold-net\n');
    const r = run(h, 'cutover --yes');
    expect(r.status, both(r)).toBe(0);
    const c = calls(h);
    expect(c).not.toContain('docker network create');
    expect(c).not.toContain('docker network connect');
    expect(cloudRuns(c)[0]).toMatch(/--network ml-hold-net /);
    expect(r.stdout).toMatch(/ml-hold-net .*reused/);
    expect(existsSync(path.join(h.state, 'n', 'ml-hold-net'))).toBe(false);
    expect(cloudState(h, 'meta-lister-postgres', 'net')).toBe('ml-net');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pg');
    expect(cloudState(h, 'meta-lister-cloud', 'net')).toBe('ml-net');
  });
});

describe('pg-cutover.sh --dry-run (STUB)', () => {
  it('install, cutover and rollback on the rehearsal names only, the live folder byte-identical, each step timed', SCRIPT_TESTS, () => {
    const h = host();
    const pilot = snapshot(h.pilot);
    const disk = snapshot(h.disk);
    const crontab = read(path.join(h.state, 'crontab'));
    const i = run(h, 'install --dry-run --rehearsal-dir "$REHEARSAL"');
    expect(i.status, both(i)).toBe(0);
    const c = run(h, 'cutover --dry-run --rehearsal-dir "$REHEARSAL"');
    expect(c.status, both(c)).toBe(0);
    for (const step of ['a', 'c', 'd', 'e', 'f', 'g', 'h']) expect(c.stdout).toMatch(new RegExp(`step ${step} [^\\n]*: \\d+ s`));
    expect(c.stdout).toMatch(/cloud down \(c to h\): \d+ s/);
    expect(cloudState(h, 'ml-rehearsal-cloud', 'db')).toBe('pg');
    expect(cloudState(h, 'ml-rehearsal-cloud', 'net')).toBe('ml-rehearsal-net');
    expect(cloudState(h, 'ml-rehearsal-cloud', 'ports')).toBe('');
    // h held on the rehearsal's own --internal hold network, then removed.
    const cc = calls(h);
    const runs = cloudRuns(cc, 'ml-rehearsal-cloud');
    expect(runs.some((l) => / --network ml-rehearsal-hold-net /.test(l)), cc).toBe(true);
    expect(cc).toContain('docker network create --internal ml-rehearsal-hold-net\n');
    expect(cc).toContain('docker network rm ml-rehearsal-hold-net\n');
    // Step i: pg-backup.sh is not run on a rehearsal (no backups/ on a backup disk there, and it wants MIN_FREE_GB 50).
    expect(c.stdout).toMatch(/step i [^\n]*skipped on a dry run/);
    expect(cc).not.toMatch(/^pg-backup /m);
    // The dry run takes no lock in the live folder (it only reads it).
    expect(cc).not.toMatch(/^flock /m);
    const reh = path.join(path.dirname(h.rehearsal), 'rehearsal');
    expect(read(path.join(reh, 'cloud.env'))).toMatch(/^DATABASE_URL=postgres:\/\/metalister:[0-9a-f]{48}@ml-rehearsal-pg:5432\/metalister\n$/);
    const r = run(h, 'rollback --dry-run --rehearsal-dir "$REHEARSAL"');
    expect(r.status, both(r)).toBe(0);
    expect(cloudState(h, 'ml-rehearsal-cloud', 'db')).toBe('pglite');
    expect(r.stdout).toMatch(/rollback [^\n]*: \d+ s/);
    expect(existsSync(path.join(reh, 'data', 'pglite', 'PG_VERSION'))).toBe(true);
    expect(readdirSync(path.join(reh, 'cutover')).filter((d) => existsSync(path.join(reh, 'cutover', d, 'production-reopened')))).toEqual([]);
    const all = calls(h);
    for (const live of LIVE_NAMES) expect(all).not.toMatch(live);
    expect(all).not.toMatch(/^crontab write/m);
    expect(snapshot(h.pilot)).toEqual(pilot);
    expect(snapshot(h.disk)).toEqual(disk);
    expect(read(path.join(h.state, 'crontab'))).toBe(crontab);
    expect(cloudState(h)).toBe('true');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pglite');
    noSecret(h, c, [read(path.join(reh, 'postgres-password')).trim()]);
  });
});

describe('pg-cutover.sh rollback (STUB; the boundary is the owner decision of 2026-12-14)', () => {
  /** A cutover to the end: production work reopened on PostgreSQL, so the marker exists. */
  function cutOver(): { h: Host; T: string; env: string; args: string } {
    const h = host();
    seedPg(h);
    const env = read(path.join(h.pilot, 'cloud.env'));
    const args = read(path.join(h.pilot, 'cloud-run.args'));
    const r = run(h, 'cutover --yes');
    expect(r.status, both(r)).toBe(0);
    return { h, T: lastStamp(h), env, args };
  }
  /** A cutover that failed in h, part 1: the held cloud was stopped and removed, no marker; PostgreSQL holds the copy. */
  function held(): { h: Host; T: string; env: string; args: string } {
    const h = host();
    seedPg(h);
    const env = read(path.join(h.pilot, 'cloud.env'));
    const args = read(path.join(h.pilot, 'cloud-run.args'));
    const r = run(h, 'cutover --yes', { env: { STUB_NO_LOCK: '1' } });
    expect(r.status, both(r)).toBe(1);
    const T = lastStamp(h);
    expect(existsSync(path.join(h.disk, 'meta-lister', 'cutover', T, 'production-reopened'))).toBe(false);
    expect(existsSync(path.join(h.state, 'c', 'meta-lister-cloud'))).toBe(false);
    return { h, T, env, args };
  }
  /** The cloud container as the stub keeps it: "none", or "<running> <db>". */
  const cloudNow = (h: Host) => (existsSync(path.join(h.state, 'c', 'meta-lister-cloud')) ? `${cloudState(h)} ${cloudState(h, 'meta-lister-cloud', 'db')}` : 'none');
  /** A refusal: exit 2, no changing call, the folders and the cloud as they were. */
  function refusedUnchanged(h: Host, r: Result, message: RegExp, before: { pilot: Record<string, string>; disk: Record<string, string>; calls: number; cloud: string }) {
    expect(r.status, both(r)).toBe(2);
    expect(r.stderr).toMatch(message);
    expect(calls(h).slice(before.calls)).not.toMatch(CHANGING);
    expect(snapshot(h.pilot)).toEqual(before.pilot);
    expect(snapshot(h.disk)).toEqual(before.disk);
    expect(cloudNow(h)).toBe(before.cloud);
  }
  const picture = (h: Host) => ({ pilot: snapshot(h.pilot), disk: snapshot(h.disk), calls: calls(h).length, cloud: cloudNow(h) });

  it('refuses after the marker even when no attempt count changed, and changes nothing', SCRIPT_TESTS, () => {
    const { h } = cutOver();
    const before = picture(h);
    expect(before.cloud).toBe('true pg');
    const r = run(h, 'rollback --yes');
    refusedUnchanged(h, r, /REFUSED: production work reopened on PostgreSQL.*reconciliation.*separate founder approval/, before);
    const r2 = run(h, 'rollback --yes --i-checked-claims');
    expect(r2.status).toBe(2);
    expect(r2.stderr).toMatch(/unknown argument/);
  });

  it('before the marker: puts back the pre-cutover settings and data/pglite and starts the cloud on PGlite, leaving PostgreSQL for a founder', SCRIPT_TESTS, () => {
    const { h, T, env, args } = held();
    const r = run(h, 'rollback --yes');
    expect(r.status, both(r)).toBe(0);
    expect(read(path.join(h.pilot, 'cloud.env'))).toBe(env);
    expect(read(path.join(h.pilot, 'cloud-run.args'))).toBe(args);
    expect(read(path.join(h.pilot, `cloud.env.postgres-${T}`))).toContain('DATABASE_URL=');
    expect(existsSync(path.join(h.pilot, 'data', 'pglite', 'PG_VERSION'))).toBe(true);
    expect(existsSync(path.join(h.pilot, 'data', `pglite.pre-cutover-${T}`))).toBe(false);
    expect(cloudState(h)).toBe('true');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pglite');
    expect(cloudState(h, 'meta-lister-cloud', 'net')).toBe('bridge');
    expect(cloudState(h, 'meta-lister-postgres')).toBe('true');
    expect(read(path.join(h.pilot, 'upgrade-history.log'))).toMatch(new RegExp(`rollback-cutover ${T} result=ok`));
    expect(r.stdout).toMatch(/meta-lister-postgres and its volume meta-lister-pg are left/);
    noSecret(h, r);
  });

  it('before the marker, refuses when any listing or reply attempt advanced or PostgreSQL cannot tell, and changes nothing', SCRIPT_TESTS, () => {
    const { h } = held();
    const jobs = path.join(h.state, 'pg', 'meta-lister-postgres', 'jobs');
    put(jobs, 'job-create-1 2\njob-reply-2 0\n');
    let before = picture(h);
    refusedUnchanged(h, run(h, 'rollback --yes'), /REFUSED: .*point of no return.*job-create-1.*reconciliation and a separate founder approval/, before);
    put(jobs, 'job-create-1 1\njob-reply-2 0\njob-new-3 1\n');
    before = picture(h);
    refusedUnchanged(h, run(h, 'rollback --yes'), /job-new-3/, before);
    put(jobs, 'job-create-1 1\njob-reply-2 0\n');
    before = picture(h);
    refusedUnchanged(h, run(h, 'rollback --yes', { env: { STUB_PG_DOWN: '1' } }), /does not answer.*reconciliation/, before);
  });

  it('refuses when the founder does not type ROLLBACK', SCRIPT_TESTS, () => {
    const { h } = held();
    const before = picture(h);
    refusedUnchanged(h, run(h, 'rollback', { input: 'no\n' }), /not confirmed/, before);
  });

  it('rollback --to an older cutover refuses when a later cutover or a later reopen is recorded, and changes nothing', SCRIPT_TESTS, () => {
    const { h, T } = held();
    const history = path.join(h.pilot, 'upgrade-history.log');
    const log = read(history);
    const later = '29991231-235959';
    // A later cutover-reopened line: production work reopened on PostgreSQL after T.
    put(history, `${log}2999-12-31T23:59:59Z cutover-reopened ${later}\n`);
    let before = picture(h);
    refusedUnchanged(h, run(h, `rollback --yes --to ${T}`), new RegExp(`REFUSED: .*${later}.*reopened.*reconciliation.*separate founder approval`), before);
    // A later cutover line: T is not the newest cutover.
    put(history, `${log}2999-12-31T23:59:59Z cutover ${later} image=${CLOUD_IMAGE} result=started\n`);
    before = picture(h);
    refusedUnchanged(h, run(h, `rollback --yes --to ${T}`), new RegExp(`REFUSED: .*not the newest cutover.*${later}`), before);
    // With T the newest and no later reopen, the same command rolls back.
    put(history, log);
    const r = run(h, `rollback --yes --to ${T}`);
    expect(r.status, both(r)).toBe(0);
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pglite');
  });

  it('holds backup.lock for the whole rollback: refuses, changing nothing, while a backup holds it', SCRIPT_TESTS, () => {
    const { h } = held();
    const before = picture(h);
    refusedUnchanged(h, run(h, 'rollback --yes', { env: { STUB_BACKUP_LOCK_HELD: '1' } }), /REFUSED: .*backup\.lock/, before);
    const r = run(h, 'rollback --yes');
    expect(r.status, both(r)).toBe(0);
    const c = calls(h).slice(before.calls);
    const lock = c.lastIndexOf('flock -n 9\n');
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(c.indexOf('docker run -d --name meta-lister-cloud'));
  });

  it('refuses --rehearsal-dir or --from-backup without --dry-run, and a value flag with no value, before anything', SCRIPT_TESTS, () => {
    const { h } = held();
    for (const [args, message] of [
      ['rollback --yes --rehearsal-dir "$REHEARSAL"', /--rehearsal-dir .*--dry-run/],
      ['rollback --yes --from-backup 20261213-060001', /--from-backup .*--dry-run/],
      ['rollback --yes --to', /--to needs a value/],
      ['rollback --to --yes', /--to needs a value/],
    ] as const) {
      const before = picture(h);
      const r = run(h, args);
      refusedUnchanged(h, r, message, before);
      expect(calls(h).slice(before.calls), args).toBe('');
    }
  });

  it('copies pglite/ from the pre-cutover backup when the renamed folder no longer matches it', SCRIPT_TESTS, () => {
    const { h, T } = held();
    const original = read(path.join(h.pilot, 'data', `pglite.pre-cutover-${T}`, 'base', '16384', '2619'));
    put(path.join(h.pilot, 'data', `pglite.pre-cutover-${T}`, 'base', '16384', '2619'), 'changed');
    const r = run(h, 'rollback --yes');
    expect(r.status, both(r)).toBe(0);
    expect(r.stdout).toMatch(/does not match/);
    expect(read(path.join(h.pilot, 'data', 'pglite', 'base', '16384', '2619'))).toBe(original);
    expect(read(path.join(h.pilot, 'data', `pglite.mismatch-${T}`, 'base', '16384', '2619'))).toBe('changed');
    expect(cloudState(h, 'meta-lister-cloud', 'db')).toBe('pglite');
  });
});
