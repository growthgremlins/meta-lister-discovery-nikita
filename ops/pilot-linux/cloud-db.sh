#!/usr/bin/env bash
# Which database the pilot cloud is configured for, and what its exit codes mean (issue #465). Source it after
# cloud-lib.sh (it uses $P, $CLOUD, $CLOUD_ENV and $RUN_ARGS from there); do not run it. Nothing here prints the
# database address: DATABASE_URL holds the role's password.
set -euo pipefail

# _env_file_sets_url <file>: the file (docker --env-file format) gives DATABASE_URL a value. Docker trims leading
# spaces and keeps quotes, so any character after "=" is a value; a bare "DATABASE_URL" line passes on the value of
# this shell's environment.
_env_file_sets_url() {
  [ -f "$1" ] || return 1
  if grep -E '^[[:space:]]*DATABASE_URL=.' "$1" >/dev/null 2>&1; then return 0; fi
  [ -n "${DATABASE_URL:-}" ] && grep -E '^[[:space:]]*DATABASE_URL[[:space:]]*$' "$1" >/dev/null 2>&1
}

# cloud_postgres_settings: where the cloud is configured for PostgreSQL (DATABASE_URL with a value), as one line
# ("<place>, <place>"); nothing when it runs on PGlite. Looks at cloud.env, cloud-run.args (-e, --env, --env=,
# --env-file) and the environment of the meta-lister-cloud container, running or stopped.
cloud_postgres_settings() {
  local line a prev="" file env
  local -a args=() found=()
  if _env_file_sets_url "$CLOUD_ENV"; then found+=("$CLOUD_ENV"); fi
  if [ -f "$RUN_ARGS" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in 'arg '*) args+=("${line#arg }") ;; esac
    done <"$RUN_ARGS"
  fi
  for a in ${args[@]+"${args[@]}"}; do
    file=""
    case "$prev" in
      -e | --env)
        case "$a" in
          DATABASE_URL=?*) found+=("$RUN_ARGS ($prev DATABASE_URL)") ;;
          DATABASE_URL) if [ -n "${DATABASE_URL:-}" ]; then found+=("$RUN_ARGS ($prev DATABASE_URL, from this shell)"); fi ;;
        esac
        ;;
      --env-file) file="$a" ;;
    esac
    case "$a" in
      --env=DATABASE_URL=?*) found+=("$RUN_ARGS (--env=DATABASE_URL)") ;;
      --env-file=*) file="${a#--env-file=}" ;;
    esac
    if [ -n "$file" ] && [ "$file" != "$CLOUD_ENV" ] && _env_file_sets_url "$file"; then found+=("$file (--env-file in $RUN_ARGS)"); fi
    prev="$a"
  done
  env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CLOUD" 2>/dev/null || true)"
  if grep -E '^DATABASE_URL=.' >/dev/null 2>&1 <<<"$env"; then found+=("the container $CLOUD"); fi
  env=""
  local out=""
  for a in ${found[@]+"${found[@]}"}; do out="${out:+$out, }$a"; done
  if [ -n "$out" ]; then printf '%s\n' "$out"; fi
}

# --- PostgreSQL for upgrade-cloud.sh and rollback-cloud.sh (#517, cutover B2; docs/ops/POSTGRES_BACKUPS.md). ---
# The database comes from DATABASE_URL in cloud.env, the mode-600 file the cutover writes it into (pg-cutover.sh step g):
# postgres://<role>:<password>@<container>:5432/<database>. The host is the PostgreSQL container on the cloud's network.
# The URL and the password stay in variables: the password reaches the container by name (docker exec -e PGPASSWORD),
# never in an argument, a log or upgrade-history.log. Role, container and database names are not secret.
PG_URL=""
PG_ROLE=""
PG_PASSWORD=""
PG_HOST=""
PG_DB=""
PG_PROBLEM=""

# _pg_parse <url>: sets PG_ROLE, PG_PASSWORD (percent-decoded), PG_HOST and PG_DB; 1 unless the URL is
# postgres[ql]://<role>[:<password>]@<host>[:<port>]/<database>[?<options>] with a lower-case role and database (names a
# rollback puts in SQL and in a new database's name, so nothing there needs quoting).
_pg_parse() {
  local re='^postgres(ql)?://([a-z_][a-z0-9_]*)(:([^@]*))?@([A-Za-z0-9._-]+)(:[0-9]+)?/([a-z_][a-z0-9_]*)(\?.*)?$' pw
  [[ "${1:-}" =~ $re ]] || return 1
  PG_ROLE="${BASH_REMATCH[2]}"
  pw="${BASH_REMATCH[4]//\\/\\\\}"
  PG_HOST="${BASH_REMATCH[5]}"
  PG_DB="${BASH_REMATCH[7]}"
  PG_PASSWORD="$(printf '%b' "${pw//%/\\x}")"
  pw=""
}

# cloud_env_database_url: the value of the last DATABASE_URL= line of cloud.env (as docker reads it); nothing if none.
cloud_env_database_url() {
  [ -f "$CLOUD_ENV" ] || return 0
  sed -n 's/^[[:space:]]*DATABASE_URL=//p' "$CLOUD_ENV" | tail -n 1
}

# cloud_pg_load <places>: <places> is what cloud_postgres_settings said. Loads PG_* from cloud.env, or returns 1 with
# PG_PROBLEM saying why an upgrade or rollback cannot handle this PostgreSQL setup safely: DATABASE_URL anywhere but
# cloud.env (the one place the upgrade and its rollback read it from), an address it cannot read, a cloud container
# started with another DATABASE_URL than cloud.env names now, or a database container that is not running.
cloud_pg_load() {
  local where="$1" env cval
  PG_PROBLEM=""
  if [ "$where" != "$CLOUD_ENV" ] && [ "$where" != "$CLOUD_ENV, the container $CLOUD" ]; then
    PG_PROBLEM="DATABASE_URL must be set only in $CLOUD_ENV (and so in the container started with it), it is set in $where: the upgrade and its rollback read the database from cloud.env only. Move it into cloud.env"
    return 1
  fi
  PG_URL="$(cloud_env_database_url)"
  if ! _pg_parse "$PG_URL"; then
    PG_PROBLEM="DATABASE_URL in $CLOUD_ENV is not postgres://<role>:<password>@<container>:5432/<database> with a lower-case role and database, without quotes (the address is not shown)"
    return 1
  fi
  if env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CLOUD" 2>/dev/null)"; then
    cval="$(printf '%s\n' "$env" | sed -n 's/^DATABASE_URL=//p' | tail -n 1)"
    env=""
    if [ "$cval" != "$PG_URL" ]; then
      cval=""
      PG_PROBLEM="the container $CLOUD runs with another DATABASE_URL than $CLOUD_ENV names now (or none): cloud.env changed after it started, so it is not clear which database is in use"
      return 1
    fi
    cval=""
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$PG_HOST" 2>/dev/null || true)" != true ]; then
    PG_PROBLEM="the PostgreSQL container $PG_HOST (the host in DATABASE_URL) is not running"
    return 1
  fi
}

# pg_role <tool> [args]: a PostgreSQL tool in the database container as the cloud's role, over 127.0.0.1 (as
# pg-cutover.sh does); the password goes by name. pg_role_in: the same with standard input (pg_restore < dump).
pg_role() { PGPASSWORD="$PG_PASSWORD" docker exec -e PGPASSWORD "$PG_HOST" "$1" -h 127.0.0.1 -U "$PG_ROLE" "${@:2}"; }
pg_role_in() { PGPASSWORD="$PG_PASSWORD" docker exec -i -e PGPASSWORD "$PG_HOST" "$1" -h 127.0.0.1 -U "$PG_ROLE" "${@:2}"; }
# pg_super_sql <sql>: SQL as the superuser postgres over the container's local socket (as pg-cutover.sh does), on stdin.
pg_super_sql() { printf '%s\n' "$1" | docker exec -i "$PG_HOST" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres -f -; }
# pg_super_value <sql>: the same, unaligned and without a header: the bare value(s), one per line.
pg_super_value() { printf '%s\n' "$1" | docker exec -i "$PG_HOST" psql -X -q -A -t -v ON_ERROR_STOP=1 -U postgres -d postgres -f - | tr -d '\r'; }
# pg_volume_free_kb: the free space (KB) of the file system that holds PostgreSQL's data directory, measured inside the
# database container (SHOW data_directory, then df there). 1 if either cannot be read.
pg_volume_free_kb() {
  local dir kb
  dir="$(pg_super_value 'SHOW data_directory')" || return 1
  [ -n "$dir" ] || return 1
  kb="$(docker exec "$PG_HOST" df -Pk "$dir" | awk 'NR == 2 { print $4 }')" || return 1
  case "$kb" in '' | *[!0-9]*) return 1 ;; esac
  printf '%s\n' "$kb"
}

# pg_max_wal_kb: the server's max_wal_size in KB, read from the server as the superuser (SHOW max_wal_size prints it with
# its unit: 4GB, 1536MB, 512kB; a bare number is MB, the setting's own unit). 1 if it cannot be read.
pg_max_wal_kb() {
  local v n
  v="$(pg_super_value 'SHOW max_wal_size')" || return 1
  [[ "$v" =~ ^([0-9]{1,9})(kB|MB|GB|TB)?$ ]] || return 1
  n=$((10#${BASH_REMATCH[1]}))
  case "${BASH_REMATCH[2]}" in
    kB) printf '%s\n' "$n" ;;
    '' | MB) printf '%s\n' "$((n * 1024))" ;;
    GB) printf '%s\n' "$((n * 1024 * 1024))" ;;
    TB) printf '%s\n' "$((n * 1024 * 1024 * 1024))" ;;
  esac
}

# pg_restore_room <bytes>: 0 when the PostgreSQL volume (pg_volume_free_kb) has room for a restored copy of a database of
# <bytes>: its size plus the server's max_wal_size, the WAL a restore can write before a checkpoint recycles it. Else 1,
# with PG_PROBLEM saying why. upgrade-cloud.sh checks it before it takes a dump (a failure while held restores that dump),
# rollback-cloud.sh before a restore.
pg_restore_room() {
  local bytes="${1:-}" wal_kb free_kb need_kb
  PG_PROBLEM=""
  case "$bytes" in
    '' | *[!0-9]*)
      PG_PROBLEM="cannot read the size of the database $PG_DB"
      return 1
      ;;
  esac
  if ! wal_kb="$(pg_max_wal_kb)"; then
    PG_PROBLEM="cannot read max_wal_size in $PG_HOST (SHOW max_wal_size, as the superuser postgres), so the WAL room a restore needs is not known"
    return 1
  fi
  if ! free_kb="$(pg_volume_free_kb)"; then
    PG_PROBLEM="cannot read the free space of the PostgreSQL volume in $PG_HOST"
    return 1
  fi
  need_kb=$((bytes / 1024 + wal_kb))
  if [ "$free_kb" -lt "$need_kb" ]; then
    PG_PROBLEM="not enough free space in the PostgreSQL volume of $PG_HOST: $((free_kb / 1024)) MB free, a restored copy of $PG_DB needs about $((need_kb / 1024)) MB ($((bytes / 1024 / 1024)) MB for the database and $((wal_kb / 1024)) MB of WAL, the server's max_wal_size)"
    return 1
  fi
}

# cloud_migration_ids <migrate.ts>: the ids in the MIGRATIONS list of src/cloud/db/migrate.ts, in order: the list the
# upgrade compatibility check (test/cloud.upgrade-compat.test.ts) upgrades a database with. 1 if the file is missing.
cloud_migration_ids() {
  [ -f "$1" ] || return 1
  sed -n "s/^[[:space:]]*{ id: '\([0-9][0-9][0-9][0-9]_[A-Za-z0-9_]*\)'.*/\1/p" "$1"
}

# cloud_pg_missing_migrations <migrate.ts>: the ids it lists that schema_migrations in PG_DB lacks, one per line (nothing
# when the new code brings no migration). 1 when either list cannot be read or is empty.
cloud_pg_missing_migrations() {
  local listed applied id
  listed="$(cloud_migration_ids "$1")" || return 1
  [ -n "$listed" ] || return 1
  applied="$(pg_role psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$PG_DB" -c 'SELECT id FROM schema_migrations ORDER BY id' 2>/dev/null </dev/null)" || return 1
  applied="$(printf '%s\n' "$applied" | tr -d '\r')"
  [ -n "$applied" ] || return 1
  # A whole-line match without a pipe into grep -q (pipefail, exit 141: test/ops.scripts.test.ts).
  while IFS= read -r id; do
    case $'\n'"$applied"$'\n' in
      *$'\n'"$id"$'\n'*) ;;
      *) printf '%s\n' "$id" ;;
    esac
  done <<<"$listed"
}

# cloud_exit_meaning <code>: what an exit code of the cloud (src/cloud/main.ts) means, in one line.
cloud_exit_meaning() {
  case "$1" in
    1) echo "it could not start: an error before it was ready (with PostgreSQL also: the database could not be reached for its one-cloud lock)" ;;
    2) echo "a setting is wrong (docs/ops/CLOUD_SETTINGS.md); the log says which" ;;
    3) echo "data/maintenance.lock exists: a backup or restore of the data folder is running" ;;
    4) echo "another cloud is running: it holds the data folder (PGlite, data/cloud.pid) or the database's one-cloud lock (PostgreSQL advisory lock 7314002); stop the other cloud first" ;;
    5) echo "it lost the database's one-cloud lock while running (PostgreSQL restarted or the connection dropped) and stopped rather than run without it" ;;
    137) echo "it was killed (out of memory, or docker kill)" ;;
    143) echo "it was stopped (SIGTERM)" ;;
    *) echo "see docker logs $CLOUD" ;;
  esac
}

# cloud_exit_note: "; it exited with code <n>: <meaning>" when the cloud container has stopped with a code other than 0;
# nothing while it runs, when it is gone, or when docker cannot say.
cloud_exit_note() {
  local code
  [ "$(docker inspect -f '{{.State.Running}}' "$CLOUD" 2>/dev/null || true)" != true ] || return 0
  code="$(docker inspect -f '{{.State.ExitCode}}' "$CLOUD" 2>/dev/null || true)"
  case "$code" in '' | 0 | *[!0-9]*) return 0 ;; esac
  printf '; it exited with code %s: %s' "$code" "$(cloud_exit_meaning "$code")"
}
