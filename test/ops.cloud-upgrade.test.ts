import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * STUB tests for the Option 1b cloud scripts on cloudhost: upgrade-cloud.sh, rollback-cloud.sh, and deploy.sh as a
 * first install (with the backup.sh it writes). This PC has no Docker and never contacts cloudhost: stub `docker`,
 * `curl`, `crontab`, `df` and `sleep` on PATH record every call (one argument per line) and keep a small state (which
 * image meta-lister-cloud runs, whether it runs, testmarket's start time, the crontab, the value each `docker run -e NAME`
 * hands its container). Stub `cp` and `mv` log, then do
 * the real work on a temp HOME laid out like ~/meta-lister-pilot. Every result here is STUB, not a cloudhost run.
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

interface BashResult {
  status: number;
  stdout: string;
  stderr: string;
}

function bash(script: string, timeout = 120_000): BashResult {
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout });
  // A spawn that failed or timed out says so (the assertion messages print stderr) instead of passing as empty output.
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${spawn}` };
}

/**
 * A bash step of the fixture itself (a path, the uid, a file count, two folders' age, a checksum check), never a script
 * under test: those run once through run(). Git Bash can fail to start or time out under full-suite load, and an
 * unchecked empty answer once built the fixture for /meta-lister-pilot, so upgrade-cloud.sh rightly refused "no data/
 * mount" (integration check of restart-signin-durability, 2026-11-19). So the answer must match `valid`, a failed try
 * is run again, and after three the test stops with what bash said.
 */
function ask(script: string, valid: RegExp): string {
  const tries: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = bash(script, 30_000);
    const answer = r.stdout.trim();
    if (r.status === 0 && valid.test(answer)) return answer;
    tries.push(`status ${r.status}, stdout ${JSON.stringify(answer.slice(0, 200))}, stderr ${JSON.stringify(r.stderr.trim().slice(-300))}`);
  }
  throw new Error(`fixture step ${JSON.stringify(script)} gave no valid answer in 3 tries: ${tries.join(' | ')}`);
}

const tmp = () => mkdtempSync(path.join(tmpdir(), 'meta-lister-upgrade-'));
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** The path as the scripts see it in bash. */
const canon = (dir: string) => ask(`cd ${quote(posix(dir))} && pwd -P`, /^\/[^\n]*$/);

const LAN_IP = '192.168.50.23';
const OLD = 'meta-lister-pilot:6f6b6ea';
const OLD_ID = `sha256:${'1'.repeat(64)}`;
const COMMIT = 'abc1234def5678';
const NEW = 'meta-lister-pilot:abc1234';
const NEW_ID = `sha256:${'2'.repeat(64)}`;
const TM_ID = `${'7'.repeat(64)}`;
const TM_STARTED = '2026-11-10T08:00:00.123456789Z';
const SECRETS: Record<string, string> = {
  PILOT_ADMIN_EMAIL: 'ops@example.test',
  PILOT_ADMIN_PASSWORD: 'adminPw7Qz1Lm9XcV2bN4kR8tY6',
  PILOT_TENANT_ADMIN_EMAIL: 'ops+dealer@example.test',
  PILOT_TENANT_ADMIN_PASSWORD: 'tenantPw3Hj5Kd8Wq1Zx7Cv2Bn9M',
  TESTMARKET_CONTROL_TOKEN: 'tmToken9Pl2Ok4Ij6Uh8Yg1Tf3Rd5Es7Wa0Qz',
  PILOT_TESTMARKET_PASSWORD: 'testPw5Rt7Yu9Io2Pa4Sd6Fg8Hj1',
};
const SECRET_VALUES = ['PILOT_ADMIN_PASSWORD', 'PILOT_TENANT_ADMIN_PASSWORD', 'TESTMARKET_CONTROL_TOKEN', 'PILOT_TESTMARKET_PASSWORD'].map((k) => SECRETS[k]!);
const SESSION_TOKEN = 'stubSessionToken4Gh7Jk9Lm2Np5Qr8';
const CLOUD_CMD = ['node', '--disable-warning=ExperimentalWarning', '--enable-source-maps', 'dist/cloud/main.js'];
const END = '--- end of call ---';

const DOCKER_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
S="$STUB_STATE"
last="\${@: -1}"
nosuch() { echo "Error: No such object: $1" >&2; exit 1; }
odd() { echo "stub docker: unexpected call: $*" >&2; exit 1; }
img_id() { awk -v t="$1" '$1 == t || $2 == t { print $2; exit }' "$S/images"; }
listed() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
case "\${1:-}" in
  inspect)
    [ "\${2:-}" = -f ] || odd "$@"
    f="$3"
    case "$last" in
      meta-lister-cloud)
        [ -f "$S/cloud.image" ] || nosuch "$last"
        image="$(cat "$S/cloud.image")"
        case "$f" in
          *PortBindings*) cat "$S/derive" ;;
          '{{.State.Running}}') cat "$S/cloud.running" ;;
          '{{.Config.Image}}') echo "$image" ;;
          '{{.Image}}') img_id "$image" ;;
          '{{.Id}}') echo "$(printf 'c%.0s' {1..64})" ;;
          '{{range .Config.Env}}{{println .}}{{end}}') cat "$S/cloud.env-lines" 2>/dev/null || true ;;
          *) odd "$@" ;;
        esac ;;
      # PostgreSQL (#517): the database container the cloud's DATABASE_URL names.
      meta-lister-postgres)
        [ -f "$S/pg.running" ] || nosuch "$last"
        case "$f" in
          '{{.State.Running}}') cat "$S/pg.running" ;;
          *) odd "$@" ;;
        esac ;;
      meta-lister-testmarket)
        [ -f "$S/tm.started" ] || nosuch "$last"
        case "$f" in
          '{{.State.Running}}') echo "\${STUB_TM_RUNNING:-true}" ;;
          '{{.Id}} {{.State.StartedAt}}') echo "${TM_ID} $(cat "$S/tm.started")" ;;
          '{{.Id}}') echo '${TM_ID}' ;;
          *) odd "$@" ;;
        esac ;;
      *) nosuch "$last" ;;
    esac ;;
  image)
    [ "\${2:-}" = inspect ] && [ "\${3:-}" = -f ] || odd "$@"
    id="$(img_id "$last")"
    [ -n "$id" ] || { echo "Error: No such image: $last" >&2; exit 1; }
    case "$4" in
      '{{.Id}}') echo "$id" ;;
      *Entrypoint*) printf '%s\\n' '["docker-entrypoint.sh"]' /app PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin NODE_VERSION=22.17.1 YARN_VERSION=1.22.22 ;;
      *) odd "$@" ;;
    esac ;;
  build)
    echo "stub docker: building $4" >&2
    [ -f "$last/package.json" ] || { echo "stub docker: no package.json in the build context $last" >&2; exit 1; }
    [ -z "\${STUB_BUILD_FAIL:-}" ] || { echo 'stub docker: build failed (npm ci)' >&2; exit 1; }
    echo "$4 \${STUB_BUILD_ID:-${NEW_ID}}" >>"$S/images"
    echo "\${STUB_BUILD_ID:-${NEW_ID}}" ;;
  run)
    args=("$@")
    name=''
    mount=''
    envfile=''
    published=false
    network=default
    byname=()
    i=1
    while [ "$i" -lt "$#" ] && [[ "\${args[$i]}" == -* ]]; do
      case "\${args[$i]}" in
        --name) name="\${args[$((i + 1))]}"; i=$((i + 2)) ;;
        -v) [[ "\${args[$((i + 1))]}" != *:/data ]] || mount="\${args[$((i + 1))]%:/data}"; i=$((i + 2)) ;;
        -e) [[ "\${args[$((i + 1))]}" == *=* ]] || byname+=("\${args[$((i + 1))]}"); i=$((i + 2)) ;;
        --env-file) envfile="\${args[$((i + 1))]}"; i=$((i + 2)) ;;
        -p) published=true; i=$((i + 2)) ;;
        --network) network="\${args[$((i + 1))]}"; i=$((i + 2)) ;;
        --restart | --user | --log-driver | --log-opt | --entrypoint) i=$((i + 2)) ;;
        *) i=$((i + 1)) ;;
      esac
    done
    # A user-defined network must exist (docker network create), as docker requires.
    case "$network" in default | bridge | host | none) ;; *) [ -f "$S/net/$network" ] || { echo "docker: Error response from daemon: network $network not found" >&2; exit 125; } ;; esac
    image="\${args[$i]}"
    if [ -n "$mount" ]; then { echo "== $image"; (cd "$mount" && find . -type f | LC_ALL=C sort); } >>"$STUB_SEEN"; fi
    # "-e NAME" hands the container the value of NAME in docker's own environment: record what that value is.
    for e in \${byname[@]+"\${byname[@]}"}; do printf '%s %s=%s\\n' "$name" "$e" "\${!e-<unset>}" >>"$S/run-env"; done
    case "$name" in
      meta-lister-cloud)
        [ ! -f "$S/cloud.image" ] || { echo 'docker: Error response from daemon: Conflict. The container name "/meta-lister-cloud" is already in use' >&2; exit 125; }
        [ -n "$(img_id "$image")" ] || { echo "Unable to find image '$image' locally" >&2; exit 125; }
        # #531: each start of the cloud, with what upgrade-history.log said last at that moment (image|published|network|line).
        printf '%s|%s|%s|%s\\n' "$image" "$published" "$network" "$(tail -n 1 "$HOME/meta-lister-pilot/upgrade-history.log" 2>/dev/null || true)" >>"$S/run-history"
        # The new code migrates the data folder: a file it writes there tells migrated data from the backup.
        if [ "$image" = "\${STUB_NEW_TAG:-}" ] && [ -n "$mount" ]; then echo migrated >"$mount/migrated-by-new"; fi
        if listed "$image" "\${STUB_RUN_FAIL:-}"; then echo 'docker: Error response from daemon: stub start failure' >&2; exit 125; fi
        # PostgreSQL (#517): the container gets DATABASE_URL from its --env-file; pg-runs says which database each image
        # started on, and the new code migrates that database (new-brings) and writes to it.
        url=''
        if [ -n "$envfile" ] && [ -f "$envfile" ]; then url="$(sed -n 's/^[[:space:]]*DATABASE_URL=//p' "$envfile" | tail -n 1)"; fi
        if [ -n "$url" ]; then
          db="\${url##*/}"
          db="\${db%%\\?*}"
          printf 'PATH=/usr/local/bin\\nDATABASE_URL=%s\\n' "$url" >"$S/cloud.env-lines"
          echo "$image $db" >>"$S/pg-runs"
          if [ "$image" = "\${STUB_NEW_TAG:-}" ] && [ -f "$S/pgdb/$db" ]; then
            if [ -f "$S/new-brings" ]; then
              while IFS= read -r m; do grep -qxF "$m" "$S/pgdb/$db" || echo "$m" >>"$S/pgdb/$db"; done <"$S/new-brings"
            fi
            echo 'row written-by-new' >>"$S/pgdb/$db"
          fi
        else
          : >"$S/cloud.env-lines"
        fi
        echo "$published" >"$S/cloud.published"
        echo "$network" >"$S/cloud.network"
        case "$network" in default | bridge | host | none) ;; *) echo "$name" >>"$S/net/$network" ;; esac
        echo "$image" >"$S/cloud.image"
        if listed "$image" "\${STUB_MIGRATE_FAIL:-}"; then echo false >"$S/cloud.running"; else echo true >"$S/cloud.running"; fi
        printf 'c%.0s' {1..64}; echo ;;
      meta-lister-testmarket) date +%s%N >"$S/tm.started"; echo '${TM_ID}' ;;
      # The journald probe (#472): a throwaway container (--rm, no name); STUB_JOURNALD_PROBE_FAIL makes it fail the way
      # docker fails when the driver cannot log.
      '')
        [ "\${2:-}" = --rm ] || odd "$@"
        [ -n "$(img_id "$image")" ] || { echo "Unable to find image '$image' locally" >&2; exit 125; }
        [ -z "\${STUB_JOURNALD_PROBE_FAIL:-}" ] || { echo 'docker: Error response from daemon: failed to create task for container: failed to initialize logging driver: journald is not enabled on this host' >&2; exit 125; }
        echo 'v22.17.1' ;;
      *) odd "$@" ;;
    esac ;;
  logs)
    [ "$last" = meta-lister-cloud ] || odd "$@"
    [ -f "$S/cloud.image" ] || nosuch "$last"
    image="$(cat "$S/cloud.image")"
    if listed "$image" "\${STUB_MIGRATE_FAIL:-}"; then echo '{"level":"error","msg":"migration 0012_stub failed","error":"stub"}'; exit 0; fi
    [ "$(cat "$S/cloud.running")" = true ] || exit 0
    # #531: STUB_LISTENING_NO_MIGRATIONS=<image>: a "cloud listening" line without its migrations_applied.
    if listed "$image" "\${STUB_LISTENING_NO_MIGRATIONS:-}"; then echo '{"level":"info","msg":"cloud listening","url":"https://0.0.0.0:8443","db":"pglite","tls":true}'; exit 0; fi
    if [ "$image" = "\${STUB_NEW_TAG:-}" ]; then m='["0012_stub"]'; else m='[]'; fi
    echo "{\\"level\\":\\"info\\",\\"msg\\":\\"cloud listening\\",\\"url\\":\\"https://0.0.0.0:8443\\",\\"db\\":\\"pglite\\",\\"migrations_applied\\":$m,\\"tls\\":true}" ;;
  stop)
    case "$last" in
      meta-lister-cloud)
        [ -f "$S/cloud.image" ] || nosuch "$last"
        # #531: STUB_STOP_FAIL=<image>: stopping a cloud that runs that image fails (it keeps running).
        if listed "$(cat "$S/cloud.image")" "\${STUB_STOP_FAIL:-}"; then echo 'Error response from daemon: stub stop failure' >&2; exit 1; fi
        echo false >"$S/cloud.running" ;;
      *) odd "$@" ;;
    esac
    echo "$last" ;;
  start)
    [ "$last" = meta-lister-cloud ] || odd "$@"
    [ -f "$S/cloud.image" ] || nosuch "$last"
    echo true >"$S/cloud.running"
    echo "$last" ;;
  rm)
    case "$last" in
      meta-lister-cloud)
        if [ ! -f "$S/cloud.image" ]; then [ "\${2:-}" = -f ] && exit 0; nosuch "$last"; fi
        [ "\${2:-}" = -f ] || [ "$(cat "$S/cloud.running")" = false ] || { echo 'Error: You cannot remove a running container' >&2; exit 1; }
        rm -f "$S/cloud.image" "$S/cloud.running" "$S/cloud.env-lines" "$S/cloud.published" "$S/cloud.network"
        for f in "$S"/net/*; do if [ -f "$f" ]; then sed -i '/^meta-lister-cloud$/d' "$f"; fi; done ;;
      meta-lister-testmarket) rm -f "$S/tm.started" ;;
      *) odd "$@" ;;
    esac
    echo "$last" ;;
  # PostgreSQL tools in meta-lister-postgres (#517). State: pgdb/<database> ("migration <id>" and "row <what>" lines),
  # exec-env (what "-e NAME" handed over), pg-sql (SQL the superuser ran). Knobs: STUB_PSQL_FAIL, STUB_DUMP_FAIL,
  # STUB_RESTORE_FAIL.
  exec)
    shift
    byname=()
    while [ $# -gt 0 ] && [[ "$1" == -* ]]; do
      case "$1" in
        -i) shift ;;
        -e) byname+=("$2"); shift 2 ;;
        *) odd exec "$@" ;;
      esac
    done
    c="$1"
    shift
    # The held cloud's own /healthz (#517): its node, over loopback inside the container (STUB_HEALTH_FAIL fails it too).
    if [ "$c" = meta-lister-cloud ]; then
      { [ -f "$S/cloud.image" ] && [ "$(cat "$S/cloud.running")" = true ]; } || { echo "Error response from daemon: container $c is not running" >&2; exit 1; }
      [ "\${1:-}" = node ] && [ "\${2:-}" = -e ] || odd exec "$c" "$@"
      case "\${3:-}" in *"/healthz"*) ;; *) odd exec "$c" "$@" ;; esac
      if listed "$(cat "$S/cloud.image")" "\${STUB_HEALTH_FAIL:-}"; then echo 'healthz 503' >&2; exit 1; fi
      # #531: STUB_TM_RESTART_ON_EXEC: testmarket is restarted (by someone else) while the cloud is held.
      if [ -n "\${STUB_TM_RESTART_ON_EXEC:-}" ]; then date +%s%N >"$S/tm.started"; fi
      exit 0
    fi
    { [ "$c" = meta-lister-postgres ] && [ "$(cat "$S/pg.running" 2>/dev/null || true)" = true ]; } || { echo "Error response from daemon: container $c is not running" >&2; exit 1; }
    for e in \${byname[@]+"\${byname[@]}"}; do printf '%s=%s\\n' "$e" "\${!e-<unset>}" >>"$S/exec-env"; done
    tool="$1"
    shift
    db='' user='' sql='' from_stdin=''
    a=("$@")
    for ((k = 0; k < \${#a[@]}; k++)); do
      case "\${a[$k]}" in
        -d) db="\${a[$((k + 1))]}" ;;
        -U) user="\${a[$((k + 1))]}" ;;
        -c) sql="\${a[$((k + 1))]}" ;;
        -f) from_stdin=1 ;;
      esac
    done
    case "$tool" in
      psql)
        if [ -n "$from_stdin" ]; then sql="$(cat)"; fi
        case "$sql" in
          'SELECT id FROM schema_migrations ORDER BY id')
            [ -z "\${STUB_PSQL_FAIL:-}" ] || { echo 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "metalister"' >&2; exit 2; }
            [ -f "$S/pgdb/$db" ] || { echo "psql: error: FATAL:  database \\"$db\\" does not exist" >&2; exit 2; }
            sed -n 's/^migration //p' "$S/pgdb/$db" | LC_ALL=C sort ;;
          'SELECT pg_database_size(current_database())') echo "\${STUB_PG_DB_BYTES:-4450000000}" ;;
          # The rollback's restore (#517): the database names, the data directory, other sessions, the two renames.
          'SELECT datname FROM pg_database'*) ls "$S/pgdb" | LC_ALL=C sort ;;
          'SHOW data_directory') echo /var/lib/postgresql/data ;;
          # The WAL room a restore needs on top of the database (STUB_PG_MAX_WAL_SIZE, as SHOW prints it: 4GB, 1536MB).
          'SHOW max_wal_size') [ "$user" = postgres ] || odd exec "$c" psql "$sql"; echo "\${STUB_PG_MAX_WAL_SIZE:-1GB}" ;;
          'SELECT count(*) FROM pg_stat_activity'*) echo "\${STUB_PG_SESSIONS:-0}" ;;
          'BEGIN;'*)
            [ "$user" = postgres ] || { echo 'ERROR:  must be owner of database' >&2; exit 1; }
            [ -z "\${STUB_RENAME_FAIL:-}" ] || { echo 'ERROR:  database "metalister" is being accessed by other users' >&2; exit 3; }
            pairs="$(printf '%s\\n' "$sql" | sed -n 's/^ALTER DATABASE \\([a-z0-9_]*\\) RENAME TO \\([a-z0-9_]*\\);$/\\1 \\2/p')"
            [ "$(printf '%s\\n' "$pairs" | wc -l)" -eq 2 ] || odd exec "$c" psql "$sql"
            # One transaction: both renames on a copy, which replaces pgdb only when both worked.
            rm -rf "$S/pgdb.tx"
            /usr/bin/cp -r "$S/pgdb" "$S/pgdb.tx"
            while read -r from to; do
              { [ -f "$S/pgdb.tx/$from" ] && [ ! -f "$S/pgdb.tx/$to" ]; } || { rm -rf "$S/pgdb.tx"; echo "ERROR:  cannot rename $from to $to" >&2; exit 3; }
              /usr/bin/mv "$S/pgdb.tx/$from" "$S/pgdb.tx/$to"
            done <<<"$pairs"
            rm -rf "$S/pgdb"
            /usr/bin/mv "$S/pgdb.tx" "$S/pgdb"
            printf '%s\\n' "$sql" >>"$S/pg-sql" ;;
          'CREATE DATABASE '*)
            [ "$user" = postgres ] || { echo 'ERROR:  permission denied to create database' >&2; exit 1; }
            name="\${sql#CREATE DATABASE }"
            name="\${name%% *}"
            [ ! -f "$S/pgdb/$name" ] || { echo "ERROR:  database \\"$name\\" already exists" >&2; exit 1; }
            : >"$S/pgdb/$name"
            printf '%s\\n' "$sql" >>"$S/pg-sql" ;;
          *) odd exec "$c" psql "$sql" ;;
        esac ;;
      pg_dump)
        [ -z "\${STUB_DUMP_FAIL:-}" ] || { printf 'PGDMP partial'; echo 'pg_dump: error: Dumping the contents of table "vehicle_photos" failed: stub' >&2; exit 1; }
        [ -f "$S/pgdb/$db" ] || { echo "pg_dump: error: database \\"$db\\" does not exist" >&2; exit 1; }
        echo 'PGDMP stub custom archive'
        cat "$S/pgdb/$db" ;;
      pg_restore)
        first=''
        IFS= read -r first || true
        case "$first" in PGDMP*) ;; *) echo 'pg_restore: error: input file does not appear to be a valid archive' >&2; exit 1 ;; esac
        body="$(cat)"
        case " $* " in
          *' --list '*) printf ';\\n; Archive created by the stub\\n' ;;
          *' --exit-on-error '*)
            [ -f "$S/pgdb/$db" ] || { echo "pg_restore: error: FATAL:  database \\"$db\\" does not exist" >&2; exit 1; }
            [ -z "\${STUB_RESTORE_FAIL:-}" ] || { echo 'pg_restore: error: could not execute query: ERROR:  stub failure' >&2; exit 1; }
            printf '%s\\n' "$body" >"$S/pgdb/$db" ;;
          *) odd exec "$c" pg_restore "$@" ;;
        esac ;;
      # The free space of the PostgreSQL volume, measured in the container (STUB_PG_DF_AVAIL_KB).
      df)
        [ "$*" = '-Pk /var/lib/postgresql/data' ] || odd exec "$c" df "$@"
        echo 'Filesystem     1024-blocks      Used Available Capacity Mounted on'
        echo "overlay          999999999   1000000 \${STUB_PG_DF_AVAIL_KB:-50000000}      1% /var/lib/postgresql/data" ;;
      *) odd exec "$c" "$tool" "$@" ;;
    esac ;;
  # Networks (#517: the upgrade's internal hold network). net/<name>: "internal" or "plain", then one member per line.
  network)
    n="\${@: -1}"
    case "\${2:-}" in
      create)
        [ "$#" -eq 4 ] && [ "$3" = --internal ] || odd "$@"
        [ ! -f "$S/net/$n" ] || { echo "Error response from daemon: network with name $n already exists" >&2; exit 1; }
        mkdir -p "$S/net"
        echo internal >"$S/net/$n"
        echo "net-$n" ;;
      inspect) [ -f "$S/net/$n" ] || { echo "Error response from daemon: network $n not found" >&2; exit 1; }; echo "[{\\"Name\\":\\"$n\\"}]" ;;
      connect)
        [ "$#" -eq 4 ] || odd "$@"
        [ -f "$S/net/$3" ] || { echo "Error response from daemon: network $3 not found" >&2; exit 1; }
        [ "$4" = meta-lister-postgres ] && [ -f "$S/pg.running" ] || odd "$@"
        if grep -qxF "$4" "$S/net/$3"; then echo "Error response from daemon: endpoint with name $4 already exists in network $3" >&2; exit 1; fi
        echo "$4" >>"$S/net/$3" ;;
      disconnect)
        net="\${@: -2:1}"
        [ -f "$S/net/$net" ] || { echo "Error response from daemon: network $net not found" >&2; exit 1; }
        grep -qxF "$n" "$S/net/$net" || { echo "Error response from daemon: container $n is not connected to network $net" >&2; exit 1; }
        sed -i "/^$n\\$/d" "$S/net/$net" ;;
      rm)
        [ -f "$S/net/$n" ] || { echo "Error response from daemon: network $n not found" >&2; exit 1; }
        [ "$(wc -l <"$S/net/$n")" -eq 1 ] || { echo "Error response from daemon: error while removing network: network $n has active endpoints" >&2; exit 1; }
        rm -f "$S/net/$n"
        echo "$n" ;;
      *) odd "$@" ;;
    esac ;;
  ps) echo '[meta-lister] meta-lister-cloud: Up 1 second' ;;
  # The log drivers this docker has (#453); STUB_LOG_DRIVERS=fail: docker info fails.
  info)
    [ "\${2:-}" = --format ] || odd "$@"
    [ "\${STUB_LOG_DRIVERS:-}" != fail ] || { echo 'stub docker: info failed' >&2; exit 1; }
    echo "\${STUB_LOG_DRIVERS:-[\\"awslogs\\",\\"journald\\",\\"json-file\\",\\"local\\",\\"syslog\\"]}" ;;
  *) odd "$@" ;;
esac
`;

const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ echo '[curl]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
S="$STUB_STATE"
url="\${@: -1}"
input=''
for a in "$@"; do
  if [ "$a" = @- ] || [ "$a" = - ]; then input="$(cat)"; fi
done
printf '%s\\n--\\n' "$input" >>"$S/curl-stdin"
image="$(cat "$S/cloud.image" 2>/dev/null || true)"
running="$(cat "$S/cloud.running" 2>/dev/null || echo false)"
listed() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
api() {
  [ "$running" = true ] || { echo 'curl: (7) Failed to connect' >&2; exit 7; }
  [ -z "\${STUB_API_DOWN:-}" ] || { echo 'curl: (22) The requested URL returned error: 404' >&2; exit 22; }
}
authorized() { case "$input" in *'Bearer ${SESSION_TOKEN}'*) ;; *) echo 'curl: (22) The requested URL returned error: 401' >&2; exit 22 ;; esac; }
accounts='[{"account_id":"acc_1","tenant_id":"ten_1","status":"READY"},{"account_id":"acc_2","tenant_id":"ten_1","status":"PENDING_ENROLLMENT"}]'
case "$url" in
  https://*:8443/healthz)
    [ "$running" = true ] || { echo 'curl: (7) Failed to connect' >&2; exit 7; }
    # A cloud started with no published port (the held start, #517) cannot be reached from the host.
    [ "$(cat "$S/cloud.published" 2>/dev/null || echo true)" = true ] || { echo 'curl: (7) Failed to connect' >&2; exit 7; }
    # STUB_PORT_HEALTH_FAIL: only this /healthz (through the published port) fails, not the one inside the container.
    if listed "$image" "\${STUB_HEALTH_FAIL:-} \${STUB_PORT_HEALTH_FAIL:-}"; then echo 'curl: (22) The requested URL returned error: 503' >&2; exit 22; fi
    echo '{"ok":true}' ;;
  https://*:8443/v1/admin/login)
    api
    case "$input" in
      *'"email":"${SECRETS['PILOT_ADMIN_EMAIL']}"'*'"password":"${SECRETS['PILOT_ADMIN_PASSWORD']}"'*) echo '{"token":"${SESSION_TOKEN}","expires_at":"2026-11-14T00:00:00Z","role":"platform_admin","tenant_id":null}' ;;
      *) echo 'curl: (22) The requested URL returned error: 401' >&2; exit 22 ;;
    esac ;;
  'https://'*':8443/v1/admin/jobs?state=CLAIMED') api; authorized; echo "\${STUB_JOBS_CLAIMED:-[]}" ;;
  'https://'*':8443/v1/admin/jobs?state=SENDING') api; authorized; echo "\${STUB_JOBS_SENDING:-[]}" ;;
  https://*:8443/v1/admin/accounts) api; authorized; echo "\${STUB_ACCOUNTS:-$accounts}" ;;
  http://*:4100/login) echo 200 ;;
  *) echo "stub curl: unexpected URL $url" >&2; exit 1 ;;
esac
`;

const CRONTAB_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ echo '[crontab]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
S="$STUB_STATE"
case "\${1:-}" in
  -l) [ -f "$S/crontab" ] || { echo 'no crontab for pilot' >&2; exit 1; }; cat "$S/crontab" ;;
  -) cat >"$S/crontab" ;;
  *) [ -f "$1" ] || { echo "crontab: $1: No such file" >&2; exit 1; }; cat "$1" >"$S/crontab" ;;
esac
`;

const DF_STUB = `#!/usr/bin/env bash
set -euo pipefail
echo 'Filesystem     1024-blocks      Used Available Capacity Mounted on'
echo "/dev/stub        999999999   1000000 \${STUB_DF_AVAIL_KB:-50000000}      1% /"
`;

/** cp and mv: log, then the real command (the stub folder is first on PATH). STUB_CP_FAIL: copy, then fail. */
const toolStub = (tool: 'cp' | 'mv') => `#!/usr/bin/env bash
set -euo pipefail
{ echo '[${tool}]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_LOG"
PATH="\${PATH#*:}" ${tool} "$@"
if [ '${tool}' = cp ] && [ -n "\${STUB_CP_FAIL:-}" ]; then echo 'cp: simulated failure (disk full)' >&2; exit 1; fi
`;

interface Box {
  home: string;
  /** ~/meta-lister-pilot as bash sees it. */
  p: string;
  folder: string;
  state: string;
  bin: string;
  log: string;
  seen: string;
  crontab: string;
}

/** The crontab deploy.sh installs, between two lines of the operator's own. */
const cronFor = (p: string) => ['MAILTO=""', `0 */6 * * * ${p}/backup.sh >> ${p}/backup.log 2>&1`, '30 2 * * * /usr/bin/true my-own-job', ''].join('\n');

/** What deploy.sh records for the cloud (the run arguments without -d --name, then image and command). */
function runArgsLines(p: string, uid: string): string[] {
  return [
    '--restart',
    'unless-stopped',
    '--init',
    '--user',
    uid,
    '--network',
    'bridge',
    '-p',
    '0.0.0.0:8443:8443',
    '-v',
    `${p}/data:/data`,
    '-e',
    'CLOUD_DATA_DIR=/data',
    '-e',
    'CLOUD_HOST=0.0.0.0',
    '-e',
    'CLOUD_PORT=8443',
    '-e',
    'CLOUD_TLS_CERT_FILE=/data/tls/server.crt',
    '-e',
    'CLOUD_TLS_KEY_FILE=/data/tls/server.key',
    '--env-file',
    `${p}/cloud.env`,
  ];
}
/** #453: what upgrade-cloud.sh adds once: the cloud log to the systemd journal, and status/ read-only for the readiness report. */
const LOG_ARGS = ['--log-driver=journald', '--log-opt=tag=meta-lister-cloud'];
/** The journald probe (#472): the running image's node, in a throwaway container with no network. */
const PROBE = (image: string) => ['run', '--rm', '--network', 'none', '--log-driver=journald', '--log-opt=tag=meta-lister-cloud-probe', '--entrypoint', 'node', image, '--version'];
const STATUS_ARGS = (p: string) => ['-v', `${p}/status:/status:ro`, '-e', 'CLOUD_BACKUP_STATUS_FILE=/status/backup.json'];
/** The run arguments after an upgrade: deploy.sh's, then the #453 additions. */
const upgradedArgs = (p: string, uid: string, base = runArgsLines(p, uid)) => [...base, ...LOG_ARGS, ...STATUS_ARGS(p)];
const argsFile = (args: string[], image: string) =>
  ['# meta-lister-cloud run arguments (test fixture)', ...args.map((a) => `arg ${a}`), `image ${image}`, ...CLOUD_CMD.map((c) => `cmd ${c}`), ''].join('\n');

let uidGidAnswer: string | undefined;
/** uid:gid as bash sees it: asked once, it cannot change while the file runs. */
const uidGid = () => (uidGidAnswer ??= ask('echo "$(id -u):$(id -g)"', /^\d+:\d+$/));

function dataFolder(dir: string, marker: string) {
  mkdirSync(path.join(dir, 'pglite', 'base'), { recursive: true });
  mkdirSync(path.join(dir, 'tls'), { recursive: true });
  writeFileSync(path.join(dir, 'pglite', 'PG_VERSION'), '17\n');
  writeFileSync(path.join(dir, 'pglite', 'base', '16384'), 'stub table pages\n'.repeat(50));
  writeFileSync(path.join(dir, 'lease-signing-key.json'), '{"privateKeyPem":"stub lease key"}\n');
  writeFileSync(path.join(dir, 'pilot-seed.json'), '{"dealershipId":"dlr_stub"}\n');
  for (const f of ['ca.crt', 'ca.key', 'server.crt', 'server.key']) writeFileSync(path.join(dir, 'tls', f), `stub ${f}\n`);
  writeFileSync(path.join(dir, `marker-${marker}`), `${marker}\n`);
}

/** A cloudhost after the first install: both containers up on the old image, data/, run arguments, crontab. */
function box(opts: { installed?: boolean } = {}): Box {
  const home = tmp();
  const folder = path.join(home, 'meta-lister-pilot');
  mkdirSync(folder);
  const p = `${canon(home)}/meta-lister-pilot`;
  const work = tmp();
  const state = path.join(work, 'state');
  const bin = path.join(work, 'bin');
  mkdirSync(state);
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), DOCKER_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'curl'), CURL_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'crontab'), CRONTAB_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'df'), DF_STUB, { mode: 0o755 });
  writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'cp'), toolStub('cp'), { mode: 0o755 });
  writeFileSync(path.join(bin, 'mv'), toolStub('mv'), { mode: 0o755 });
  writeFileSync(path.join(folder, 'lan-ip'), `${LAN_IP}\n`);
  writeFileSync(path.join(folder, 'secrets.env'), Object.entries(SECRETS).map(([k, v]) => `${k}=${v}\n`).join(''));
  writeFileSync(path.join(state, 'images'), `${OLD} ${OLD_ID}\n`);
  if (opts.installed !== false) {
    dataFolder(path.join(folder, 'data'), 'live');
    mkdirSync(path.join(folder, 'backups'));
    writeFileSync(path.join(folder, 'cloud.env'), '');
    writeFileSync(path.join(folder, 'cloud-run.args'), argsFile(runArgsLines(p, uidGid()), OLD));
    writeFileSync(path.join(state, 'cloud.image'), `${OLD}\n`);
    writeFileSync(path.join(state, 'cloud.running'), 'true\n');
    writeFileSync(path.join(state, 'tm.started'), `${TM_STARTED}\n`);
    writeFileSync(path.join(state, 'crontab'), cronFor(p));
  }
  // The new commit's source, copied with git archive.
  mkdirSync(path.join(folder, 'src-abc1234'));
  writeFileSync(path.join(folder, 'src-abc1234', 'package.json'), '{"name":"meta-lister-platform"}\n');
  return { home, p, folder, state, bin, log: path.join(work, 'calls.log'), seen: path.join(work, 'seen.log'), crontab: path.join(state, 'crontab') };
}

interface Run extends BashResult {
  steps: string[][];
  calls: string[][];
  logText: string;
  seen: string;
  out: string;
}

/** Every upgrade and rollback run, for the testmarket check at the end. */
const allRuns: Array<{ label: string; run: Run }> = [];

function run(b: Box, script: string, args: string[], opts: { env?: Record<string, string>; stdin?: string; label?: string } = {}): Run {
  writeFileSync(b.log, '');
  writeFileSync(b.seen, '');
  const env = { STUB_LOG: posix(b.log), STUB_SEEN: posix(b.seen), STUB_STATE: posix(b.state), STUB_NEW_TAG: NEW, ...opts.env };
  const stdin = opts.stdin === undefined ? '' : `printf '%s\\n' ${quote(opts.stdin)} | `;
  const target = script.startsWith('/') ? script : `${posix(root)}/ops/pilot-linux/${script}`;
  const r = bash(
    [
      `export HOME="$(cd ${quote(posix(b.home))} && pwd -P)"`,
      `export PATH="$(cd ${quote(posix(b.bin))} && pwd -P):$PATH"`,
      ...Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`),
      `cd ${quote(posix(root))}`,
      `${stdin}bash ${quote(target)} ${args.map(quote).join(' ')} </dev/null`.replace(' </dev/null', opts.stdin === undefined ? ' </dev/null' : ''),
    ].join('\n'),
  );
  const logText = readFileSync(b.log, 'utf8');
  const steps = logText
    .split(`${END}\n`)
    .filter((c) => c !== '')
    .map((c) => c.split('\n').slice(0, -1));
  const calls = steps.filter((c) => !/^\[\w+\]$/.test(c[0] ?? ''));
  const result = { ...r, steps, calls, logText, seen: readFileSync(b.seen, 'utf8'), out: `${r.stdout}${r.stderr}` };
  if (script === 'upgrade-cloud.sh' || script === 'rollback-cloud.sh') allRuns.push({ label: `${script} ${args.join(' ')} ${JSON.stringify(opts.env ?? {})}`, run: result });
  return result;
}

const isCall = (step: string[], ...head: string[]) => head.every((h, i) => step[i] === h);
/** Index of the first step at or after `from` that starts with `head`; -1 if none. */
const stepAt = (steps: string[][], from: number, ...head: string[]) => {
  const i = steps.slice(from).findIndex((s) => isCall(s, ...head));
  return i < 0 ? -1 : from + i;
};
const inOrder = (...at: number[]) => at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1]!));
const cloudImage = (b: Box) => (existsSync(path.join(b.state, 'cloud.image')) ? readFileSync(path.join(b.state, 'cloud.image'), 'utf8').trim() : '');
const cloudRunning = (b: Box) => existsSync(path.join(b.state, 'cloud.running')) && readFileSync(path.join(b.state, 'cloud.running'), 'utf8').trim() === 'true';
const backupsOf = (b: Box) => (existsSync(path.join(b.folder, 'backups')) ? readdirSync(path.join(b.folder, 'backups')).filter((n) => n.startsWith('pre-upgrade-')) : []);
const failedOf = (b: Box) => readdirSync(b.folder).filter((n) => n.startsWith('data.failed-'));
const history = (b: Box) => {
  const file = path.join(b.folder, 'upgrade-history.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '') : [];
};
const has = (b: Box, ...rel: string[]) => existsSync(path.join(b.folder, ...rel));
/** The journald probe (#472): a throwaway container, `docker run --rm` with no name, no network and no mount. */
const isProbe = (c: string[]) => c[0] === 'run' && c[1] === '--rm';
const probesOf = (r: Run) => r.calls.filter(isProbe);
/** The docker calls that change something (not inspect, image inspect, logs, ps, info or the journald probe). */
const changing = (r: Run) => r.calls.filter((c) => !['inspect', 'image', 'logs', 'ps', 'info'].includes(c[0]!) && !isProbe(c));
const crontabWrites = (r: Run) => r.steps.filter((s) => s[0] === '[crontab]' && s[1] !== '-l');
/** The only way any of these scripts may name testmarket is to look at it. */
const leavesTestmarketAlone = (r: Run) => r.calls.every((c) => !c.includes('meta-lister-testmarket') || c[0] === 'inspect');
/** sha256sum -c on a finished backup, a folder nothing writes any more: a failed try is run again, a manifest that does not
 * match fails all three. */
const verifies = (dir: string) => {
  try {
    ask(`cd ${quote(posix(dir))} && sha256sum -c --quiet --strict SHA256SUMS && echo verified`, /^verified$/);
    return true;
  } catch {
    return false;
  }
};
const runsOf = (r: Run) => r.calls.filter((c) => c[0] === 'run' && !isProbe(c));
const imageOfRun = (argv: string[]) => argv.find((a) => a.startsWith('meta-lister-pilot:') || a.startsWith('sha256:'));

function expectNoSecrets(r: Run, label = '') {
  for (const secret of [...SECRET_VALUES, SESSION_TOKEN]) {
    expect(r.logText.includes(secret), `${label}: a secret in command arguments`).toBe(false);
    expect(r.out.includes(secret), `${label}: a secret in the output`).toBe(false);
  }
}

/** Nothing changed: no container stopped, removed or started, no build, no backup, the crontab and data/ untouched. */
function expectNothingChanged(b: Box, r: Run, label: string) {
  expect(changing(r), `${label}: no changing docker call\n${r.logText}`).toEqual([]);
  expect(crontabWrites(r), `${label}: crontab not written`).toEqual([]);
  expect(readFileSync(b.crontab, 'utf8'), label).toBe(cronFor(b.p));
  expect(cloudImage(b), label).toBe(OLD);
  expect(cloudRunning(b), label).toBe(true);
  expect(backupsOf(b), label).toEqual([]);
  expect(failedOf(b), label).toEqual([]);
  expect(has(b, 'data', 'marker-live'), label).toBe(true);
  expect(r.steps.some((s) => s[0] === '[cp]' || (s[0] === '[mv]' && s.includes('data'))), `${label}: no copy or move of data`).toBe(false);
}

// Each test runs the scripts under Git Bash with a stub docker: a few seconds alone, but two to three times slower
// while the whole unit suite runs (one test hit the 60 s default there). One script call may take up to 120 s.
const SCRIPT_TESTS = { timeout: 180_000 };

/** #531: the held start on PGlite: the recorded arguments without a published port or a network, then --network none. */
function withoutPortsOrNetwork(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (['-p', '--publish', '--network', '--net'].includes(args[i]!)) {
      i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}
const heldRunArgs = (p: string, image: string, base = upgradedArgs(p, uidGid())) => ['run', '-d', '--name', 'meta-lister-cloud', ...withoutPortsOrNetwork(base), '--network', 'none', image, ...CLOUD_CMD];
/** #531: every start of meta-lister-cloud, with the last line of upgrade-history.log at that moment. */
const runHistory = (b: Box) =>
  (existsSync(path.join(b.state, 'run-history')) ? readFileSync(path.join(b.state, 'run-history'), 'utf8').split('\n').filter((l) => l !== '') : []).map((l) => {
    const [image, published, network, ...last] = l.split('|');
    return { image, published, network, last: last.join('|') };
  });
const kinds = (b: Box) => history(b).map((l) => l.split(' ')[1]);
/** The arguments recorded in cloud-run.args (arg lines). */
const readArgs = (b: Box) =>
  readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('arg '))
    .map((l) => l.slice(4));

/**
 * #531: an upgrade on PGlite that failed while HELD (its /healthz inside the container) and whose automatic restore failed
 * at its first step (docker stop of the held cloud), so that restore changed nothing: the new image is still there, held,
 * on the data it migrated, and there is no data.failed-*. The record has no reopen, no result=ok and no successful
 * rollback, so a hand restore of it is allowed.
 */
function heldFailedUpgrade(b: Box): Box {
  const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW, STUB_STOP_FAIL: NEW } });
  expect(r.status, r.out).toBe(1);
  expect(r.stderr).toContain('upgrade failed at healthz');
  expect(r.stderr).toContain('the rollback failed too');
  expect(history(b).some((l) => l.split(' ')[3] === 'reopened'), history(b).join('\n')).toBe(false);
  expect(history(b).at(-1)).toMatch(/ rollback .* result=failed-at-stop$/);
  expect(runsOf(r)).toEqual([heldRunArgs(b.p, NEW, readArgs(b))]);
  expect(cloudImage(b)).toBe(NEW);
  expect(failedOf(b)).toEqual([]);
  expect(has(b, 'data', 'migrated-by-new')).toBe(true);
  return b;
}

describe('upgrade-cloud.sh (STUB: stub docker, curl, crontab, df on PATH)', SCRIPT_TESTS, () => {
  it('happy path: checks, pauses backups, builds next to the old image, verified backup, new image on the recorded args', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;

    // Checks first, all read-only: containers, /healthz, idle check through the admin API.
    const health = stepAt(s, 0, '[curl]');
    const login = s.findIndex((c) => c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/v1/admin/login`);
    const claimed = s.findIndex((c) => c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/v1/admin/jobs?state=CLAIMED`);
    const sending = s.findIndex((c) => c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/v1/admin/jobs?state=SENDING`);
    const accounts = s.findIndex((c) => c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/v1/admin/accounts`);
    const pause = s.findIndex((c) => isCall(c, '[crontab]', '-'));
    const build = stepAt(s, 0, 'build', '-q', '-t', NEW);
    const stop = stepAt(s, 0, 'stop', '-t', '30', 'meta-lister-cloud');
    const copy = s.findIndex((c) => c[0] === '[cp]' && c[1] === '-a' && c[2] === 'data/.');
    const rm = stepAt(s, 0, 'rm', 'meta-lister-cloud');
    // #531: the new image first starts HELD (no port, no network), then again with its ports once its checks passed.
    const held = stepAt(s, 0, 'run', '-d', '--name', 'meta-lister-cloud');
    const start = stepAt(s, held + 1, 'run', '-d', '--name', 'meta-lister-cloud');
    const listened = stepAt(s, start, 'logs');
    const health2 = s.findIndex((c, i) => i > start && c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/healthz`);
    const resume = s.findIndex((c, i) => i > health2 && c[0] === '[crontab]' && c[1] !== '-l' && c[1] !== '-');
    expect(inOrder(health, login, claimed, sending, accounts, pause, build, stop, copy, rm, held, start, listened, health2, resume), r.logText).toBe(true);
    expect(s[held]).toEqual(heldRunArgs(b.p, NEW));
    expect(s[health]!.at(-1)).toBe(`https://${LAN_IP}:8443/healthz`);

    // The build: the same Dockerfile as deploy.sh, the new source folder as context; the old image is not removed.
    expect(s[build]).toEqual(['build', '-q', '-t', NEW, '-f', 'Dockerfile', 'src-abc1234']);
    const dockerfile = 'FROM node:22.17.1-bookworm-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci --no-audit --no-fund && npm run build\n';
    expect(readFileSync(path.join(b.folder, 'Dockerfile'), 'utf8')).toBe(dockerfile);
    // deploy.sh (first install) builds with the very same Dockerfile.
    expect(readFileSync(path.join(root, 'ops/pilot-linux/deploy.sh'), 'utf8')).toContain(`cat >Dockerfile <<'EOF'\n${dockerfile}EOF\n`);
    expect(r.calls.some((c) => c[0] === 'rmi' || (c[0] === 'image' && c[1] === 'rm'))).toBe(false);

    // The new cloud: exactly the recorded run arguments (with the #453 log and status additions), then the new image and the cloud command.
    expect(s[start]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), NEW, ...CLOUD_CMD]);
    expect(runsOf(r)).toHaveLength(2);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expect(r.stdout).toContain('0012_stub');

    // The backup: data/ while the cloud was stopped, with a SHA256SUMS manifest that verifies.
    const backups = backupsOf(b);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^pre-upgrade-\d{8}-\d{6}-6f6b6ea-to-abc1234$/);
    const bk = path.join(b.folder, 'backups', backups[0]!);
    expect(s[copy]).toEqual(['[cp]', '-a', 'data/.', `backups/${backups[0]}/`]);
    expect(verifies(bk)).toBe(true);
    expect(readFileSync(path.join(bk, 'SHA256SUMS'), 'utf8')).toContain('./pglite/PG_VERSION');
    expect(existsSync(path.join(bk, 'marker-live'))).toBe(true);
    expect(existsSync(path.join(bk, 'migrated-by-new')), 'the backup is from before the new code ran').toBe(false);
    expect(existsSync(path.join(bk, 'tls', 'ca.key'))).toBe(true);

    // The record: started (after the verified backup), reopened (#531, before the start with ports), then ok.
    const h = history(b);
    expect(h).toHaveLength(3);
    for (const line of [h[0]!, h[2]!]) {
      for (const field of [`upgrade ${backups[0]} `, `old=${OLD}`, `old_id=${OLD_ID}`, `new=${NEW}`, `new_id=${NEW_ID}`, `backup=backups/${backups[0]}`]) {
        expect(line, field).toContain(field);
      }
    }
    expect(h[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ upgrade .* result=started$/);
    expect(h[1]).toMatch(new RegExp(`^\\S+ upgrade ${backups[0]} reopened \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$`));
    expect(h[2]).toMatch(/ result=ok$/);

    // The run arguments now name the new image; beyond the #453 additions nothing else in them changed.
    expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toContain(`\nimage ${NEW}\n`);
    expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toContain(`arg ${b.p}/cloud.env\n`);

    // data/ is the live data the new code migrated; backups resumed; testmarket untouched; no secret anywhere.
    expect(has(b, 'data', 'marker-live')).toBe(true);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
    expect(readdirSync(b.folder).filter((n) => n.startsWith('crontab.'))).toEqual([]);
    expect(leavesTestmarketAlone(r), r.logText).toBe(true);
    expect(r.calls).toContainEqual(['inspect', '-f', '{{.Id}} {{.State.StartedAt}}', 'meta-lister-testmarket']);
    expectNoSecrets(r, 'happy path');
    // The password went to curl on stdin, the session token in a curl config on stdin.
    const stdinLog = readFileSync(path.join(b.state, 'curl-stdin'), 'utf8');
    expect(stdinLog).toContain(`"password":"${SECRETS['PILOT_ADMIN_PASSWORD']}"`);
    expect(stdinLog).toContain(`Bearer ${SESSION_TOKEN}`);
    // #531: once reopened there is no hand rollback to offer: fix forward, or a reconciliation and a founder approval.
    expect(r.stdout).not.toContain('to go back: bash rollback-cloud.sh');
    expect(r.stdout).toContain(`backups/${backups[0]}`);
    expect(r.stdout).toContain('reconciliation');
    expect(r.stdout).toContain('separate founder approval');
  });

  it('failure at build: nothing is stopped or changed, and backups are resumed', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_BUILD_FAIL: '1' } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('nothing was stopped or changed');
    expect(r.calls.filter((c) => !isProbe(c) && ['stop', 'rm', 'run', 'start'].includes(c[0]!)), r.logText).toEqual([]);
    expect(stepAt(r.steps, 0, 'build')).toBeGreaterThan(r.steps.findIndex((c) => isCall(c, '[crontab]', '-')));
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(backupsOf(b)).toEqual([]);
    expect(history(b)).toEqual([]);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
    expect(leavesTestmarketAlone(r)).toBe(true);
  });

  const failures: Array<{ step: string; env: Record<string, string>; says: string }> = [
    { step: 'start', env: { STUB_RUN_FAIL: NEW }, says: 'upgrade failed at start' },
    { step: 'migrations', env: { STUB_MIGRATE_FAIL: NEW }, says: 'upgrade failed at migrations' },
    { step: 'healthz', env: { STUB_HEALTH_FAIL: NEW }, says: 'upgrade failed at healthz' },
  ];
  for (const f of failures) {
    it(`failure at ${f.step}: automatic rollback, the old image on the restored backup, the failed data kept aside`, () => {
      const b = box();
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: f.env });
      expect(r.status, r.out).toBe(1);
      expect(r.stderr).toContain(f.says);
      expect(r.stderr).toContain('rolled back');
      const s = r.steps;
      const backups = backupsOf(b);
      expect(backups).toHaveLength(1);
      const failed = failedOf(b);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatch(/^data\.failed-\d{8}-\d{6}$/);

      // The new image was tried once; then the rollback: remove only the cloud, data aside, backup back, old image.
      const runs = runsOf(r);
      expect(runs.map(imageOfRun)).toEqual([NEW, OLD]);
      const tried = s.indexOf(runs[0]!);
      const aside = stepAt(s, tried, '[mv]', 'data', failed[0]!);
      const restore = stepAt(s, aside, '[cp]', '-a', `backups/${backups[0]}/.`, 'data/');
      const old = s.indexOf(runs[1]!);
      const health = s.findIndex((c, i) => i > old && c[0] === '[curl]' && c.at(-1) === `https://${LAN_IP}:8443/healthz`);
      expect(inOrder(tried, aside, restore, old, health), r.logText).toBe(true);
      expect(runs[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), OLD, ...CLOUD_CMD]);
      // The old image never saw migrated data: it started on the restored backup.
      const oldSaw = r.seen.split(`== ${OLD}\n`)[1] ?? '';
      expect(oldSaw).toContain('./marker-live');
      expect(oldSaw).not.toContain('./migrated-by-new');
      expect(oldSaw).not.toContain('./SHA256SUMS');
      expect(cloudImage(b)).toBe(OLD);
      expect(cloudRunning(b)).toBe(true);
      expect(has(b, 'data', 'migrated-by-new')).toBe(false);
      expect(has(b, 'data', 'marker-live')).toBe(true);
      expect(has(b, failed[0]!, 'migrated-by-new'), 'the failed data is kept, as the new code left it').toBe(true);
      expect(has(b, failed[0]!, 'marker-live')).toBe(true);

      const h = history(b);
      expect(h.map((l) => l.split(' ')[1])).toEqual(['upgrade', 'upgrade', 'rollback']);
      expect(h[0]).toMatch(/ result=started$/);
      expect(h[1]).toMatch(new RegExp(` result=failed-at-${f.step}$`));
      expect(h[2]).toContain(`image=${OLD}`);
      expect(h[2]).toContain(`failed_data=${failed[0]}`);
      expect(h[2]).toMatch(/ result=ok$/);
      expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toContain(`\nimage ${OLD}\n`);
      expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
      expect(leavesTestmarketAlone(r), r.logText).toBe(true);
      expectNoSecrets(r, f.step);
    });
  }

  it('when the rollback fails too: exit 1, the failed data and the backup kept, backups resumed', () => {
    const b = box();
    // The new image fails /healthz; the old one then fails to start (a failing /healthz on the old image would stop
    // the upgrade at its first check, before anything changed).
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW, STUB_RUN_FAIL: OLD } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('the rollback failed too');
    expect(failedOf(b)).toHaveLength(1);
    expect(backupsOf(b)).toHaveLength(1);
    expect(verifies(path.join(b.folder, 'backups', backupsOf(b)[0]!))).toBe(true);
    expect(history(b).at(-1)).toMatch(/ rollback .* result=failed-at-start$/);
    expect(has(b, failedOf(b)[0]!, 'migrated-by-new'), 'the data the new code left is kept').toBe(true);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
    expect(leavesTestmarketAlone(r)).toBe(true);
  });

  it('a failed backup copy after the stop: the old container starts again on its untouched data, no rollback', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_CP_FAIL: '1' } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('nothing was upgraded');
    expect(r.calls.filter((c) => !isProbe(c) && ['stop', 'start', 'rm', 'run'].includes(c[0]!)).map((c) => c[0]), r.logText).toEqual(['stop', 'start']);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(failedOf(b)).toEqual([]);
    expect(history(b)).toEqual([]);
    expect(has(b, 'data', 'marker-live')).toBe(true);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
  });

  // One test per case: each runs the script on its own, so a slow Windows run stays within the timeout.
  const busy: Array<{ env: Record<string, string>; says: string }> = [
    { env: { STUB_JOBS_SENDING: '[{"job_id":"job_01","state":"SENDING"}]' }, says: '1 job SENDING' },
    { env: { STUB_JOBS_CLAIMED: '[{"job_id":"job_01","state":"CLAIMED"},{"job_id":"job_02","state":"CLAIMED"}]' }, says: '2 jobs CLAIMED' },
    { env: { STUB_ACCOUNTS: '[{"account_id":"acc_1","status":"ENROLLING"}]' }, says: '1 sign-in open' },
  ];
  for (const c of busy) {
    for (const flag of [[], ['--i-checked-idle']]) {
      it(`not idle (${c.says}${flag.length > 0 ? ', with --i-checked-idle' : ''}): refused, nothing changed`, () => {
        const b = box();
        const label = `${JSON.stringify(c.env)} ${flag.join(' ')}`;
        const r = run(b, 'upgrade-cloud.sh', [COMMIT, ...flag], { env: c.env });
        expect(r.status, `${label}: ${r.out}`).toBe(2);
        expect(r.stderr, label).toContain('not idle');
        expect(r.stderr, label).toContain(c.says);
        expectNothingChanged(b, r, label);
        expect(r.calls.some((x) => x[0] === 'build'), label).toBe(false);
        expect(history(b), label).toEqual([]);
        expectNoSecrets(r, label);
      });
    }
  }

  it('an admin API that cannot answer: refused unless --i-checked-idle, and the message names the dashboard pages', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_API_DOWN: '1' } });
    expect(r.status, r.out).toBe(2);
    for (const needle of ['--i-checked-idle', `https://${LAN_IP}:8443/admin/jobs`, `https://${LAN_IP}:8443/admin/accounts`]) expect(r.stderr, needle).toContain(needle);
    expectNothingChanged(b, r, 'api down');

    const ok = run(b, 'upgrade-cloud.sh', [COMMIT, '--i-checked-idle'], { env: { STUB_API_DOWN: '1' } });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.stderr).toContain('--i-checked-idle');
    expect(cloudImage(b)).toBe(NEW);
  });

  it('low disk: refused before anything changes', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_DF_AVAIL_KB: '1500000' } });
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toContain('not enough free disk');
    expectNothingChanged(b, r, 'low disk');
  });

  it('refuses (exit 2, nothing changed) a bad commit, missing source, a stopped container, a failing /healthz, the same image', () => {
    const cases: Array<{ args: string[]; env?: Record<string, string>; says: string; before?: (b: Box) => void }> = [
      { args: [], says: 'give the commit' },
      { args: ['main'], says: 'not a commit id' },
      { args: ['abc12'], says: 'not a commit id' },
      { args: ['--frobnicate', COMMIT], says: 'unknown option' },
      { args: ['def5678'], says: 'src-def5678' },
      { args: [COMMIT], env: { STUB_TM_RUNNING: 'false' }, says: 'meta-lister-testmarket is not running' },
      { args: [COMMIT], env: { STUB_HEALTH_FAIL: OLD }, says: '/healthz' },
      { args: [COMMIT], says: 'meta-lister-cloud is not running', before: (b) => writeFileSync(path.join(b.state, 'cloud.running'), 'false\n') },
      { args: ['6f6b6ea'], says: 'already runs', before: (b) => mkdirSync(path.join(b.folder, 'src-6f6b6ea')) },
      { args: [COMMIT], says: 'cloud-run.args', before: (b) => writeFileSync(path.join(b.folder, 'cloud-run.args'), 'garbage line\n') },
    ];
    for (const c of cases) {
      const b = box();
      c.before?.(b);
      if (c.args[0] === '6f6b6ea') writeFileSync(path.join(b.folder, 'src-6f6b6ea', 'package.json'), '{}\n');
      const label = `${c.args.join(' ')} ${JSON.stringify(c.env ?? {})}`;
      const r = run(b, 'upgrade-cloud.sh', c.args, c.env ? { env: c.env } : {});
      expect(r.status, `${label}: ${r.out}`).toBe(2);
      expect(r.stderr, label).toContain(c.says);
      expect(changing(r), `${label}\n${r.logText}`).toEqual([]);
      expect(crontabWrites(r), label).toEqual([]);
      expect(backupsOf(b), label).toEqual([]);
      expect(has(b, 'data', 'marker-live'), label).toBe(true);
    }
    const help = run(box(), 'upgrade-cloud.sh', ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: bash upgrade-cloud.sh <commit>');
    expect(help.steps).toEqual([]);
  });

  // docker inspect of a cloud started by hand with deploy.sh's settings (as after the Gate 1 upgrade, no cloud-run.args).
  const derived = (p: string, extra: string[] = []) =>
    [
      `image ${OLD}`,
      `imageid ${OLD_ID}`,
      'restart unless-stopped',
      'init true',
      `user ${uidGid()}`,
      'network default',
      'port 0.0.0.0|8443|8443/tcp',
      `bind ${p}/data:/data`,
      'mount bind /data',
      'env CLOUD_DATA_DIR=/data',
      'env CLOUD_HOST=0.0.0.0',
      'env CLOUD_PORT=8443',
      'env CLOUD_TLS_CERT_FILE=/data/tls/server.crt',
      'env CLOUD_TLS_KEY_FILE=/data/tls/server.key',
      'env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'env NODE_VERSION=22.17.1',
      'env YARN_VERSION=1.22.22',
      ...CLOUD_CMD.map((c) => `cmd ${c}`),
      'entrypoint ["docker-entrypoint.sh"]',
      'workdir /app',
      'check privileged=false',
      'check capadd=null',
      'check devices=[]',
      'check extrahosts=null',
      'check volumesfrom=null',
      'check links=null',
      'check dns=[]',
      ...extra,
      '',
    ].join('\n');

  it('no cloud-run.args (cloud started by hand): derives the args from docker inspect, prints and records them first', () => {
    const b = box();
    rmSync(path.join(b.folder, 'cloud-run.args'));
    rmSync(path.join(b.folder, 'cloud.env'));
    writeFileSync(path.join(b.state, 'derive'), derived(b.p));
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const expected = [
      '--restart',
      'unless-stopped',
      '--init',
      '--user',
      uidGid(),
      '--network',
      'bridge',
      '-p',
      '0.0.0.0:8443:8443/tcp',
      '-v',
      `${b.p}/data:/data`,
      '-e',
      'CLOUD_DATA_DIR=/data',
      '-e',
      'CLOUD_HOST=0.0.0.0',
      '-e',
      'CLOUD_PORT=8443',
      '-e',
      'CLOUD_TLS_CERT_FILE=/data/tls/server.crt',
      '-e',
      'CLOUD_TLS_KEY_FILE=/data/tls/server.key',
      '--env-file',
      `${b.p}/cloud.env`,
    ];
    // #531: held first (the same arguments without the port and the network), then with them.
    expect(runsOf(r)[0]).toEqual(heldRunArgs(b.p, NEW, upgradedArgs(b.p, uidGid(), expected)));
    expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid(), expected), NEW, ...CLOUD_CMD]);
    expect(r.stdout).toContain('derived from docker inspect');
    expect(r.stdout).toContain('-e CLOUD_PORT=8443');
    expect(r.stdout).toContain('-v ' + `${b.p}/data:/data`);
    const recorded = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8');
    for (const a of expected) expect(recorded, a).toContain(`arg ${a}\n`);
    expect(recorded).not.toContain('NODE_VERSION');
    expect(readFileSync(path.join(b.folder, 'cloud.env'), 'utf8')).toBe('');
    // Recorded before anything changed: the file existed by the time the crontab was paused (it is read back below).
    const pause = r.steps.findIndex((c) => isCall(c, '[crontab]', '-'));
    const recordedAt = r.steps.findIndex((c) => c[0] === '[mv]' && (c.at(-1) ?? '').endsWith('/cloud-run.args'));
    expect(inOrder(recordedAt, pause), r.logText).toBe(true);
    expect(leavesTestmarketAlone(r)).toBe(true);
  });

  it('derivation keeps the settings the cloud was started with by hand and leaves those in cloud.env to cloud.env', () => {
    // docker inspect lists -e values and --env-file values alike. The pil-1 settings (docs/ops/CLOUD_SETTINGS.md): sync
    // and its contact address set by hand with -e, the planner from cloud.env.
    const sync = 'META_LISTER_INVENTORY_SYNC=1';
    const contact = 'META_LISTER_INVENTORY_CONTACT_URL=https://inventory-bot.example.test/about';
    const planner = 'META_LISTER_LISTING_PLANNER=1';
    const startedByHand = () => {
      const x = box();
      rmSync(path.join(x.folder, 'cloud-run.args'));
      writeFileSync(path.join(x.folder, 'cloud.env'), `${planner}\n`);
      writeFileSync(path.join(x.state, 'derive'), derived(x.p, [`env ${sync}`, `env ${contact}`, `env ${planner}`]));
      return x;
    };
    const b = startedByHand();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const expected = [
      '--restart',
      'unless-stopped',
      '--init',
      '--user',
      uidGid(),
      '--network',
      'bridge',
      '-p',
      '0.0.0.0:8443:8443/tcp',
      '-v',
      `${b.p}/data:/data`,
      '-e',
      'CLOUD_DATA_DIR=/data',
      '-e',
      'CLOUD_HOST=0.0.0.0',
      '-e',
      'CLOUD_PORT=8443',
      '-e',
      'CLOUD_TLS_CERT_FILE=/data/tls/server.crt',
      '-e',
      'CLOUD_TLS_KEY_FILE=/data/tls/server.key',
      '-e',
      sync,
      '-e',
      contact,
      '--env-file',
      `${b.p}/cloud.env`,
    ];
    // The planner is passed once, through cloud.env, which the upgrade leaves as it was.
    expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid(), expected), NEW, ...CLOUD_CMD]);
    expect(readFileSync(path.join(b.folder, 'cloud.env'), 'utf8')).toBe(`${planner}\n`);
    const recorded = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8');
    expect(recorded).toContain(`arg ${sync}\n`);
    expect(recorded).toContain(`arg ${contact}\n`);
    expect(recorded).not.toContain('META_LISTER_LISTING_PLANNER');
    // Printed by name only: values other than CLOUD_ and NODE_ ones are not shown.
    expect(r.stdout).toContain('-e META_LISTER_INVENTORY_CONTACT_URL=(value not shown)');
    expect(r.stdout).not.toContain('inventory-bot.example.test');
    expect(leavesTestmarketAlone(r)).toBe(true);
    // A rollback by hand starts the old image with the same settings. #531: after this successful upgrade it is refused
    // (the new cloud was reopened), so it is run for the same cloud whose upgrade failed while held.
    const refused = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(refused.status, refused.out).toBe(2);
    expect(changing(refused), refused.logText).toEqual([]);
    const f = heldFailedUpgrade(startedByHand());
    const back = run(f, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(back.status, back.out).toBe(0);
    expect(runsOf(back).at(-1)).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(f.p, uidGid(), expected.map((a) => a.replace(b.p, f.p))), OLD, ...CLOUD_CMD]);
    expect(readFileSync(path.join(f.folder, 'cloud.env'), 'utf8')).toBe(`${planner}\n`);
    expect(leavesTestmarketAlone(back)).toBe(true);
  });

  const incomplete: Array<{ change: (p: string) => string; says: string }> = [
    { change: (p) => derived(p, ['mount volume /var/lib/extra']), says: 'volume' },
    { change: (p) => derived(p, ['check capadd=["NET_ADMIN"]']), says: 'capadd' },
    { change: (p) => derived(p).replace(`bind ${p}/data:/data\n`, ''), says: 'no data/ mount' },
    { change: (p) => derived(p).replace('port 0.0.0.0|8443|8443/tcp\n', ''), says: 'no published port' },
    { change: (p) => derived(p).replace('workdir /app', 'workdir /elsewhere'), says: 'workdir' },
    { change: (p) => derived(p, [`env BOOTSTRAP_ADMIN_PASSWORD=${SECRETS['PILOT_ADMIN_PASSWORD']}`]), says: 'BOOTSTRAP_ADMIN_PASSWORD' },
  ];
  for (const c of incomplete) {
    it(`derivation that is not complete (${c.says}): refused, nothing recorded or changed`, () => {
      const b = box();
      rmSync(path.join(b.folder, 'cloud-run.args'));
      writeFileSync(path.join(b.state, 'derive'), c.change(b.p));
      const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
      expect(r.status, `${c.says}: ${r.out}`).toBe(2);
      expect(r.stderr, c.says).toContain('cannot derive');
      expect(r.stderr, c.says).toContain(c.says);
      expect(has(b, 'cloud-run.args'), c.says).toBe(false);
      expectNothingChanged(b, r, c.says);
      expectNoSecrets(r, c.says);
    });
  }

  it('a pilot without a crontab line: nothing to pause or restore', () => {
    const b = box();
    rmSync(b.crontab);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    expect(crontabWrites(r)).toEqual([]);
    expect(existsSync(b.crontab)).toBe(false);
  });
});

describe('the cloud log and the backup status in the run arguments (#453, STUB)', SCRIPT_TESTS, () => {
  // runsOf(r)[1] is the start with ports: since #531 the new image first starts held (runsOf(r)[0]).
  const recordedArgs = (b: Box) =>
    readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('arg '))
      .map((l) => l.slice(4));

  it('upgrade: the journald log driver, status/ read-only at /status and its setting, recorded before anything changes', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), NEW, ...CLOUD_CMD]);
    expect(recordedArgs(b)).toEqual(upgradedArgs(b.p, uidGid()));
    // Recorded before the crontab pause, the first change; the folder exists so docker does not make it as root.
    const recordedAt = r.steps.findIndex((c) => c[0] === '[mv]' && (c.at(-1) ?? '').endsWith('/cloud-run.args'));
    const pause = r.steps.findIndex((c) => isCall(c, '[crontab]', '-'));
    expect(inOrder(recordedAt, pause), r.logText).toBe(true);
    expect(has(b, 'status')).toBe(true);
    expect(r.calls).toContainEqual(['info', '--format', '{{json .Plugins.Log}}']);
    expect(r.stdout).toContain('journalctl -t meta-lister-cloud');
    // The driver is tried first in a throwaway container of the running image (#472), and only then recorded.
    expect(probesOf(r)).toEqual([PROBE(OLD)]);
    expect(inOrder(stepAt(r.steps, 0, 'run', '--rm'), recordedAt), r.logText).toBe(true);
  });

  it('an upgrade of a cloud that has them already adds nothing twice and does not rewrite cloud-run.args', () => {
    const b = box();
    writeFileSync(path.join(b.folder, 'cloud-run.args'), argsFile(upgradedArgs(b.p, uidGid()), OLD));
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), NEW, ...CLOUD_CMD]);
    expect(r.calls.some((c) => c[0] === 'info'), 'a log driver is already chosen: docker is not asked').toBe(false);
    expect(probesOf(r)).toEqual([]);
    expect(r.stdout).not.toContain('added to cloud-run.args');
  });

  const ownLog: Array<{ label: string; args: string[] }> = [
    { label: 'a --log-driver', args: ['--log-driver', 'local'] },
    { label: 'a --log-opt (an option of the default driver)', args: ['--log-opt', 'max-size=50m'] },
  ];
  for (const c of ownLog) {
    it(`keeps ${c.label} the operator set; the status mount is still added`, () => {
      const b = box();
      const own = [...runArgsLines(b.p, uidGid()), ...c.args];
      writeFileSync(path.join(b.folder, 'cloud-run.args'), argsFile(own, OLD));
      const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
      expect(r.status, r.out).toBe(0);
      expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...own, ...STATUS_ARGS(b.p), NEW, ...CLOUD_CMD]);
      expect(r.calls.some((x) => x[0] === 'info')).toBe(false);
    });
  }

  for (const drivers of ['["json-file","local"]', 'fail']) {
    it(`a docker that does not list journald (${drivers}): the log driver is left as it was (warned), the status mount added`, () => {
      const b = box();
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_LOG_DRIVERS: drivers } });
      expect(r.status, r.out).toBe(0);
      expect(r.stderr).toContain('journald');
      expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...runArgsLines(b.p, uidGid()), ...STATUS_ARGS(b.p), NEW, ...CLOUD_CMD]);
      expect(recordedArgs(b).some((a) => a.startsWith('--log-'))).toBe(false);
      expect(probesOf(r)).toEqual([]);
    });
  }

  it('a journald driver docker lists but cannot start a container with (#472): not recorded (warned), the upgrade goes on', () => {
    // Recorded anyway, the driver would also break rollback-cloud.sh and apply-cloud-settings.sh, which reuse cloud-run.args.
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_JOURNALD_PROBE_FAIL: '1' } });
    expect(r.status, r.out).toBe(0);
    expect(probesOf(r)).toEqual([PROBE(OLD)]);
    expect(r.stderr).toContain('failed to initialize logging driver');
    expect(r.stderr).toContain("the cloud keeps docker's default log");
    expect(runsOf(r)[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...runArgsLines(b.p, uidGid()), ...STATUS_ARGS(b.p), NEW, ...CLOUD_CMD]);
    expect(recordedArgs(b).some((a) => a.startsWith('--log-'))).toBe(false);
    expect(r.stdout).not.toContain('journalctl -t meta-lister-cloud');
  });

  it('a refused upgrade records nothing: cloud-run.args is as it was', () => {
    const b = box();
    const before = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8');
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_JOBS_SENDING: '[{"job_id":"job_01","state":"SENDING"}]' } });
    expect(r.status, r.out).toBe(2);
    expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toBe(before);
    expect(has(b, 'status')).toBe(false);
  });
});

describe('rollback-cloud.sh (STUB)', SCRIPT_TESTS, () => {
  // #531 (owner rule 2026-12-14): a hand restore after a successful upgrade is refused (the new cloud was reopened), so
  // these tests restore a record whose upgrade failed while held and whose automatic restore changed nothing.
  const upgraded = () => heldFailedUpgrade(box());

  it('by hand after an upgrade that failed while held: the latest record, verified backup, data aside, the old image on the pre-upgrade data', () => {
    const b = upgraded();
    const id = backupsOf(b)[0]!;
    const r = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(r.status, r.out).toBe(0);
    const failed = failedOf(b);
    expect(failed).toHaveLength(1);
    const s = r.steps;
    const stop = stepAt(s, 0, 'stop', '-t', '30', 'meta-lister-cloud');
    const rm = stepAt(s, stop, 'rm', 'meta-lister-cloud');
    const aside = stepAt(s, rm, '[mv]', 'data', failed[0]!);
    const copy = stepAt(s, aside, '[cp]', '-a', `backups/${id}/.`, 'data/');
    const start = stepAt(s, copy, 'run', '-d', '--name', 'meta-lister-cloud');
    expect(inOrder(stop, rm, aside, copy, start), r.logText).toBe(true);
    expect(s[start]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), OLD, ...CLOUD_CMD]);
    expect(cloudImage(b)).toBe(OLD);
    expect(has(b, 'data', 'migrated-by-new')).toBe(false);
    expect(has(b, 'data', 'SHA256SUMS')).toBe(false);
    expect(has(b, failed[0]!, 'migrated-by-new')).toBe(true);
    expect(history(b).at(-1)).toMatch(new RegExp(`^\\S+ rollback ${id} .*image=${OLD}.* result=ok$`));
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
    expect(r.steps.some((c) => isCall(c, '[crontab]', '-'))).toBe(true);
    expect(leavesTestmarketAlone(r), r.logText).toBe(true);
    expectNoSecrets(r, 'rollback');
    // --to takes the record id (or its backup folder). #531: a second restore of the same record is refused now (the old
    // cloud may have acted since the first): nothing changes. A successful --to backups/<id> is in the #531 tests below.
    const before = { h: history(b), failed: failedOf(b) };
    const again = run(b, 'rollback-cloud.sh', ['--to', `backups/${id}`, '--yes-replace-data']);
    expect(again.status, again.out).toBe(2);
    expect(again.stderr).toContain(`of ${id} was already restored`);
    expect(changing(again), again.logText).toEqual([]);
    expect(history(b)).toEqual(before.h);
    expect(failedOf(b)).toEqual(before.failed);
    expect(cloudImage(b)).toBe(OLD);
  });

  const spoiled: Array<{ what: string; says: string; spoil: (dir: string) => void }> = [
    { what: 'a changed file', says: 'SHA256SUMS', spoil: (dir) => writeFileSync(path.join(dir, 'pglite', 'PG_VERSION'), '16\n') },
    { what: 'no manifest', says: 'SHA256SUMS', spoil: (dir) => rmSync(path.join(dir, 'SHA256SUMS')) },
    { what: 'an extra file', says: 'SHA256SUMS', spoil: (dir) => writeFileSync(path.join(dir, 'extra-file'), 'x\n') },
    { what: 'a missing file', says: 'SHA256SUMS', spoil: (dir) => rmSync(path.join(dir, 'lease-signing-key.json')) },
    { what: 'no backup folder', says: 'missing', spoil: (dir) => rmSync(dir, { recursive: true }) },
  ];
  for (const c of spoiled) {
    it(`refuses a backup that does not verify (${c.what}), and changes nothing`, () => {
      const b = upgraded();
      c.spoil(path.join(b.folder, 'backups', backupsOf(b)[0] ?? 'x'));
      const before = history(b);
      const r = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
      expect(r.status, `${c.says}: ${r.out}`).toBe(2);
      expect(r.stderr).toContain(c.says);
      expect(changing(r), r.logText).toEqual([]);
      expect(crontabWrites(r)).toEqual([]);
      expect(r.steps.some((s) => s[0] === '[mv]' || s[0] === '[cp]')).toBe(false);
      expect(cloudImage(b)).toBe(NEW);
      expect(failedOf(b)).toEqual([]);
      expect(history(b)).toEqual(before);
    });
  }

  const refused: Array<{ what: string; args: string[]; stdin?: string; says: string; before?: (b: Box) => void }> = [
    { what: 'no confirmation', args: [], says: 'not confirmed' },
    { what: 'a typed "yes" instead of ROLLBACK', args: [], stdin: 'yes', says: 'not confirmed' },
    { what: 'an unknown record', args: ['--to', 'pre-upgrade-20200101-000000-aaaaaaa-to-bbbbbbb', '--yes-replace-data'], says: 'no upgrade record' },
    { what: 'a path that is not a record', args: ['--to', '../../etc', '--yes-replace-data'], says: 'not an upgrade record' },
    { what: 'no history', args: ['--yes-replace-data'], says: 'nothing to roll back', before: (b) => rmSync(path.join(b.folder, 'upgrade-history.log')) },
    { what: 'a removed old image', args: ['--yes-replace-data'], says: 'old image', before: (b) => writeFileSync(path.join(b.state, 'images'), `${NEW} ${NEW_ID}\n`) },
    { what: 'an unknown option', args: ['--bogus'], says: 'unknown option' },
  ];
  for (const c of refused) {
    it(`refuses ${c.what}, and changes nothing`, () => {
      const b = upgraded();
      c.before?.(b);
      const label = `${c.args.join(' ')} ${c.stdin ?? ''}`;
      const r = run(b, 'rollback-cloud.sh', c.args, c.stdin === undefined ? {} : { stdin: c.stdin });
      expect(r.status, `${label}: ${r.out}`).toBe(2);
      expect(r.stderr, label).toContain(c.says);
      expect(changing(r), `${label}\n${r.logText}`).toEqual([]);
      expect(crontabWrites(r), label).toEqual([]);
      expect(cloudImage(b), label).toBe(NEW);
      expect(failedOf(b), label).toEqual([]);
    });
  }

  it('a typed ROLLBACK confirms: the old image runs again', () => {
    const ok = upgraded();
    const typed = run(ok, 'rollback-cloud.sh', [], { stdin: 'ROLLBACK' });
    expect(typed.status, typed.out).toBe(0);
    expect(cloudImage(ok)).toBe(OLD);
  });

  it('uses the old image id with a warning when its tag now names another image', () => {
    const b = upgraded();
    writeFileSync(path.join(b.state, 'images'), `${NEW} ${NEW_ID}\n${OLD} sha256:${'9'.repeat(64)}\nx ${OLD_ID}\n`);
    const r = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(r.status, r.out).toBe(0);
    expect(r.stderr).toContain(OLD_ID);
    expect(runsOf(r).map(imageOfRun)).toEqual([OLD_ID]);
  });

  it('a failed copy of the backup: the cloud stays stopped (no old code on new data), the failed data kept', () => {
    const b = upgraded();
    const r = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: { STUB_CP_FAIL: '1' } });
    expect(r.status, r.out).toBe(1);
    expect(runsOf(r)).toEqual([]);
    expect(cloudImage(b)).toBe('');
    expect(failedOf(b)).toHaveLength(1);
    expect(has(b, failedOf(b)[0]!, 'migrated-by-new')).toBe(true);
    expect(history(b).at(-1)).toMatch(/ result=failed-at-copy$/);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
  });
});

describe('PGlite upgrades: held start, then reopened; no automatic or stale restore after the reopen (#531, owner rule 2026-12-14, STUB)', SCRIPT_TESTS, () => {
  const hostHealthz = (r: Run) => r.steps.map((c, i) => [c, i] as const).filter(([c]) => c[0] === '[curl]' && c.some((a) => a.endsWith('/healthz')));

  it('the held start: no published port and no network (--network none), /healthz inside the container, then started with its ports', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;
    const runs = runsOf(r);
    expect(runs, r.logText).toHaveLength(2);
    const [held, open] = runs as [string[], string[]];
    expect(held).toEqual(heldRunArgs(b.p, NEW));
    for (const a of ['-p', '--publish', '-P', '--publish-all', '0.0.0.0:8443:8443', 'bridge', 'meta-lister-upgrade-hold']) expect(held, a).not.toContain(a);
    expect(held.filter((a) => /^--net(work)?(=|$)/.test(a))).toEqual(['--network']);
    expect(held[held.indexOf('--network') + 1]).toBe('none');
    expect(open).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), NEW, ...CLOUD_CMD]);
    // No docker network is made, joined or removed on PGlite; the only exec is the held cloud's own /healthz.
    expect(r.calls.filter((c) => c[0] === 'network'), r.logText).toEqual([]);
    const execCalls = r.calls.filter((c) => c[0] === 'exec');
    expect(execCalls.length).toBeGreaterThan(0);
    expect(execCalls.every((c) => isCall(c, 'exec', 'meta-lister-cloud', 'node', '-e') && c.some((a) => a.includes('/healthz')))).toBe(true);
    const heldAt = s.indexOf(held);
    const heldHealth = s.indexOf(execCalls[0]!);
    const stopHeld = stepAt(s, heldAt, 'stop', '-t', '30', 'meta-lister-cloud');
    const rmHeld = stepAt(s, stopHeld, 'rm', 'meta-lister-cloud');
    const openAt = s.indexOf(open);
    expect(inOrder(heldAt, heldHealth, stopHeld, rmHeld, openAt), r.logText).toBe(true);
    // Nothing reached the held cloud from the host; /healthz through the port only after the start with ports.
    expect(hostHealthz(r).filter(([, i]) => i > heldAt && i < openAt)).toEqual([]);
    expect(hostHealthz(r).some(([, i]) => i > openAt)).toBe(true);
    expect(runHistory(b).map((x) => [x.image, x.published, x.network])).toEqual([
      [NEW, 'false', 'none'],
      [NEW, 'true', 'bridge'],
    ]);
    expect(kinds(b)).toEqual(['upgrade', 'upgrade', 'upgrade']);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expect(r.stdout).toContain('held');
    expect(r.stdout).toContain('reopen');
    expect(leavesTestmarketAlone(r), r.logText).toBe(true);
    expectNoSecrets(r, 'held PGlite start');
  });

  it('the reopened record is written before the cloud starts with its ports', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const id = backupsOf(b)[0]!;
    const [held, open] = runHistory(b);
    expect(held!.published).toBe('false');
    expect(held!.last, 'held: only the started record').toMatch(new RegExp(`^\\S+ upgrade ${id} .* result=started$`));
    expect(open!.published).toBe('true');
    expect(open!.last, 'with ports: the reopened record first').toMatch(new RegExp(`^\\S+ upgrade ${id} reopened \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$`));
  });

  const heldFailures: Array<{ what: string; step: string; env: Record<string, string> }> = [
    { what: 'the held start', step: 'start', env: { STUB_RUN_FAIL: NEW } },
    { what: 'no "cloud listening"', step: 'migrations', env: { STUB_MIGRATE_FAIL: NEW } },
    { what: 'a "cloud listening" line without its migrations', step: 'migrations', env: { STUB_LISTENING_NO_MIGRATIONS: NEW } },
    { what: '/healthz inside the container', step: 'healthz', env: { STUB_HEALTH_FAIL: NEW } },
    { what: 'testmarket restarted while held', step: 'testmarket-check', env: { STUB_TM_RESTART_ON_EXEC: '1' } },
  ];
  for (const c of heldFailures) {
    it(`a failure while held (${c.what}) restores by itself: the new image never had a port, the old one runs on the pre-upgrade data`, () => {
      const b = box();
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: c.env });
      expect(r.status, r.out).toBe(1);
      expect(r.stderr).toContain(`upgrade failed at ${c.step}`);
      expect(r.stderr).toContain('rolled back');
      expect(r.stderr).not.toContain('no automatic rollback');
      const runs = runsOf(r);
      expect(runs.map(imageOfRun)).toEqual([NEW, OLD]);
      expect(runs[0]).toEqual(heldRunArgs(b.p, NEW));
      expect(runs[1]).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), OLD, ...CLOUD_CMD]);
      expect(runHistory(b).filter((x) => x.image === NEW && x.published !== 'false')).toEqual([]);
      expect(history(b).some((l) => l.split(' ')[3] === 'reopened')).toBe(false);
      expect(kinds(b)).toEqual(['upgrade', 'upgrade', 'rollback']);
      expect(history(b)[1]).toMatch(new RegExp(` result=failed-at-${c.step}$`));
      expect(history(b)[2]).toMatch(/ result=ok$/);
      expect(cloudImage(b)).toBe(OLD);
      expect(cloudRunning(b)).toBe(true);
      expect(has(b, 'data', 'marker-live')).toBe(true);
      expect(has(b, 'data', 'migrated-by-new')).toBe(false);
      expect(failedOf(b)).toHaveLength(1);
      expect(has(b, failedOf(b)[0]!, 'migrated-by-new')).toBe(true);
      expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
      expect(leavesTestmarketAlone(r), r.logText).toBe(true);
    });
  }

  it('a failure after the reopen does NOT restore: the new cloud is left as it is, the step recorded, exit 1', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_PORT_HEALTH_FAIL: NEW } });
    expect(r.status, r.out).toBe(1);
    const id = backupsOf(b)[0]!;
    expect(r.stderr).toContain('upgrade failed at healthz, after');
    expect(r.stderr).not.toContain('rolling back');
    const err = r.stderr.split('\n').find((l) => l.includes('no automatic rollback:')) ?? '';
    for (const says of ['reopened on data/', 'Fix it forward', `backups/${id}`, 'reconciliation', 'separate founder approval', 'rollback-cloud.sh refuses it']) expect(err, says).toContain(says);
    // PGlite wording: no PostgreSQL database and no dump.
    for (const not of ['database', 'dump', '-pg', 'POSTGRES_BACKUPS']) expect(err, not).not.toContain(not);
    const h = history(b);
    expect(kinds(b)).toEqual(['upgrade', 'upgrade', 'upgrade']);
    expect(h[1]).toMatch(new RegExp(`^\\S+ upgrade ${id} reopened `));
    expect(h[2]).toMatch(/ result=failed-at-healthz reopened, no automatic rollback \(owner rule 2026-12-14\)$/);
    expect(runsOf(r).map(imageOfRun)).toEqual([NEW, NEW]);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expect(readFileSync(path.join(b.state, 'cloud.published'), 'utf8').trim()).toBe('true');
    expect(failedOf(b)).toEqual([]);
    expect(has(b, 'data', 'migrated-by-new')).toBe(true);
    expect(r.steps.some((s) => (s[0] === '[mv]' && s.includes('data')) || (s[0] === '[cp]' && s.includes(`backups/${id}/.`)))).toBe(false);
    expect(readFileSync(b.crontab, 'utf8'), 'backups resumed').toBe(cronFor(b.p));
    expect(leavesTestmarketAlone(r)).toBe(true);
  });

  /** What a refused restore must leave exactly as it was. */
  const snapshot = (b: Box) => ({
    history: history(b),
    image: cloudImage(b),
    running: cloudRunning(b),
    failed: failedOf(b),
    data: (readdirSync(path.join(b.folder, 'data'), { recursive: true }) as string[]).map(String).sort(),
    args: readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8'),
    crontab: readFileSync(b.crontab, 'utf8'),
  });
  const later = 'pre-upgrade-20991231-000000-abc1234-to-def5678';
  const refusals: Array<{ what: string; says: string; make: () => Box; byDefault: boolean }> = [
    {
      what: 'a reopened record (a failure after the reopen)',
      says: 'reopened the new cloud',
      make: () => {
        const b = box();
        expect(run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_PORT_HEALTH_FAIL: NEW } }).status).toBe(1);
        return b;
      },
      byDefault: true,
    },
    {
      what: 'a successful upgrade (reopened, then result=ok)',
      says: 'reopened the new cloud',
      make: () => {
        const b = box();
        expect(run(b, 'upgrade-cloud.sh', [COMMIT]).status).toBe(0);
        return b;
      },
      byDefault: true,
    },
    {
      what: 'an older record that ended result=ok (no reopened line: its cloud ran with ports from its start)',
      says: 'ended result=ok',
      make: () => {
        const b = box();
        expect(run(b, 'upgrade-cloud.sh', [COMMIT]).status).toBe(0);
        const file = path.join(b.folder, 'upgrade-history.log');
        writeFileSync(file, history(b).filter((l) => l.split(' ')[3] !== 'reopened').map((l) => `${l}\n`).join(''));
        return b;
      },
      byDefault: true,
    },
    {
      what: 'a record a rollback already restored (the automatic restore after a held failure)',
      says: 'already restored',
      make: () => {
        const b = box();
        expect(run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW } }).status).toBe(1);
        expect(history(b).at(-1)).toMatch(/ rollback .* result=ok$/);
        return b;
      },
      byDefault: true,
    },
    {
      what: 'a record with a later upgrade started after it',
      says: `a later upgrade ${later}`,
      make: () => {
        const b = heldFailedUpgrade(box());
        appendFileSync(
          path.join(b.folder, 'upgrade-history.log'),
          `2099-12-31T00:00:00Z upgrade ${later} old=${OLD} old_id=${OLD_ID} new=meta-lister-pilot:def5678 new_id=sha256:${'3'.repeat(64)} backup=backups/${later} result=started\n`,
        );
        return b;
      },
      byDefault: false,
    },
  ];
  for (const c of refusals) {
    it(`rollback-cloud.sh refuses ${c.what} (exit 2): a reconciliation and a founder approval; nothing changes`, () => {
      const b = c.make();
      const id = backupsOf(b).sort()[0]!;
      const before = snapshot(b);
      const tries: Array<{ args: string[]; stdin?: string }> = [{ args: ['--to', id, '--yes-replace-data'] }, { args: ['--to', `backups/${id}`], stdin: 'ROLLBACK' }];
      if (c.byDefault) tries.push({ args: ['--yes-replace-data'] });
      for (const t of tries) {
        const label = `${c.what}: ${t.args.join(' ')} ${t.stdin ?? ''}`;
        const rb = run(b, 'rollback-cloud.sh', t.args, t.stdin === undefined ? {} : { stdin: t.stdin });
        expect(rb.status, `${label}\n${rb.out}`).toBe(2);
        for (const says of ['REFUSED', c.says, id, 'reconciliation', 'separate founder approval', 'Nothing was changed']) expect(rb.stderr, `${label}: ${says}`).toContain(says);
        expect(rb.stderr, label).not.toContain('Type ROLLBACK');
        expect(changing(rb), `${label}\n${rb.logText}`).toEqual([]);
        expect(crontabWrites(rb), label).toEqual([]);
        expect(rb.steps.some((s) => s[0] === '[mv]' || s[0] === '[cp]'), label).toBe(false);
        expect(snapshot(b), label).toEqual(before);
      }
    });
  }

  it('a hand restore of a held-failure record whose automatic restore failed still works, once', () => {
    const b = box();
    const up = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW, STUB_RUN_FAIL: OLD } });
    expect(up.status, up.out).toBe(1);
    expect(up.stderr).toContain('the rollback failed too');
    expect(history(b).at(-1)).toMatch(/ rollback .* result=failed-at-start$/);
    const id = backupsOf(b)[0]!;
    const rb = run(b, 'rollback-cloud.sh', ['--to', `backups/${id}`], { stdin: 'ROLLBACK' });
    expect(rb.status, rb.out).toBe(0);
    expect(rb.stderr).toContain('Type ROLLBACK');
    expect(runsOf(rb)).toEqual([['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), OLD, ...CLOUD_CMD]]);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(has(b, 'data', 'marker-live')).toBe(true);
    expect(has(b, 'data', 'migrated-by-new')).toBe(false);
    expect(failedOf(b)).toHaveLength(2);
    expect(history(b).at(-1)).toMatch(new RegExp(`^\\S+ rollback ${id} .*image=${OLD}.* result=ok$`));
    expect(leavesTestmarketAlone(rb)).toBe(true);
    const before = snapshot(b);
    const again = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(again.status, again.out).toBe(2);
    expect(again.stderr).toContain('already restored');
    expect(snapshot(b)).toEqual(before);
  });

  it('the record checks match the record id exactly: lines of a record whose id starts with it do not refuse it', () => {
    const b = heldFailedUpgrade(box());
    const id = backupsOf(b)[0]!;
    const other = `${id}-to-1234567`;
    const fields = `old=${OLD} old_id=${OLD_ID} new=meta-lister-pilot:1234567 new_id=sha256:${'4'.repeat(64)} backup=backups/${other}`;
    const file = path.join(b.folder, 'upgrade-history.log');
    const own = readFileSync(file, 'utf8');
    writeFileSync(
      file,
      `2026-01-01T00:00:00Z upgrade ${other} ${fields} result=started\n2026-01-01T00:01:00Z upgrade ${other} reopened 2026-01-01T00:01:00Z\n` +
        `2026-01-01T00:02:00Z upgrade ${other} ${fields} result=ok\n${own}` +
        `2099-01-01T00:00:00Z rollback ${other} image=${OLD} failed_data=none backup=backups/${other} result=ok\n`,
    );
    const rb = run(b, 'rollback-cloud.sh', ['--to', id, '--yes-replace-data']);
    expect(rb.status, rb.out).toBe(0);
    expect(cloudImage(b)).toBe(OLD);
    expect(history(b).at(-1)).toMatch(new RegExp(`^\\S+ rollback ${id} .* result=ok$`));
  });
});

// --- PostgreSQL (#517, cutover B2). STUB: the database is a few lines per file in the stub's state, never a server. ---
/** A stub value in the stub's cloud.env, never a real password. */
const PG_PASSWORD = 'pgStubPw8Rt2Lm5Qx9Zr3Vb7Nc1';
const PG_URL = `postgres://metalister:${PG_PASSWORD}@meta-lister-postgres:5432/metalister`;
/** The migrations the database has before the upgrade (src-abc1234's migrate.ts lists these, then `brings`). */
const PG_BEFORE = ['0001_init', '0002_enrollment'];
const migrateTs = (ids: string[]) =>
  [
    "import { sql as init } from '../migrations/0001_init.js';",
    '',
    'export const MIGRATIONS: { id: string; sql: string }[] = [',
    ...ids.map((id, i) => `  { id: '${id}', sql: m${i} },`),
    '];',
    '',
  ].join('\n');
const pgFile = (b: Box, ...rel: string[]) => path.join(b.state, ...rel);
const pgDb = (b: Box, name: string) => readFileSync(pgFile(b, 'pgdb', name), 'utf8');
const pgDbs = (b: Box) => readdirSync(pgFile(b, 'pgdb')).sort();
/** "<image> <database>" for every start of meta-lister-cloud with a DATABASE_URL. */
const pgRuns = (b: Box) => (existsSync(pgFile(b, 'pg-runs')) ? readFileSync(pgFile(b, 'pg-runs'), 'utf8').split('\n').filter((l) => l !== '') : []);
const execs = (r: Run, tool?: string) => r.calls.filter((c) => c[0] === 'exec' && (tool === undefined || c.includes(tool)));
const cloudEnvOf = (b: Box) => readFileSync(path.join(b.folder, 'cloud.env'), 'utf8');
const CLOUD_ENV_PG = `CLOUD_PUBLIC_URL=https://${LAN_IP}:8443\nDATABASE_URL=${PG_URL}\nCLOUD_LOG_LEVEL=info\n`;

/**
 * cloudhost after the cutover: DATABASE_URL in cloud.env (mode 600), the running cloud started with it, data/pglite
 * renamed (POSTGRES_CUTOVER.md step g), meta-lister-postgres running with the database `metalister` at PG_BEFORE. The new
 * commit's migrate.ts lists PG_BEFORE and then `brings`; the new image applies `brings` when it starts.
 */
function pgBox(brings: string[]): Box {
  const b = box();
  writeFileSync(path.join(b.folder, 'cloud.env'), CLOUD_ENV_PG, { mode: 0o600 });
  renameSync(path.join(b.folder, 'data', 'pglite'), path.join(b.folder, 'data', 'pglite.pre-cutover-20261214-010203'));
  writeFileSync(pgFile(b, 'pg.running'), 'true\n');
  mkdirSync(pgFile(b, 'pgdb'));
  writeFileSync(pgFile(b, 'pgdb', 'metalister'), [...PG_BEFORE.map((id) => `migration ${id}`), 'row written-before-upgrade', ''].join('\n'));
  writeFileSync(pgFile(b, 'cloud.env-lines'), `PATH=/usr/local/bin\nDATABASE_URL=${PG_URL}\n`);
  writeFileSync(pgFile(b, 'new-brings'), brings.map((id) => `migration ${id}\n`).join(''));
  mkdirSync(path.join(b.folder, 'src-abc1234', 'src', 'cloud', 'db'), { recursive: true });
  writeFileSync(path.join(b.folder, 'src-abc1234', 'src', 'cloud', 'db', 'migrate.ts'), migrateTs([...PG_BEFORE, ...brings]));
  return b;
}

function expectNoPgSecret(r: Run, label: string) {
  expect(r.logText.includes(PG_PASSWORD), `${label}: the database password in a command argument`).toBe(false);
  expect(r.out.includes(PG_PASSWORD), `${label}: the database password in the output`).toBe(false);
  expectNoSecrets(r, label);
}
/** Nothing changed by a refused PostgreSQL upgrade: only reads (inspect, psql SELECT), the cloud as it was. */
function expectPgUpgradeRefused(b: Box, r: Run, says: string, label: string) {
  expect(r.status, `${label}\n${r.out}`).toBe(2);
  expect(r.stderr, label).toContain('REFUSED');
  expect(r.stderr, label).toContain(says);
  expect(r.calls.filter((c) => !isProbe(c) && ['build', 'stop', 'rm', 'run', 'start'].includes(c[0]!)), `${label}\n${r.logText}`).toEqual([]);
  expect(execs(r).filter((c) => !c.includes('psql')), label).toEqual([]);
  expect(crontabWrites(r), label).toEqual([]);
  expect(cloudImage(b), label).toBe(OLD);
  expect(cloudRunning(b), label).toBe(true);
  expect(backupsOf(b), label).toEqual([]);
  expect(history(b), label).toEqual([]);
  expectNoPgSecret(r, label);
}

describe('upgrade-cloud.sh and rollback-cloud.sh on PostgreSQL (#517, STUB: stub docker with a stub database)', SCRIPT_TESTS, () => {
  it('no migration the database lacks: no dump, the stop as today; the rollback is the old image on the same database', () => {
    const b = pgBox([]);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;

    // Read-only first: the migrations the database has, read as the cloud's role, the password handed over by name.
    const read = execs(r, 'psql');
    expect(read.length, r.logText).toBeGreaterThan(0);
    for (const c of read) {
      expect(c.slice(0, 4)).toEqual(['exec', '-e', 'PGPASSWORD', 'meta-lister-postgres']);
      expect(c).toEqual(expect.arrayContaining(['-U', 'metalister', '-d', 'metalister', 'SELECT id FROM schema_migrations ORDER BY id']));
    }
    expect(readFileSync(pgFile(b, 'exec-env'), 'utf8')).toContain(`PGPASSWORD=${PG_PASSWORD}\n`);
    expect(stepAt(s, 0, 'exec')).toBeLessThan(stepAt(s, 0, 'stop'));
    expect(r.stdout).toContain('no migration the database lacks');

    // No dump: between the stop and the switch only the copy of data/, as on PGlite.
    expect(execs(r, 'pg_dump')).toEqual([]);
    const stop = stepAt(s, 0, 'stop', '-t', '30', 'meta-lister-cloud');
    const rm = stepAt(s, 0, 'rm', 'meta-lister-cloud');
    expect(inOrder(stop, rm)).toBe(true);
    expect(s.slice(stop, rm).filter((c) => c[0] === 'exec')).toEqual([]);
    const backups = backupsOf(b);
    expect(backups).toHaveLength(1);
    expect(verifies(path.join(b.folder, 'backups', backups[0]!))).toBe(true);
    const h = history(b);
    expect(h).toHaveLength(2);
    for (const line of h) for (const field of [' database=metalister ', ' dump=none ', ' new_migrations=none ']) expect(line, field).toContain(field);
    expect(pgRuns(b)).toEqual([`${NEW} metalister`]);
    expect(r.calls.filter((c) => c[0] === 'network'), 'no hold network without a dump').toEqual([]);
    expect(runsOf(r).every((c) => c.includes('-p')), 'the no-dump start is as before').toBe(true);
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expectNoPgSecret(r, 'pg upgrade, no migration');

    // The rollback by hand: the old image on the same database. No new database, no restore, cloud.env as it was.
    const rb = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(rb.status, rb.out).toBe(0);
    expect(execs(rb)).toEqual([]);
    expect(pgDbs(b)).toEqual(['metalister']);
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expect(pgRuns(b)).toEqual([`${NEW} metalister`, `${OLD} metalister`]);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(failedOf(b)).toHaveLength(1);
    expect(has(b, 'data', 'pglite.pre-cutover-20261214-010203', 'PG_VERSION')).toBe(true);
    expect(rb.stdout).toContain('same database');
    expect(history(b).at(-1)).toMatch(new RegExp(`^\\S+ rollback ${backups[0]} .* database=metalister result=ok$`));
    expect(leavesTestmarketAlone(rb)).toBe(true);
    expectNoPgSecret(rb, 'pg rollback, same database');
  });

  const HOLD = 'meta-lister-upgrade-hold';
  /** An upgrade that brings a migration, its held phase failed (STUB_HEALTH_FAIL) and its automatic restore failed too. */
  const heldFailedRestoreFailed = () => {
    const b = pgBox(['0003_stub_new']);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW, STUB_RESTORE_FAIL: '1' } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('the rollback failed too');
    return b;
  };
  const isRestoreDb = (n: string) => /^metalister_restore_\d{8}_\d{6}(_\d+)?$/.test(n);
  const isFailedDb = (n: string) => /^metalister_failed_\d{8}_\d{6}(_\d+)?$/.test(n);

  it('a new migration: pg_dump with the cloud stopped, before the switch; the new image is checked HELD, then reopened', () => {
    const b = pgBox(['0003_stub_new']);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;
    const stop = stepAt(s, 0, 'stop', '-t', '30', 'meta-lister-cloud');
    const dump = s.findIndex((c) => c[0] === 'exec' && c.includes('pg_dump'));
    const readBack = s.findIndex((c) => c[0] === 'exec' && c.includes('pg_restore') && c.includes('--list'));
    const rm = stepAt(s, 0, 'rm', 'meta-lister-cloud');
    const start = stepAt(s, 0, 'run', '-d', '--name', 'meta-lister-cloud');
    expect(inOrder(stop, dump, readBack, rm, start), r.logText).toBe(true);
    expect(s[dump]!.slice(0, 4)).toEqual(['exec', '-e', 'PGPASSWORD', 'meta-lister-postgres']);
    expect(s[dump]).toEqual(expect.arrayContaining(['pg_dump', '-Fc', '-U', 'metalister', '-d', 'metalister']));
    expect(r.stdout).toContain('0003_stub_new');

    const backups = backupsOf(b).sort();
    expect(backups).toHaveLength(2);
    const id = backups[0]!;
    expect(backups[1]).toBe(`${id}-pg`);
    const dumpDir = path.join(b.folder, 'backups', `${id}-pg`);
    expect(readdirSync(dumpDir).sort()).toEqual(['SHA256SUMS', 'metalister.dump']);
    expect(verifies(dumpDir)).toBe(true);
    const dumped = readFileSync(path.join(dumpDir, 'metalister.dump'), 'utf8');
    expect(dumped).toMatch(/^PGDMP/);
    expect(dumped).toContain('row written-before-upgrade');
    expect(dumped, 'the dump is from before the new code ran').not.toContain('0003_stub_new');
    expect(verifies(path.join(b.folder, 'backups', id))).toBe(true);
    const h = history(b);
    expect(h).toHaveLength(3);
    expect(h[0]).toMatch(/ result=started$/);
    for (const field of [' database=metalister ', ` dump=backups/${id}-pg/metalister.dump `, ' new_migrations=0003_stub_new ']) expect(h[0], field).toContain(field);
    expect(h[1]).toMatch(new RegExp(`^\\S+ upgrade ${id} reopened \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$`));
    expect(h[2]).toMatch(/ result=ok$/);
    expect(pgDb(b, 'metalister')).toContain('migration 0003_stub_new');
    expect(pgDbs(b)).toEqual(['metalister']);
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expectNoPgSecret(r, 'pg upgrade, new migration');
  });

  it('the held start: no published port, only the internal hold network PostgreSQL joins; /healthz through docker exec; then reopened', () => {
    const b = pgBox(['0003_stub_new']);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;
    const runs = runsOf(r);
    expect(runs, r.logText).toHaveLength(2);
    const [held, open] = runs as [string[], string[]];
    // Held: the recorded arguments without -p and without the normal network, on the internal hold network.
    expect(held).not.toContain('-p');
    expect(held).not.toContain('0.0.0.0:8443:8443');
    expect(held).not.toContain('bridge');
    expect(held.filter((a) => a === '--network')).toHaveLength(1);
    expect(held[held.indexOf('--network') + 1]).toBe(HOLD);
    expect(held).toEqual(expect.arrayContaining(['--env-file', `${b.p}/cloud.env`, NEW]));
    // Reopened: exactly the recorded arguments, ports and network included.
    expect(open).toEqual(['run', '-d', '--name', 'meta-lister-cloud', ...upgradedArgs(b.p, uidGid()), NEW, ...CLOUD_CMD]);

    const create = s.findIndex((c) => isCall(c, 'network', 'create', '--internal', HOLD));
    const connect = s.findIndex((c) => isCall(c, 'network', 'connect', HOLD, 'meta-lister-postgres'));
    const heldRun = s.indexOf(held);
    const heldHealth = s.findIndex((c) => isCall(c, 'exec', 'meta-lister-cloud', 'node', '-e') && c.some((a) => a.includes('/healthz')));
    const heldCheck = s.findIndex((c, i) => i > heldRun && c[0] === 'exec' && c.includes('SELECT id FROM schema_migrations ORDER BY id'));
    const stopHeld = stepAt(s, heldRun, 'stop', '-t', '30', 'meta-lister-cloud');
    const openRun = s.indexOf(open);
    const disconnect = s.findIndex((c) => c[0] === 'network' && c[1] === 'disconnect' && c.includes(HOLD) && c.includes('meta-lister-postgres'));
    const removeNet = s.findIndex((c) => isCall(c, 'network', 'rm', HOLD));
    expect(inOrder(create, connect, heldRun, heldHealth, stopHeld, openRun, disconnect, removeNet), r.logText).toBe(true);
    expect(inOrder(heldRun, heldCheck, stopHeld), 'schema_migrations is checked while held').toBe(true);
    // No /healthz from the host while held: the held cloud has no port.
    const curls = s.map((c, i) => [c, i] as const).filter(([c]) => c[0] === '[curl]' && c.some((a) => a.endsWith('/healthz')));
    expect(curls.filter(([, i]) => i > heldRun && i < stopHeld)).toEqual([]);
    expect(curls.some(([, i]) => i > openRun)).toBe(true);
    expect(existsSync(pgFile(b, 'net', HOLD)), 'the hold network is removed').toBe(false);
    expect(r.stdout).toContain('held');
    expect(r.stdout).toContain('reopened');
    expectNoPgSecret(r, 'held start');
  });

  it('a leftover hold network from an earlier run is removed first, PostgreSQL disconnected from it', () => {
    const b = pgBox(['0003_stub_new']);
    mkdirSync(pgFile(b, 'net'));
    writeFileSync(pgFile(b, 'net', HOLD), 'internal\nmeta-lister-postgres\n');
    const r = run(b, 'upgrade-cloud.sh', [COMMIT]);
    expect(r.status, r.out).toBe(0);
    const s = r.steps;
    const firstRm = s.findIndex((c) => isCall(c, 'network', 'rm', HOLD));
    const create = s.findIndex((c) => isCall(c, 'network', 'create', '--internal', HOLD));
    expect(inOrder(firstRm, create), r.logText).toBe(true);
    expect(existsSync(pgFile(b, 'net', HOLD))).toBe(false);
    expect(cloudImage(b)).toBe(NEW);
  });

  it('a failed upgrade with no new migration rolls back by itself: the old image on the same database', () => {
    const b = pgBox([]);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('upgrade failed at healthz');
    expect(r.stderr).toContain('rolled back');
    expect(pgDbs(b)).toEqual(['metalister']);
    expect(pgRuns(b)).toEqual([`${NEW} metalister`, `${OLD} metalister`]);
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(r.calls.filter((c) => c[0] === 'network')).toEqual([]);
    expect(history(b).map((l) => l.split(' ')[1])).toEqual(['upgrade', 'upgrade', 'rollback']);
    expect(history(b).at(-1)).toContain(' database=metalister ');
    expect(leavesTestmarketAlone(r)).toBe(true);
    expectNoPgSecret(r, 'no new migration, automatic rollback');
  });

  for (const c of <Array<{ what: string; env: Record<string, string>; step: string; says?: string }>>[
    { what: 'its /healthz inside the container', env: { STUB_HEALTH_FAIL: NEW }, step: 'healthz' },
    { what: 'its migrations', env: { STUB_MIGRATE_FAIL: NEW }, step: 'migrations' },
  ]) {
    it(`a failure while HELD (${c.what}) restores by itself: the dump under the canonical name, cloud.env unchanged`, () => {
      const b = pgBox(['0003_stub_new']);
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: c.env });
      expect(r.status, r.out).toBe(1);
      expect(r.stderr).toContain(`upgrade failed at ${c.step}`);
      expect(r.stderr).toContain('rolled back');
      // The held cloud never had a port: one run, on the hold network.
      const runs = runsOf(r).filter((a) => imageOfRun(a) === NEW);
      expect(runs).toHaveLength(1);
      expect(runs[0]).not.toContain('-p');
      expect(history(b).some((l) => l.includes(' reopened'))).toBe(false);
      // The restore: a temporary database renamed to metalister; the database the new code migrated kept.
      const dbs = pgDbs(b);
      expect(dbs).toHaveLength(2);
      expect(dbs).toContain('metalister');
      const failed = dbs.find(isFailedDb)!;
      expect(failed, dbs.join(',')).toBeDefined();
      expect(pgDb(b, 'metalister')).toContain('row written-before-upgrade');
      expect(pgDb(b, 'metalister')).not.toContain('0003_stub_new');
      expect(pgDb(b, failed)).toContain('migration 0003_stub_new');
      expect(cloudEnvOf(b), 'cloud.env is never rewritten').toBe(CLOUD_ENV_PG);
      expect(pgRuns(b)).toEqual([`${NEW} metalister`, `${OLD} metalister`]);
      expect(cloudImage(b)).toBe(OLD);
      expect(cloudRunning(b)).toBe(true);
      expect(existsSync(pgFile(b, 'net', HOLD)), 'the hold network is removed').toBe(false);
      expect(history(b).map((l) => l.split(' ')[1])).toEqual(['upgrade', 'upgrade', 'rollback']);
      expect(history(b).at(-1)).toContain(` database=metalister database_failed=${failed} `);
      expect(leavesTestmarketAlone(r)).toBe(true);
      expectNoPgSecret(r, `held failure at ${c.step}`);
    });
  }

  it('a failure after the reopen does NOT restore: the new cloud keeps running, the step recorded, exit 1', () => {
    const b = pgBox(['0003_stub_new']);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_PORT_HEALTH_FAIL: NEW } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('no automatic rollback');
    expect(r.stderr).toContain('reconciliation');
    expect(r.stderr).not.toContain('rolling back');
    const h = history(b);
    expect(h.map((l) => l.split(' ')[1])).toEqual(['upgrade', 'upgrade', 'upgrade']);
    expect(h[1]).toContain(' reopened ');
    expect(h[2]).toMatch(/ result=failed-at-healthz reopened, no automatic rollback \(owner rule 2026-12-14\)$/);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expect(readFileSync(pgFile(b, 'cloud.published'), 'utf8').trim()).toBe('true');
    expect(pgDbs(b)).toEqual(['metalister']);
    expect(pgDb(b, 'metalister')).toContain('row written-by-new');
    expect(execs(r, 'pg_restore').filter((c) => !c.includes('--list'))).toEqual([]);
    expect(failedOf(b)).toEqual([]);
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expect(readFileSync(b.crontab, 'utf8'), 'backups resumed').toBe(cronFor(b.p));
    expectNoPgSecret(r, 'failure after reopen');
  });

  it('a hand-run restore after the reopen is refused (exit 2): it needs a reconciliation and a founder approval; nothing changes', () => {
    const b = pgBox(['0003_stub_new']);
    expect(run(b, 'upgrade-cloud.sh', [COMMIT]).status).toBe(0);
    const before = { h: history(b), db: pgDb(b, 'metalister'), env: cloudEnvOf(b), args: readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8') };
    for (const args of [['--yes-replace-data'], ['--to', backupsOf(b).sort()[0]!, '--yes-replace-data']]) {
      const rb = run(b, 'rollback-cloud.sh', args);
      expect(rb.status, rb.out).toBe(2);
      expect(rb.stderr).toContain('REFUSED');
      expect(rb.stderr).toContain('reopened');
      expect(rb.stderr).toContain('reconciliation');
      expect(rb.stderr).toContain('separate founder approval');
      expect(rb.stderr).toContain('Nothing was changed');
      expect(changing(rb), rb.logText).toEqual([]);
      expect(execs(rb)).toEqual([]);
      expect(crontabWrites(rb)).toEqual([]);
      expect(history(b)).toEqual(before.h);
      expect(pgDbs(b)).toEqual(['metalister']);
      expect(pgDb(b, 'metalister')).toBe(before.db);
      expect(cloudEnvOf(b)).toBe(before.env);
      expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toBe(before.args);
      expect(cloudImage(b)).toBe(NEW);
      expect(cloudRunning(b)).toBe(true);
      expect(failedOf(b)).toEqual([]);
      expect(has(b, 'data', 'migrated-by-new')).toBe(true);
      expectNoPgSecret(rb, 'restore after reopen');
    }
  });

  it('a failed dump stops the upgrade before the switch: the old cloud starts again on the untouched database', () => {
    const b = pgBox(['0003_stub_new']);
    const before = pgDb(b, 'metalister');
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_DUMP_FAIL: '1' } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('pg_dump');
    expect(r.stderr).toContain('nothing was upgraded');
    const s = r.steps;
    expect(inOrder(stepAt(s, 0, 'stop'), s.findIndex((c) => c[0] === 'exec' && c.includes('pg_dump')), stepAt(s, 0, 'start', 'meta-lister-cloud')), r.logText).toBe(true);
    expect(r.calls.filter((c) => c[0] === 'rm' || (c[0] === 'run' && !isProbe(c)))).toEqual([]);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    expect(pgDb(b, 'metalister')).toBe(before);
    expect(pgRuns(b)).toEqual([]);
    expect(backupsOf(b)).toEqual([]);
    expect(history(b)).toEqual([]);
    expect(readFileSync(b.crontab, 'utf8')).toBe(cronFor(b.p));
    expectNoPgSecret(r, 'failed dump');
  });

  it('a hand-run restore before any reopen (the automatic one failed): the dump under the canonical name, the ROLLBACK prompt warns', () => {
    const b = heldFailedRestoreFailed();
    expect(cloudImage(b), 'the failed automatic restore leaves the cloud removed').toBe('');
    expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
    expect(pgDb(b, 'metalister'), 'metalister as the new code left it').toContain('row written-by-new');
    const half = pgDbs(b).filter(isRestoreDb);
    expect(half, 'the half-restored database is kept').toHaveLength(1);
    expect(history(b).at(-1)).toMatch(/ rollback .* result=failed-at-restore$/);

    const rb = run(b, 'rollback-cloud.sh', [], { stdin: 'ROLLBACK' });
    expect(rb.status, rb.out).toBe(0);
    expect(rb.stderr).toContain('Type ROLLBACK');
    expect(rb.stderr).toContain('may be repeated');
    expect(rb.stderr).toContain("a founder's approval");
    const restore = execs(rb, 'pg_restore');
    expect(restore).toHaveLength(1);
    expect(restore[0]!.slice(0, 5)).toEqual(['exec', '-i', '-e', 'PGPASSWORD', 'meta-lister-postgres']);
    expect(restore[0]).toEqual(expect.arrayContaining(['--exit-on-error', '--no-owner', '--no-privileges', '-U', 'metalister']));
    const into = restore[0]![restore[0]!.indexOf('-d') + 1]!;
    expect(isRestoreDb(into), into).toBe(true);
    expect(readFileSync(pgFile(b, 'pg-sql'), 'utf8')).toContain(`CREATE DATABASE ${into} OWNER metalister TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8';`);
    const dbs = pgDbs(b);
    const failed = dbs.find(isFailedDb)!;
    expect(dbs.sort()).toEqual(['metalister', failed, ...half].sort());
    expect(readFileSync(pgFile(b, 'pg-sql'), 'utf8')).toContain(`BEGIN;\nALTER DATABASE metalister RENAME TO ${failed};\nALTER DATABASE ${into} RENAME TO metalister;\nCOMMIT;`);
    expect(pgDb(b, 'metalister')).toContain('row written-before-upgrade');
    expect(pgDb(b, 'metalister')).not.toContain('written-by-new');
    expect(pgDb(b, failed)).toContain('row written-by-new');
    // The cloud is still removed from the failed automatic rollback: the restore and the renames run before the old image starts.
    const rs = rb.steps;
    expect(stepAt(rs, 0, 'rm', 'meta-lister-cloud'), 'nothing to remove').toBe(-1);
    expect(inOrder(rs.indexOf(restore[0]!), stepAt(rs, 0, 'run', '-d')), rb.logText).toBe(true);
    expect(cloudEnvOf(b), 'cloud.env is never rewritten').toBe(CLOUD_ENV_PG);
    expect(pgRuns(b).at(-1)).toBe(`${OLD} metalister`);
    expect(cloudImage(b)).toBe(OLD);
    expect(cloudRunning(b)).toBe(true);
    const last = history(b).at(-1)!;
    expect(last).toMatch(/ rollback .* result=ok$/);
    expect(last).toContain(` database=metalister database_failed=${failed} `);
    expect(leavesTestmarketAlone(rb)).toBe(true);
    expectNoPgSecret(rb, 'hand-run restore');
  });

  for (const c of <Array<{ what: string; env: Record<string, string>; step: string; says?: string }>>[
    { what: 'a rename that fails', env: { STUB_RENAME_FAIL: '1' }, step: 'rename', says: 'metalister is as the newer code left it' },
    { what: 'another session connected to metalister', env: { STUB_PG_SESSIONS: '1' }, step: 'sessions', says: 'other session' },
  ]) {
    it(`${c.what}: nothing renamed, cloud.env unchanged, the cloud stays removed, it says what is where (exit 1)`, () => {
      const b = heldFailedRestoreFailed();
      const dbsBefore = pgDbs(b);
      const rb = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: c.env });
      expect(rb.status, rb.out).toBe(1);
      expect(rb.stderr).toContain(`rollback failed at ${c.step}`);
      expect(rb.stderr).toContain(c.says);
      expect(rb.stderr).toContain('holds the restored dump');
      expect(rb.stderr).toContain('cloud.env is unchanged');
      const added = pgDbs(b).filter((n) => !dbsBefore.includes(n));
      expect(added).toHaveLength(1);
      expect(isRestoreDb(added[0]!)).toBe(true);
      expect(pgDb(b, 'metalister')).toContain('row written-by-new');
      expect(pgDbs(b).filter(isFailedDb)).toEqual([]);
      expect(cloudEnvOf(b)).toBe(CLOUD_ENV_PG);
      expect(runsOf(rb)).toEqual([]);
      expect(cloudImage(b)).toBe('');
      expect(history(b).at(-1)).toMatch(new RegExp(` rollback .* result=failed-at-${c.step}$`));
      expectNoPgSecret(rb, c.what);
    });
  }

  it('a restore without room for the database in the PostgreSQL volume: refused (exit 2) before anything changes', () => {
    const b = heldFailedRestoreFailed();
    const dbsBefore = pgDbs(b);
    const h = history(b);
    // 4.45 GB in the database, 1 GB free in the volume (measured inside meta-lister-postgres).
    const rb = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: { STUB_PG_DF_AVAIL_KB: String(1024 * 1024) } });
    expect(rb.status, rb.out).toBe(2);
    expect(rb.stderr).toContain('REFUSED');
    expect(rb.stderr).toContain('PostgreSQL volume');
    expect(execs(rb, 'df')).toHaveLength(1);
    expect(changing(rb).filter((c) => c[0] !== 'exec')).toEqual([]);
    expect(execs(rb).filter((c) => c.includes('pg_restore'))).toEqual([]);
    expect(pgDbs(b)).toEqual(dbsBefore);
    expect(history(b)).toEqual(h);
    expect(crontabWrites(rb)).toEqual([]);
  });

  it('a restore without room for its WAL in the PostgreSQL volume: refused (exit 2); the room is the database plus max_wal_size', () => {
    // 4.45 GB in the database and 5 GB free in the volume: room for the database, not for 4 GB of WAL on top.
    const free = String(5 * 1024 * 1024);
    const b = heldFailedRestoreFailed();
    const dbsBefore = pgDbs(b);
    const h = history(b);
    const rb = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: { STUB_PG_DF_AVAIL_KB: free, STUB_PG_MAX_WAL_SIZE: '4GB' } });
    expect(rb.status, rb.out).toBe(2);
    expect(rb.stderr).toContain('REFUSED');
    expect(rb.stderr).toContain('PostgreSQL volume');
    expect(rb.stderr).toContain('max_wal_size');
    expect(rb.stderr).toContain('Nothing was changed');
    expect(changing(rb).filter((c) => c[0] !== 'exec')).toEqual([]);
    expect(execs(rb).filter((c) => c.includes('pg_restore'))).toEqual([]);
    expect(pgDbs(b)).toEqual(dbsBefore);
    expect(history(b)).toEqual(h);
    expect(crontabWrites(rb)).toEqual([]);

    // The same free space with the server's max_wal_size at 512MB: 4.45 GB + 0.5 GB fits, the restore goes on.
    const ok = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: { STUB_PG_DF_AVAIL_KB: free, STUB_PG_MAX_WAL_SIZE: '512MB' } });
    expect(ok.status, ok.out).toBe(0);
    expect(history(b).at(-1)).toMatch(/ rollback .* result=ok$/);
    expect(pgDb(b, 'metalister')).toContain('row written-before-upgrade');
  });

  for (const c of <Array<{ what: string; env: Record<string, string> }>>[
    { what: 'room for neither the database nor its WAL', env: { STUB_PG_DF_AVAIL_KB: String(1024 * 1024) } },
    { what: 'room for the database but not for max_wal_size on top', env: { STUB_PG_DF_AVAIL_KB: String(5 * 1024 * 1024), STUB_PG_MAX_WAL_SIZE: '4GB' } },
  ]) {
    it(`an upgrade that takes a dump, with ${c.what} in the PostgreSQL volume: refused (exit 2) before the old cloud stops`, () => {
      // A failure while held restores the dump into a new database in that volume: without room, the restore would refuse
      // and the held cloud would be left without its database.
      const b = pgBox(['0003_stub_new']);
      const args = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8');
      const db = pgDb(b, 'metalister');
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: c.env });
      expect(r.status, r.out).toBe(2);
      expect(r.stderr).toContain('REFUSED');
      expect(r.stderr).toContain('PostgreSQL volume');
      expect(r.stderr).toContain('max_wal_size');
      expect(r.stderr).toContain('Nothing was changed');
      expect(execs(r, 'df'), r.logText).toHaveLength(1);
      expect(execs(r).filter((x) => !x.includes('psql') && !x.includes('df')), r.logText).toEqual([]);
      expect(r.calls.filter((x) => !isProbe(x) && ['build', 'stop', 'rm', 'run', 'start', 'network'].includes(x[0]!)), r.logText).toEqual([]);
      expect(crontabWrites(r)).toEqual([]);
      expect(cloudImage(b)).toBe(OLD);
      expect(cloudRunning(b)).toBe(true);
      expect(backupsOf(b)).toEqual([]);
      expect(history(b)).toEqual([]);
      expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8')).toBe(args);
      expect(pgDbs(b)).toEqual(['metalister']);
      expect(pgDb(b, 'metalister')).toBe(db);
      expectNoPgSecret(r, c.what);
    });
  }

  it('an upgrade with no new migration takes no dump, so it does not check the PostgreSQL volume', () => {
    const b = pgBox([]);
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_PG_DF_AVAIL_KB: String(1024 * 1024) } });
    expect(r.status, r.out).toBe(0);
    expect(execs(r, 'df')).toEqual([]);
    expect(cloudImage(b)).toBe(NEW);
  });

  it('a restore that already ran is not run again by hand (exit 2), by default or with --to: a reconciliation and a founder approval; nothing changes', () => {
    // Upgrade X fails while held and restores by itself; the old cloud then serves production on the restored database.
    const b = pgBox(['0003_stub_new']);
    const up = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW } });
    expect(up.status, up.out).toBe(1);
    expect(history(b).at(-1)).toMatch(/ rollback .* result=ok$/);
    const id = backupsOf(b).sort()[0]!;
    appendFileSync(pgFile(b, 'pgdb', 'metalister'), 'row written-by-old-after-restore\n');
    const before = {
      h: history(b),
      dbs: pgDbs(b),
      db: pgDb(b, 'metalister'),
      env: cloudEnvOf(b),
      args: readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8'),
      failed: failedOf(b),
    };
    for (const args of [['--yes-replace-data'], ['--to', id, '--yes-replace-data']]) {
      const label = args.join(' ');
      const rb = run(b, 'rollback-cloud.sh', args);
      expect(rb.status, `${label}\n${rb.out}`).toBe(2);
      expect(rb.stderr, label).toContain('REFUSED');
      expect(rb.stderr, label).toContain('already restored');
      expect(rb.stderr, label).toContain('reconciliation');
      expect(rb.stderr, label).toContain('separate founder approval');
      expect(rb.stderr, label).toContain('Nothing was changed');
      expect(changing(rb), `${label}\n${rb.logText}`).toEqual([]);
      expect(execs(rb), label).toEqual([]);
      expect(crontabWrites(rb), label).toEqual([]);
      expect(history(b), label).toEqual(before.h);
      expect(pgDbs(b), label).toEqual(before.dbs);
      expect(pgDb(b, 'metalister'), label).toBe(before.db);
      expect(cloudEnvOf(b), label).toBe(before.env);
      expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8'), label).toBe(before.args);
      expect(cloudImage(b), label).toBe(OLD);
      expect(cloudRunning(b), label).toBe(true);
      expect(failedOf(b), label).toEqual(before.failed);
      expectNoPgSecret(rb, `repeat restore ${label}`);
    }
  });

  it('a restore whose renames went through but whose old image did not start is recorded as restored: a second restore is refused', () => {
    const b = heldFailedRestoreFailed();
    const first = run(b, 'rollback-cloud.sh', ['--yes-replace-data'], { env: { STUB_RUN_FAIL: OLD } });
    expect(first.status, first.out).toBe(1);
    expect(first.stderr).toContain('rollback failed at start');
    const failed = pgDbs(b).find(isFailedDb)!;
    expect(failed, pgDbs(b).join(',')).toBeDefined();
    expect(pgDb(b, 'metalister')).toContain('row written-before-upgrade');
    const last = history(b).at(-1)!;
    expect(last).toMatch(/ rollback .* result=failed-at-start$/);
    expect(last, 'the record says the dump is now the database').toContain(` database=metalister database_failed=${failed} `);

    const before = { h: history(b), dbs: pgDbs(b), db: pgDb(b, 'metalister') };
    const rb = run(b, 'rollback-cloud.sh', ['--yes-replace-data']);
    expect(rb.status, rb.out).toBe(2);
    expect(rb.stderr).toContain('REFUSED');
    expect(rb.stderr).toContain('already restored');
    expect(rb.stderr).toContain('separate founder approval');
    expect(changing(rb), rb.logText).toEqual([]);
    expect(execs(rb)).toEqual([]);
    expect(history(b)).toEqual(before.h);
    expect(pgDbs(b)).toEqual(before.dbs);
    expect(pgDb(b, 'metalister')).toBe(before.db);
    expectNoPgSecret(rb, 'restore after a restore that failed at start');
  });

  it('--to a dump record after a later upgrade ran on that database: refused (exit 2), it would go back to stale data', () => {
    const b = heldFailedRestoreFailed();
    const id = backupsOf(b).sort()[0]!;
    const later = 'pre-upgrade-20991231-000000-abc1234-to-def5678';
    appendFileSync(
      path.join(b.folder, 'upgrade-history.log'),
      `2099-12-31T00:00:00Z upgrade ${later} old=${NEW} old_id=${NEW_ID} new=meta-lister-pilot:def5678 new_id=sha256:${'3'.repeat(64)} backup=backups/${later} database=metalister dump=none new_migrations=none result=started\n`,
    );
    const before = { h: history(b), dbs: pgDbs(b), db: pgDb(b, 'metalister') };
    const rb = run(b, 'rollback-cloud.sh', ['--to', id, '--yes-replace-data']);
    expect(rb.status, rb.out).toBe(2);
    expect(rb.stderr).toContain('REFUSED');
    expect(rb.stderr).toContain(`a later upgrade ${later}`);
    expect(rb.stderr).toContain('reconciliation');
    expect(rb.stderr).toContain('separate founder approval');
    expect(rb.stderr).toContain('Nothing was changed');
    expect(changing(rb), rb.logText).toEqual([]);
    expect(execs(rb)).toEqual([]);
    expect(crontabWrites(rb)).toEqual([]);
    expect(history(b)).toEqual(before.h);
    expect(pgDbs(b)).toEqual(before.dbs);
    expect(pgDb(b, 'metalister')).toBe(before.db);
    expect(cloudImage(b)).toBe('');
    expectNoPgSecret(rb, 'restore after a later upgrade');
  });

  it('--to an older record with no dump: refused (exit 2) when a later upgrade ran on that database', () => {
    const b = pgBox([]);
    expect(run(b, 'upgrade-cloud.sh', [COMMIT]).status).toBe(0);
    const id = backupsOf(b)[0]!;
    const later = 'pre-upgrade-20991231-000000-abc1234-to-def5678';
    appendFileSync(
      path.join(b.folder, 'upgrade-history.log'),
      `2099-12-31T00:00:00Z upgrade ${later} old=${NEW} old_id=${NEW_ID} new=meta-lister-pilot:def5678 new_id=sha256:${'3'.repeat(64)} backup=backups/${later} database=metalister dump=backups/${later}-pg/metalister.dump new_migrations=0004_later result=started\n`,
    );
    const h = history(b);
    const rb = run(b, 'rollback-cloud.sh', ['--to', id, '--yes-replace-data']);
    expect(rb.status, rb.out).toBe(2);
    expect(rb.stderr).toContain('REFUSED');
    expect(rb.stderr).toContain(`a later upgrade ${later}`);
    expect(rb.stderr).toContain('Nothing was changed');
    expect(changing(rb), rb.logText).toEqual([]);
    expect(history(b)).toEqual(h);
    expect(cloudImage(b)).toBe(NEW);
    expect(cloudRunning(b)).toBe(true);
    expect(failedOf(b)).toEqual([]);
  });

  it('refuses (exit 2, nothing stopped or recorded) a PostgreSQL setup it cannot handle safely', () => {
    const cases: Array<{ what: string; says: string; setup: (b: Box) => void; env?: Record<string, string> }> = [
      {
        what: 'DATABASE_URL in cloud-run.args as well',
        says: 'only in',
        setup: (b) => writeFileSync(path.join(b.folder, 'cloud-run.args'), argsFile([...runArgsLines(b.p, uidGid()), '-e', `DATABASE_URL=${PG_URL}`], OLD)),
      },
      { what: 'a DATABASE_URL in cloud.env that is not a plain postgres:// address', says: 'not postgres://', setup: (b) => writeFileSync(path.join(b.folder, 'cloud.env'), `DATABASE_URL="${PG_URL}"\n`) },
      {
        what: 'a cloud container started with another DATABASE_URL',
        says: 'another DATABASE_URL',
        setup: (b) => writeFileSync(pgFile(b, 'cloud.env-lines'), `DATABASE_URL=${PG_URL.replace('/metalister', '/other')}\n`),
      },
      { what: 'the PostgreSQL container stopped', says: 'meta-lister-postgres', setup: (b) => writeFileSync(pgFile(b, 'pg.running'), 'false\n') },
      { what: 'schema_migrations that cannot be read', says: 'cannot read', setup: () => undefined, env: { STUB_PSQL_FAIL: '1' } },
      { what: 'a source without migrate.ts', says: 'migrate.ts', setup: (b) => rmSync(path.join(b.folder, 'src-abc1234', 'src'), { recursive: true }) },
    ];
    for (const c of cases) {
      const b = pgBox(['0003_stub_new']);
      c.setup(b);
      const args = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8');
      const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: c.env });
      expectPgUpgradeRefused(b, r, c.says, c.what);
      expect(readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8'), c.what).toBe(args);
      expect(execs(r, 'pg_dump'), c.what).toEqual([]);
    }
  });

  it('PGlite is unchanged: no database tool is run and the records name no database or dump', () => {
    const b = box();
    const r = run(b, 'upgrade-cloud.sh', [COMMIT], { env: { STUB_HEALTH_FAIL: NEW } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain('rolled back');
    // #531: the held PGlite start checks /healthz with the cloud's own node (docker exec into meta-lister-cloud); no
    // database tool runs, and nothing runs in meta-lister-postgres.
    expect(execs(r).filter((c) => !isCall(c, 'exec', 'meta-lister-cloud', 'node', '-e'))).toEqual([]);
    expect(backupsOf(b)).toHaveLength(1);
    expect(backupsOf(b)[0]).not.toMatch(/-pg$/);
    for (const line of history(b)) {
      expect(line).not.toContain('database=');
      expect(line).not.toContain('dump=');
    }
    expect(cloudImage(b)).toBe(OLD);
    expect(has(b, 'data', 'pglite', 'PG_VERSION')).toBe(true);
  });
});

describe('deploy.sh is first-install only (STUB)', () => {
  /** A fresh machine: secrets.env and lan-ip but no data/, no containers; src/ holds the commit. */
  function fresh(): Box {
    const b = box({ installed: false });
    mkdirSync(path.join(b.folder, 'src', 'scripts'), { recursive: true });
    writeFileSync(path.join(b.folder, 'src', 'package.json'), '{"name":"meta-lister-platform"}\n');
    writeFileSync(path.join(b.folder, 'src', 'scripts', 'pilot-ca.sh'), '#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p "$1"\nfor f in ca.crt ca.key server.crt server.key; do [ -f "$1/$f" ] || echo "stub $f" >"$1/$f"; done\n');
    return b;
  }
  const deploy = (b: Box, args: string[]) => run(b, 'deploy.sh', args);

  it('its header no longer claims it is safe to run again, and names upgrade-cloud.sh', () => {
    const header = readFileSync(path.join(root, 'ops/pilot-linux/deploy.sh'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .join('\n');
    expect(header).not.toMatch(/safe to run again/i);
    expect(header).toContain('first install');
    expect(header).toContain('upgrade-cloud.sh');
    expect(header).toContain('--recreate-testmarket');
  });

  it('refuses (exit 2, only inspect calls) over an existing cloud or testmarket container or data folder', () => {
    const cases: Array<{ label: string; prepare: (b: Box) => void }> = [
      { label: 'both containers', prepare: (b) => (writeFileSync(path.join(b.state, 'cloud.image'), `${OLD}\n`), writeFileSync(path.join(b.state, 'cloud.running'), 'true\n'), writeFileSync(path.join(b.state, 'tm.started'), TM_STARTED)) },
      { label: 'cloud only', prepare: (b) => (writeFileSync(path.join(b.state, 'cloud.image'), `${OLD}\n`), writeFileSync(path.join(b.state, 'cloud.running'), 'false\n')) },
      { label: 'testmarket only', prepare: (b) => writeFileSync(path.join(b.state, 'tm.started'), TM_STARTED) },
      { label: 'data folder only', prepare: (b) => dataFolder(path.join(b.folder, 'data'), 'live') },
    ];
    for (const c of cases) {
      const b = fresh();
      c.prepare(b);
      const r = deploy(b, ['6f6b6ea', LAN_IP]);
      expect(r.status, `${c.label}: ${r.out}`).toBe(2);
      expect(r.stderr, c.label).toContain('upgrade-cloud.sh');
      expect(r.stderr, c.label).toContain('--recreate-testmarket');
      expect(r.calls.every((x) => x[0] === 'inspect'), `${c.label}\n${r.logText}`).toBe(true);
      expect(crontabWrites(r), c.label).toEqual([]);
      expect(has(b, 'Dockerfile'), c.label).toBe(false);
      expect(has(b, 'cloud-run.args'), c.label).toBe(false);
    }
  });

  it('first install: records the cloud run arguments and an empty cloud.env, and passes it with --env-file', () => {
    const b = fresh();
    const r = deploy(b, ['6f6b6ea', LAN_IP]);
    expect(r.status, r.out).toBe(0);
    const image = 'meta-lister-pilot:6f6b6ea';
    const runs = runsOf(r).filter((c) => c.includes('meta-lister-cloud'));
    expect(runs).toHaveLength(2); // the bootstrap start, then the real one
    const final = runs[1]!;
    const at = final.indexOf(image);
    const recorded = readFileSync(path.join(b.folder, 'cloud-run.args'), 'utf8').split('\n');
    const args = recorded.filter((l) => l.startsWith('arg ')).map((l) => l.slice(4));
    expect(final.slice(0, 4)).toEqual(['run', '-d', '--name', 'meta-lister-cloud']);
    expect(final.slice(4, at)).toEqual(args);
    expect(args).toEqual(runArgsLines(b.p, uidGid()));
    expect(recorded).toContain(`image ${image}`);
    expect(recorded.filter((l) => l.startsWith('cmd ')).map((l) => l.slice(4))).toEqual(final.slice(at + 1));
    expect(readFileSync(path.join(b.folder, 'cloud.env'), 'utf8')).toBe('');
    expect(recorded.join('\n')).not.toContain('BOOTSTRAP');
    // testmarket is created on a first install only.
    expect(runsOf(r).filter((c) => c.includes('meta-lister-testmarket'))).toHaveLength(1);
    expect(r.stdout).toContain('first install');
  });

  it('first install: the platform admin password reaches the bootstrap cloud by name, never in docker arguments (#14)', () => {
    const b = fresh();
    const r = deploy(b, ['6f6b6ea', LAN_IP]);
    expect(r.status, r.out).toBe(0);
    const password = SECRETS['PILOT_ADMIN_PASSWORD']!;
    // Every recorded call, one argument per line: the value is in none of them (anyone on the machine can read argv).
    expect(r.logText.includes(password), `the admin password in a docker argument:\n${r.logText}`).toBe(false);
    const [bootstrap, final] = runsOf(r).filter((c) => c.includes('meta-lister-cloud'));
    const at = bootstrap!.indexOf('BOOTSTRAP_ADMIN_PASSWORD');
    expect(at, bootstrap!.join(' ')).toBeGreaterThan(0);
    expect(bootstrap![at - 1]).toBe('-e');
    expect(final!.join('\n')).not.toContain('BOOTSTRAP');
    // docker read it from its own environment: once, for the bootstrap start only.
    const handed = readFileSync(path.join(b.state, 'run-env'), 'utf8').split('\n').filter((l) => l.includes('BOOTSTRAP_ADMIN_PASSWORD'));
    expect(handed).toEqual([`meta-lister-cloud BOOTSTRAP_ADMIN_PASSWORD=${password}`]);
    expect(r.out.includes(password), 'the admin password in the output').toBe(false);
  });

  it('--recreate-testmarket over an existing install says every TEST seller will be signed out, before acting', () => {
    const b = fresh();
    dataFolder(path.join(b.folder, 'data'), 'live');
    writeFileSync(path.join(b.state, 'cloud.image'), `${OLD}\n`);
    writeFileSync(path.join(b.state, 'cloud.running'), 'true\n');
    writeFileSync(path.join(b.state, 'tm.started'), TM_STARTED);
    const r = deploy(b, ['6f6b6ea', LAN_IP, '--recreate-testmarket']);
    expect(r.status, r.out).toBe(0);
    const warned = r.stderr.indexOf('every TEST seller will be signed out');
    expect(warned, r.stderr).toBeGreaterThanOrEqual(0);
    expect(warned).toBeLessThan(r.stderr.indexOf('stub docker: building'));
    expect(has(b, 'data', 'marker-live')).toBe(true);
    expect(has(b, 'cloud-run.args')).toBe(true);
  });

  it('the backup.sh it writes: SHA256SUMS manifest verified, an "ok <folder> <files> <bytes>" line, upgrade backups kept', () => {
    const b = fresh();
    expect(deploy(b, ['6f6b6ea', LAN_IP]).status).toBe(0);
    dataFolder(path.join(b.folder, 'data'), 'live');
    // An old regular backup goes after 7 days; a pre-upgrade backup stays until the operator removes it.
    dataFolder(path.join(b.folder, 'backups', '20261101-000000'), 'old');
    dataFolder(path.join(b.folder, 'backups', 'pre-upgrade-20261101-000000-1111111-to-2222222'), 'pre');
    ask(`touch -d '10 days ago' ${quote(posix(path.join(b.folder, 'backups', '20261101-000000')))} ${quote(posix(path.join(b.folder, 'backups', 'pre-upgrade-20261101-000000-1111111-to-2222222')))} && echo aged`, /^aged$/);
    const r = run(b, `${b.p}/backup.sh`, []);
    expect(r.status, r.out).toBe(0);
    const lines = r.stdout.trim().split('\n');
    const last = lines.at(-1)!;
    expect(last).toMatch(/^\S+ backup backups\/\d{8}-\d{6} ok$/);
    const ts = last.split('backups/')[1]!.replace(' ok', '');
    const files = ask(`cd ${quote(posix(path.join(b.folder, 'data')))} && find . -type f | wc -l`, /^\d+$/);
    expect(lines.at(-2)).toMatch(new RegExp(`^\\S+ ok backups/${ts} ${files} \\d+$`));
    expect(verifies(path.join(b.folder, 'backups', ts))).toBe(true);
    expect(has(b, 'backups', '20261101-000000')).toBe(false);
    expect(has(b, 'backups', 'pre-upgrade-20261101-000000-1111111-to-2222222')).toBe(true);
    expect(r.calls.map((c) => c[0])).toEqual(['stop', 'start']);
    expect(cloudRunning(b)).toBe(true);

    const failed = run(b, `${b.p}/backup.sh`, [], { env: { STUB_CP_FAIL: '1' } });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).not.toMatch(/ ok/);
    expect(cloudRunning(b)).toBe(true);
  });
});

afterAll(() => {
  // Collected over every upgrade and rollback run above (STUB): none stopped, removed, restarted, killed or ran testmarket.
  const bad = allRuns.filter((x) => !leavesTestmarketAlone(x.run)).map((x) => x.label);
  if (allRuns.length < 20 || bad.length > 0) throw new Error(`testmarket check: ${allRuns.length} runs, touched testmarket in: ${bad.join('; ')}`);
});

describe('across every upgrade and rollback run (STUB)', () => {
  it('the call log never stops, removes, restarts, kills or runs meta-lister-testmarket', () => {
    // Runs after the describe blocks above (vitest runs a file's tests in order); afterAll repeats the check.
    expect(allRuns.length).toBeGreaterThan(20);
    for (const x of allRuns) {
      for (const c of x.run.calls) {
        if (c.includes('meta-lister-testmarket')) expect(c[0], `${x.label}: ${c.join(' ')}`).toBe('inspect');
        expect(['kill', 'restart'].includes(c[0]!), `${x.label}: ${c.join(' ')}`).toBe(false);
      }
    }
  });
});
