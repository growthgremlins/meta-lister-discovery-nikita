#!/usr/bin/env bash
# Usage: bash privacy-sanitize.sh plan
#        bash privacy-sanitize.sh evidence --check DIR                                   (step a, on the copy machine)
#        bash privacy-sanitize.sh cloud --account ID [--device ID] [--apply]             (step b, where the admin CLI runs)
#        sudo bash privacy-sanitize.sh box [--owner-accepts-unknown] [--apply --evidence-copied]   (step d, in the VM)
#        sudo bash privacy-sanitize.sh snapshots [--approved FILE] [--apply] [--vm NAME] (step e, on the G10 host)
#        sudo bash privacy-sanitize.sh check --on vm|host --accounts FILE --sanitized-at TIME   (step g, in both places)
# The shipping privacy gate (docs/ops/BOX_PREP.md, S11): after the owner's live tests, remove the owner's Facebook
# profile, extension activation and other personal browser state before the box goes to the dealership. Without
# --apply every step is a dry run. It never prints a file's content, only names, counts and reasons. box and check
# ask for the removed account's id on standard input: sudo writes the command line to the journal and auth.log.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

OPS="$(cd "$SCRIPT_DIR/.." && pwd)"
# Test-only prefix for every box path (the STUB tests in test/ops.privacy-sanitize.test.ts); empty on a real box.
FS_ROOT="${META_LISTER_TEST_FS_ROOT:-}"
if [ -n "$FS_ROOT" ]; then
  [ -d "$FS_ROOT" ] || die "META_LISTER_TEST_FS_ROOT is not a folder"
  FS_ROOT="$(cd "$FS_ROOT" && pwd -P)"
fi
REAL_PROFILES="/var/lib/meta-lister-worker/profiles"
PROFILES_DIR="$FS_ROOT$REAL_PROFILES"
LOCK_DIR="$FS_ROOT/var/lib/meta-lister-profile-locks"
DROPIN_DIR="$FS_ROOT/etc/systemd/system/meta-lister-worker.service.d"
# The worker's attempt journal (src/worker/journal.ts: each row holds the whole job envelope, the read-back and a
# reply's text) and its screenshots (src/worker/main.ts, evidenceDir), in its data folder.
JOURNAL="$FS_ROOT/var/lib/meta-lister-worker/journal.db"
SHOTS="$FS_ROOT/var/lib/meta-lister-worker/evidence"
# The owner's live tests started on 2026-11-17 at 16:59Z: a snapshot from after then can hold the owner's profile.
LIVE_SINCE="2026-11-17T16:59Z"
LIVE_SINCE_EPOCH=1794934740
ID_RE='^[A-Za-z0-9_-]{1,80}$'

refuse() {
  printf '[meta-lister] refused: %s\n' "$*" >&2
  exit 2
}
show() { printf '%s\n' "${1#"$FS_ROOT"}"; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

MODE="${1:-}"
[ $# -gt 0 ] && shift
ACCOUNT="" DEVICE="" APPLY="" APPROVED="" VM="meta-lister-vm" EVIDENCE="" EVIDENCE_COPIED="" OWNER_ACCEPTS=""
if [ "$MODE" = check ]; then
  # Step g is the read-only check in prepare-box.sh: same options.
  exec bash "$SCRIPT_DIR/prepare-box.sh" --check privacy "$@"
fi
if [ "$MODE" = box ]; then
  # sudo logs the command line, so an id given there would stay in the journal the gate then checks. Never echo it.
  for a in "$@"; do
    case "$a" in
      --account | --account=*) refuse "the account id never goes on the command line for box (sudo writes the command line to the journal and auth.log): type the id when asked" ;;
    esac
  done
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --account) ACCOUNT="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --device) DEVICE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --evidence-copied) EVIDENCE_COPIED=1; shift ;;
    --owner-accepts-unknown) OWNER_ACCEPTS=1; shift ;;
    --approved) APPROVED="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --vm) VM="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --check) EVIDENCE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
if [ -n "$ACCOUNT" ]; then [[ "$ACCOUNT" =~ $ID_RE ]] || die "--account takes an account id"; fi
if [ -n "$DEVICE" ]; then [[ "$DEVICE" =~ $ID_RE ]] || die "--device takes a device id"; fi
[[ "$VM" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || die "--vm takes a libvirt domain name"
[ -z "$OWNER_ACCEPTS" ] || [ "$MODE" = box ] || die "--owner-accepts-unknown is for box only (step d)"

# --- a) evidence: the sanitized copy that leaves the box --------------------------------------------------------------
run_evidence() {
  local hits f n
  [ -n "$EVIDENCE" ] || die "give --check DIR: the folder of evidence copied off the box"
  [ -d "$EVIDENCE" ] || die "evidence folder not found: $EVIDENCE"
  n="$(find "$EVIDENCE" -type f | wc -l | tr -d ' ')"
  # Keys, tokens, cookies, pairing codes, and browser databases copied whole. File names only, never a match.
  hits="$({
    grep -rlaE -- 'tskey-(auth|client|api)-[A-Za-z0-9]+-[A-Za-z0-9]{6,}' "$EVIDENCE" || true
    grep -rlaE -- '-----BEGIN [A-Z ]*PRIVATE KEY|private_key_pem|access_token|[Bb]earer [A-Za-z0-9._~+/-]{20,}' "$EVIDENCE" || true
    grep -rlaE -- '(^|[^A-Za-z0-9_])(c_user|xs|fr|datr|sb)=[A-Za-z0-9%:._-]{4,}' "$EVIDENCE" || true
    grep -rlaE -- '\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b' "$EVIDENCE" | while IFS= read -r f; do
      # The second grep reads to the end (no -q): under pipefail, stopping at the first real code made the first grep
      # fail with 141 while examples were still coming, and the file was let through.
      if grep -aoE -- '\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b' "$f" | grep -vE '^(ABCD-EFGH-JKLM|XXXX-XXXX-XXXX)$' >/dev/null; then echo "$f"; fi
    done
    find "$EVIDENCE" -type f \( -name Cookies -o -name 'Login Data*' -o -name 'Web Data' -o -name '*.har' -o -name 'identity.json' -o -name '*.ldb' \)
  } | sort -u)"
  if [ -n "$hits" ]; then
    while IFS= read -r f; do echo "FAIL evidence: $f holds a key, token, cookie, code or browser database (remove it or cut that part out)"; done <<<"$hits"
  else
    echo "PASS evidence: no key, token, cookie, code or browser database in $n files"
  fi
  echo "This check finds machine secrets only: names, photos and message text need a person to look. Open every file"
  echo "and screenshot and check it by eye; keep raw copies off the repo and off shared drives."
  [ -z "$hits" ] || exit 1
}

# --- b) cloud: the owner's pilot account, its sign-in link and the pilot setting --------------------------------------
run_cloud() {
  local admin="$OPS/tools/meta-lister-admin.mjs"
  [ -n "$ACCOUNT" ] || die "give --account ID: the owner's pilot account in the cloud"
  echo "b) cloud: the owner's account $ACCOUNT${DEVICE:+ and the device $DEVICE of this box}"
  # A sign-in link lives only as long as its sign-in (enrollment), and disable-account refuses while one is open, so
  # once the account is disabled no link of it is left. The device revoke ends every open sign-in of the box first.
  if [ -n "$DEVICE" ]; then
    echo "   1. node ops/tools/meta-lister-admin.mjs revoke-device --device $DEVICE   (ends the box's open sign-ins and their links; no undo: the box pairs again for its dealership with prepare-box.sh vm)"
  else
    echo "   1. By hand first: cancel any open sign-in of $ACCOUNT (cloud Accounts page, Sign in this account, Cancel sign-in):"
    echo "      that ends its sign-in link, and disable-account refuses with 409 ENROLLMENT_OPEN while a sign-in is open."
  fi
  echo "   2. node ops/tools/meta-lister-admin.mjs disable-account --account $ACCOUNT   (undo: enable-account --account $ACCOUNT)"
  if [ -z "$APPLY" ]; then
    echo "dry run: nothing changed. Run again with --apply where the admin CLI reaches the cloud (staff token set)."
  else
    [ -f "$admin" ] || die "admin CLI not found: $admin"
    if [ -n "$DEVICE" ]; then
      node "$admin" revoke-device --device "$DEVICE" || die "revoke-device failed: nothing else was done"
      log "device $DEVICE revoked (its open sign-ins and sign-in links ended)"
    fi
    node "$admin" disable-account --account "$ACCOUNT" ||
      die "disable-account failed${DEVICE:+ (the device is already revoked: run this again without --device)}. On 409 ENROLLMENT_OPEN, cancel the open sign-in of $ACCOUNT first"
    log "account $ACCOUNT disabled"
  fi
  echo "   By hand (no command for these yet):"
  echo "   - remote sign-in link: on the cloud's Accounts page, for $ACCOUNT, press Turn off the link if one is still shown."
  echo "   - Facebook posting switch (D47): on the dashboard, turn Facebook posting off for $ACCOUNT (a box with the"
  echo "     from-cloud drop-in names no account; the cloud's switch is the only list)."
  echo "   - pilot setting: META_LISTER_PILOT_FACEBOOK_ACCOUNT on the cloud host must no longer name $ACCOUNT (an"
  echo "     owner-approved ops step on the cloud host; restart the cloud after the change)."
  echo "   Audit entries stay: nothing here deletes the cloud's history."
}

# --- d) box: the owner's profile, its anchor, leftovers, settings and log lines ---------------------------------------
# read_line PROMPT: one line of standard input into LINE, without its CR and surrounding spaces (the prompt goes to a
# terminal only).
LINE=""
read_line() {
  LINE=""
  if [ -t 0 ]; then printf '%s\n' "$1" >&2; fi
  IFS= read -r LINE || true
  LINE="${LINE%$'\r'}"
  LINE="${LINE#"${LINE%%[![:space:]]*}"}"
  LINE="${LINE%"${LINE##*[![:space:]]}"}"
}

# The removed account's id, typed when asked (standard input), never on the command line.
read_box_id() {
  read_line "Type the removed account's id (the owner's account whose profile leaves the box):"
  [ -n "$LINE" ] || die "type the removed account's id when asked (on standard input), never on the command line: sudo logs the command line"
  [[ "$LINE" =~ $ID_RE ]] || die "that is not an account id (letters, digits, _ and -)"
  ACCOUNT="$LINE"
}

# journal_rows count|delete|unknowns: the removed account's rows in the worker's journal, through node:sqlite as the
# worker reads it (WAL included). The ids go in the environment, never on a command line. A row is settled when it is
# FINAL and reported to the cloud, and an UNKNOWN that changed something (any kind but the looks SYNC_INBOX and
# VERIFY_OPERATION) also has a reported check (VERIFY_OPERATION) that found it as sent, or definitely absent: the
# cloud's own rule (resolveReconciliation in src/cloud/services/jobs.ts). An unsettled UNKNOWN whose job id the owner
# typed (--owner-accepts-unknown: ACCEPTED_JSON) is not counted as unsettled; it must still be FINAL and reported.
# count prints "total open unreported unsettled". unknowns prints "job_id kind" of each unsettled UNKNOWN job of the
# account (none excepted), nothing else of a row. delete counts again inside its write transaction and deletes only
# when every row is settled (otherwise it prints the counts and exits 3, changing nothing), then compacts the file and
# empties its write-ahead log so the deleted bytes go too. It prints "deleted busy" (busy 0: the write-ahead log is
# empty). Rows are never printed.
ACCEPTED=()
ACCEPTED_JSON='[]'
journal_rows() {
  META_LISTER_SANITIZE_ACCOUNT="$ACCOUNT" META_LISTER_SANITIZE_ACCEPTED="$ACCEPTED_JSON" node --disable-warning=ExperimentalWarning - "$JOURNAL" "$1" <<'JS'
const { DatabaseSync } = require('node:sqlite');
const [file, mode] = process.argv.slice(2);
const account = process.env.META_LISTER_SANITIZE_ACCOUNT;
const accepted = process.env.META_LISTER_SANITIZE_ACCEPTED || '[]';
const UNSETTLED = `a.state = 'FINAL' AND a.reported_at IS NOT NULL AND a.outcome = 'UNKNOWN'
    AND a.kind NOT IN ('SYNC_INBOX', 'VERIFY_OPERATION') AND NOT EXISTS (
      SELECT 1 FROM attempts v WHERE v.account_id = a.account_id AND v.kind = 'VERIFY_OPERATION' AND v.state = 'FINAL'
        AND v.outcome = 'VERIFIED' AND v.reported_at IS NOT NULL
        AND json_extract(v.envelope, '$.payload.target_job_id') = a.job_id
        AND ((json_extract(v.result, '$.present') = 1 AND json_extract(v.result, '$.matches') = 1)
          OR (json_extract(v.result, '$.present') = 0 AND json_extract(v.result, '$.absence_definitive') = 1)))`;
const COUNT = `SELECT count(*) AS total,
  coalesce(sum(a.state <> 'FINAL'), 0) AS open,
  coalesce(sum(a.state = 'FINAL' AND a.reported_at IS NULL), 0) AS unreported,
  coalesce(sum(${UNSETTLED} AND a.job_id NOT IN (SELECT value FROM json_each(?))), 0) AS unsettled
FROM attempts a WHERE a.account_id = ?`;
const UNKNOWNS = `SELECT DISTINCT a.job_id AS job, a.kind AS kind FROM attempts a WHERE a.account_id = ? AND ${UNSETTLED}
ORDER BY a.job_id`;
const counts = (c) => `${c.total} ${c.open} ${c.unreported} ${c.unsettled}`;
let db;
try {
  if (!account || !Array.isArray(JSON.parse(accepted))) {
    process.exitCode = 64;
  } else if (mode === 'count') {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    console.log(counts(db.prepare(COUNT).get(accepted, account)));
  } else if (mode === 'unknowns') {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    for (const r of db.prepare(UNKNOWNS).all(account)) console.log(`${r.job} ${r.kind}`);
  } else if (mode === 'delete') {
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON');
    db.exec('BEGIN IMMEDIATE');
    const c = db.prepare(COUNT).get(accepted, account);
    if (c.open || c.unreported || c.unsettled) {
      db.exec('ROLLBACK');
      console.log(counts(c));
      process.exitCode = 3;
    } else {
      const n = db.prepare('DELETE FROM attempts WHERE account_id = ?').run(account).changes;
      db.exec('COMMIT');
      db.exec('VACUUM');
      console.log(`${n} ${db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy}`);
    }
  } else {
    process.exitCode = 64;
  }
} finally {
  db?.close();
}
JS
}

# journal_settled: sets JROWS (the account's rows in the journal), or refuses (exit 2, nothing changed) when the journal
# cannot be read or a row of the account is not settled. An UNKNOWN is settled only by a read (VERIFY_OPERATION), never
# here: this never retries a job, never marks one done and never edits a row. With --owner-accepts-unknown the
# unsettled UNKNOWNs whose ids the owner typed may go too (owner_accepts); any other row not settled still refuses.
JROWS=0 J_TOTAL=0 J_OPEN=0 J_UNREPORTED=0 J_UNSETTLED=0
journal_count() {
  local out rc=0
  out="$(journal_rows count 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] || refuse "could not read the worker's journal ($(show "$JOURNAL"); run this with sudo): nothing changed"
  read -r J_TOTAL J_OPEN J_UNREPORTED J_UNSETTLED _ <<<"$out" || true
  [[ "${J_TOTAL:-} ${J_OPEN:-} ${J_UNREPORTED:-} ${J_UNSETTLED:-}" =~ ^[0-9]+\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || refuse "could not read the worker's journal ($(show "$JOURNAL")): nothing changed"
}
refuse_unsettled() {
  refuse "the journal holds rows of this account that are not settled: $J_OPEN not final, $J_UNREPORTED not reported, $J_UNSETTLED UNKNOWN with no check that settled them. Nothing changed. Settle them first (docs/ops/BOX_PREP.md section 7): with the account enabled, start the worker so it recovers and reports them, press Check what happened for each UNKNOWN job and wait for its result, then stop the worker and run this again; never retry a job or mark one done by hand"
}

# owner_accepts (--owner-accepts-unknown, the owner's decision path in BOX_PREP.md section 7): lists the account's
# unsettled UNKNOWN jobs by id and kind only, asks for the word disabled (step b is done: the cloud shows the account
# DISABLED, so it gets no more work), then for each listed job id, typed exactly, one per line (standard input, never
# the command line). Any other answer refuses, changing nothing. Sets ACCEPTED and ACCEPTED_JSON. The cloud keeps each
# job UNKNOWN and the planner never requeues an UNKNOWN, so nothing is sent again: only the box forgets those rows.
owner_accepts() {
  local out rc=0 job kind i t listed=() kinds=() typed=()
  out="$(journal_rows unknowns 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] || refuse "could not read the worker's journal ($(show "$JOURNAL"); run this with sudo): nothing changed"
  while read -r job kind _; do
    [ -n "$job" ] || continue
    [[ "$job" =~ $ID_RE ]] && [[ "${kind:-}" =~ ^[A-Z_]{1,40}$ ]] || refuse "could not read the worker's journal ($(show "$JOURNAL")): nothing changed"
    listed+=("$job")
    kinds+=("$kind")
  done <<<"$out"
  [ "${#listed[@]}" -gt 0 ] || refuse "the journal changed while it was read: nothing changed; run this again"
  echo "--owner-accepts-unknown: ${#listed[@]} UNKNOWN jobs of this account that no check settled (id and kind only):"
  for i in "${!listed[@]}"; do echo "  ${listed[$i]} ${kinds[$i]}"; done
  read_line "Step b) first: check on the cloud's Accounts page that this account is DISABLED, then type disabled:"
  [ "$LINE" = disabled ] || refuse "type disabled only once the cloud shows the account DISABLED (step b): the box forgets an UNKNOWN only when the account gets no more work. Nothing changed"
  for i in "${!listed[@]}"; do
    if [ "$i" -eq 0 ]; then
      read_line "Type each job id listed above, exactly, one per line (the box forgets it; the cloud keeps it UNKNOWN and never sends it again):"
    else
      read_line "Next job id:"
    fi
    [ -n "$LINE" ] || refuse "type every listed job id, one per line: nothing changed"
    t=""
    for job in "${listed[@]}"; do if [ "$job" = "$LINE" ]; then t=1; fi; done
    for job in "${typed[@]}"; do if [ "$job" = "$LINE" ]; then t=""; fi; done
    [ -n "$t" ] || refuse "that is not one of the listed job ids, or it was typed twice: nothing changed"
    typed+=("$LINE")
  done
  ACCEPTED=("${listed[@]}")
  ACCEPTED_JSON="[$(printf '"%s",' "${listed[@]}")"
  ACCEPTED_JSON="${ACCEPTED_JSON%,}]"
}

journal_settled() {
  JROWS=0
  if [ ! -e "$JOURNAL" ]; then
    if [ -n "$OWNER_ACCEPTS" ]; then echo "--owner-accepts-unknown: no worker journal on this box, nothing to accept"; fi
    return 0
  fi
  command -v node >/dev/null 2>&1 || refuse "the worker's journal is here but node is not: nothing changed (run this in the worker VM)"
  journal_count
  if [ "$J_OPEN" -gt 0 ] || [ "$J_UNREPORTED" -gt 0 ] || { [ "$J_UNSETTLED" -gt 0 ] && [ -z "$OWNER_ACCEPTS" ]; }; then
    refuse_unsettled
  fi
  if [ "$J_UNSETTLED" -gt 0 ]; then
    owner_accepts
    journal_count
    if [ "$J_OPEN" -gt 0 ] || [ "$J_UNREPORTED" -gt 0 ] || [ "$J_UNSETTLED" -gt 0 ]; then refuse_unsettled; fi
  elif [ -n "$OWNER_ACCEPTS" ]; then
    echo "--owner-accepts-unknown: every UNKNOWN of this account is settled, nothing to accept"
  fi
  JROWS="$J_TOTAL"
}

run_box() {
  local profile anchor f n=0 cleaned=0 named=() at files=() rc hits out gone busy shots=0 bg aside
  read_box_id
  profile="$PROFILES_DIR/$ACCOUNT"
  anchor="$LOCK_DIR/$(printf '%s' "$REAL_PROFILES/$ACCOUNT" | sha256sum | cut -c1-64).lock"
  if [ -n "$APPLY" ]; then require_root; fi
  # The screenshots and the journal rows go for good: the copy-off (step a) comes first, and --apply says it is done.
  if [ -n "$APPLY" ] && [ -z "$EVIDENCE_COPIED" ]; then
    refuse "copy the evidence and the worker's screenshots off first (step a), then add --evidence-copied: nothing changed"
  fi
  # Never delete a profile a browser may still have open: the worker and every browser and Xvfb must be stopped.
  if systemctl is-active --quiet meta-lister-worker.service; then
    refuse "the worker is running. Stop it first: sudo systemctl stop meta-lister-worker (undo: sudo systemctl start meta-lister-worker)"
  fi
  if pgrep -f -- "user-data-dir=$REAL_PROFILES/|Xvfb" >/dev/null 2>&1; then
    refuse "a browser or Xvfb is still running: stop the worker and wait for them to exit, then run this again"
  fi
  # Read only: the account's journal rows must all be settled before anything goes (the dry run refuses too).
  journal_settled
  if [ -e "$SHOTS" ]; then
    shots="$(find -H "$SHOTS" -type f 2>/dev/null | wc -l | tr -d ' ')" || die "could not read $(show "$SHOTS") (run this with sudo)"
  fi
  if [ -d "$profile" ]; then n="$(find "$profile" -type f | wc -l | tr -d ' ')"; fi
  for f in "$DROPIN_DIR"/*.conf "$FS_ROOT/etc/systemd/system/meta-lister-worker.service" "$FS_ROOT"/etc/meta-lister/* "$FS_ROOT"/etc/default/meta-lister*; do
    if [ -f "$f" ] && grep -qF -- "$ACCOUNT" "$f"; then named+=("$f"); fi
  done
  if [ -z "$APPLY" ]; then
    echo "dry run: nothing changed. With --apply this removes:"
    if [ -d "$profile" ]; then echo "  the profile of $ACCOUNT ($n files, its extension activation with it)"; else echo "  no profile of $ACCOUNT (none on this box)"; fi
    if [ -e "$anchor" ]; then echo "  its anchor in $(show "$LOCK_DIR")"; fi
    echo "  Xvfb lock files and sockets, the worker's private temp folders"
    for f in "${named[@]}"; do echo "  $(show "$f") names the account$([ "${f##*/}" = 20-pilot-facebook.conf ] && echo ': removed' || echo ': edit it by hand')"; done
    pilot_named=""
    for f in "${named[@]}"; do if [ "${f##*/}" = 20-pilot-facebook.conf ]; then pilot_named=1; fi; done
    if [ -f "$DROPIN_DIR/30-store-bg-scene.conf" ] && [ -n "$pilot_named" ]; then
      echo "  $(show "$DROPIN_DIR/30-store-bg-scene.conf") is set aside with the pilot drop-in, in /root/s11-dropins-set-aside/ (the worker refuses to start with it alone)"
    fi
    if [ ! -e "$JOURNAL" ]; then
      echo "  no worker journal on this box"
    elif [ "$JROWS" -gt 0 ]; then
      if [ "${#ACCEPTED[@]}" -gt 0 ]; then
        echo "  the $JROWS rows of the account in the worker's journal (each final and reported; settled, or an UNKNOWN the"
        echo "  owner accepts): deleted for good, the file compacted; other accounts' rows stay"
        echo "  owner accepts UNKNOWN (the box forgets them; the cloud keeps each UNKNOWN, never resent): ${ACCEPTED[*]}"
      else
        echo "  the $JROWS rows of the account in the worker's journal (each final, reported and settled): deleted for good,"
        echo "  the file compacted; other accounts' rows stay"
      fi
    else
      echo "  no row of the account in the worker's journal (the file is compacted again)"
    fi
    if [ "$shots" -gt 0 ]; then
      echo "  the worker's screenshots in $(show "$SHOTS"): $shots files (names and sizes, never their content):"
      find -H "$SHOTS" -type f -printf '    %s bytes  %P\n' 2>/dev/null | LC_ALL=C sort -k 3
    else
      echo "  no worker screenshots"
    fi
    echo "  log lines naming the account, and the systemd journal's older entries (journalctl --rotate, --vacuum-time=1s)"
    echo "There is no undo for these: copy the evidence and the screenshots off first (step a), then add --apply --evidence-copied."
    return 0
  fi
  # The journal first: its delete counts the rows again inside its own write transaction, so a row a worker put back in
  # flight since the count above stops everything here, before anything else is removed.
  if [ -e "$JOURNAL" ]; then
    rc=0
    out="$(journal_rows delete 2>/dev/null)" || rc=$?
    case "$rc" in
      0)
        read -r gone busy _ <<<"$out" || true
        log "journal: ${gone:-0} rows of the account deleted, the file compacted"
        [ "${busy:-1}" = 0 ] || warn "journal: its write-ahead log could not be emptied: run this again (the check fails while the deleted rows' bytes stay)"
        ;;
      3) refuse "the journal changed: rows of this account are not settled now. Nothing changed: stop the worker and run the dry run again" ;;
      *) die "the worker's journal could not be changed or compacted: nothing else was removed; run this again" ;;
    esac
  fi
  if [ -d "$profile" ]; then
    # Take the anchor lock, then the profile lock, as the worker does (docs/ops/PROFILE_LOCKS.md), so nothing can open
    # the profile while it goes. A held lock means something still uses it: stop.
    flock -n -x "$anchor" flock -n -x "$profile" rm -rf -- "$profile" || die "the profile is in use (its lock is held) or could not be removed: stop the worker and run this again"
    log "profile of $ACCOUNT removed ($n files, with its extension activation)"
  else
    log "no profile of $ACCOUNT on this box"
  fi
  if [ -e "$anchor" ]; then
    rm -f -- "$anchor"
    log "its anchor removed"
  fi
  for f in "$FS_ROOT"/tmp/.X*-lock "$FS_ROOT"/tmp/.X11-unix/X* "$FS_ROOT"/tmp/systemd-private-*-meta-lister-worker.service-* "$FS_ROOT"/var/tmp/systemd-private-*-meta-lister-worker.service-*; do
    if [ -e "$f" ]; then
      rm -rf -- "$f"
      cleaned=$((cleaned + 1))
    fi
  done
  log "Xvfb and temp leftovers removed: $cleaned"
  # The worker's screenshots (copied off in step a): every file under the folder goes; the folder stays for the worker.
  if [ -e "$SHOTS" ]; then
    find -H "$SHOTS" -mindepth 1 -delete || die "could not empty $(show "$SHOTS"): the check fails until it is empty"
  fi
  log "the worker's screenshots removed: $shots files"
  for f in "${named[@]}"; do
    # Only a 20-pilot-facebook.conf that names the account goes. The from-cloud drop-in (D47) names none: it stays,
    # and so does 30-store-bg-scene.conf beside it.
    if [ "${f##*/}" = 20-pilot-facebook.conf ]; then
      rm -f -- "$f"
      log "$(show "$f") removed (it named the account)"
      bg="$DROPIN_DIR/30-store-bg-scene.conf"
      if [ -f "$bg" ]; then
        aside="$FS_ROOT/root/s11-dropins-set-aside"
        mkdir -p -- "$aside" && chmod 700 -- "$aside" || die "could not make $(show "$aside")"
        mv -- "$bg" "$aside/30-store-bg-scene.conf.$(date -u +%Y%m%dT%H%M%SZ)" || die "could not set aside $(show "$bg")"
        log "$(show "$bg") set aside in /root/s11-dropins-set-aside/: the worker refuses META_LISTER_STORE_BG_SCENE without the pilot drop-in; put it back with the from-cloud drop-in for the salespeople (docs/ops/BOX_PREP.md)"
      fi
    else
      warn "$(show "$f") still names the account: edit it by hand (the check fails until then)"
    fi
  done
  systemctl daemon-reload
  # Logs under /var/log: drop the lines naming the account (never printed). The journal's own binary files under
  # /var/log/journal are never rewritten as text: journalctl handles them below. Gzip-rotated logs are unpacked,
  # filtered and packed again; a binary file or another compressed format is left for a person, and the check fails
  # on it until then. The rewrite keeps each file's owner and mode (it writes into the same file).
  if [ -d "$FS_ROOT/var/log" ]; then
    umask 077
    mapfile -d '' files < <(find "$FS_ROOT/var/log" -path "$FS_ROOT/var/log/journal" -prune -o -type f ! -name '*.sanitize' -print0 2>/dev/null)
    for f in "${files[@]}"; do
      case "$f" in
        *.gz)
          rc=0
          hits="$(gzip -dc -- "$f" 2>/dev/null | LC_ALL=C grep -caF -- "$ACCOUNT"; exit "${PIPESTATUS[0]}")" || rc=$?
          if [ "$rc" -ne 0 ]; then
            warn "could not read $(show "$f"): check it or remove it by hand (the check fails until then)"
            continue
          fi
          [ "${hits:-0}" -gt 0 ] || continue
          { gzip -dc -- "$f" | { LC_ALL=C grep -vaF -- "$ACCOUNT" || true; } | gzip -c; } >"$f.sanitize" || die "could not rewrite $(show "$f")"
          ;;
        *.xz | *.bz2 | *.zst | *.lz4 | *.Z)
          warn "$(show "$f"): compressed in a format this script does not read: check it or remove it by hand (the check fails until then)"
          continue
          ;;
        *)
          rc=0
          LC_ALL=C grep -qIF -- "$ACCOUNT" "$f" 2>/dev/null || rc=$?
          if [ "$rc" -eq 1 ]; then
            if LC_ALL=C grep -qaF -- "$ACCOUNT" "$f" 2>/dev/null; then
              warn "$(show "$f"): not a text log but names the account: remove it by hand (the check fails until then)"
            fi
            continue
          elif [ "$rc" -ne 0 ]; then
            warn "could not read $(show "$f"): check it or remove it by hand (the check fails until then)"
            continue
          fi
          rc=0
          LC_ALL=C grep -vaF -- "$ACCOUNT" "$f" >"$f.sanitize" || rc=$?
          [ "$rc" -le 1 ] || die "could not rewrite $(show "$f")"
          ;;
      esac
      cat "$f.sanitize" >"$f"
      rm -f -- "$f.sanitize"
      log "log lines naming the account removed from $(show "$f")"
    done
  fi
  # The journal cannot be edited: close the current file and drop every archived one (all older entries go).
  journalctl --rotate >/dev/null 2>&1 || warn "journalctl --rotate failed"
  journalctl --vacuum-time=1s >/dev/null 2>&1 || warn "journalctl --vacuum-time failed"
  log "journal rotated and emptied of older entries"
  at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # The sanitize report's line for the owner's decision (BOX_PREP.md section 7): which UNKNOWNs left the box unsettled.
  if [ "${#ACCEPTED[@]}" -gt 0 ]; then
    echo "owner accepted UNKNOWN (removed from the box only; the cloud keeps each UNKNOWN and it is never resent): ${ACCEPTED[*]}"
  fi
  echo "sanitized at $at"
  echo "No undo: the profile, the journal rows, the screenshots and the leftovers are gone. Next: snapshots (step e), then"
  echo "check --on vm here and --on host on the G10 host, with --sanitized-at $at (step g)."
}

# --- e) VM snapshots: list, then delete only the owner-approved names, then one clean snapshot -----------------------
run_snapshots() {
  local names=() times=() name t i approved=() line found candidates=()
  if [ -n "$APPLY" ]; then require_root; fi
  command -v virsh >/dev/null 2>&1 || die "virsh not found: run this on the G10 host"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    # A time that cannot be read (virsh fails, or no creationTime) stays empty: never taken as before the live tests.
    t="$(virsh snapshot-dumpxml "$VM" "$name" 2>/dev/null | sed -n 's/.*<creationTime>\([0-9][0-9]*\)<\/creationTime>.*/\1/p' | head -n 1)" || t=""
    names+=("$name")
    times+=("$t")
  done < <(virsh snapshot-list "$VM" --name)
  echo "e) snapshots of $VM: ${#names[@]}"
  for i in "${!names[@]}"; do
    t="${times[$i]}"
    if ! [[ "$t" =~ ^[0-9]+$ ]]; then
      echo "  ${names[$i]}  time unknown: can hold the owner's profile"
      candidates+=("${names[$i]}")
    elif [ "$t" -ge "$LIVE_SINCE_EPOCH" ]; then
      echo "  ${names[$i]}  $(iso "$t")  after $LIVE_SINCE: can hold the owner's profile"
      candidates+=("${names[$i]}")
    else
      echo "  ${names[$i]}  $(iso "$t")  before $LIVE_SINCE"
    fi
  done
  echo "  To delete (the owner approves the list): ${candidates[*]:-none}"
  echo "  Other backups: cloudhost backups hold the cloud database only (accounts, jobs, audit), no browser profile,"
  echo "  cookie or extension state; a copy of the VM disk made by hand counts as a snapshot: list it here too."
  if [ -z "$APPROVED" ]; then
    [ -z "$APPLY" ] || refuse "no approved list: the owner approves the names to delete in a file (--approved FILE), one per line"
    echo "dry run: nothing deleted. The owner writes the names to delete in a file, then: snapshots --approved FILE --apply"
    return 0
  fi
  [ -f "$APPROVED" ] || die "approved list not found: $APPROVED"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] && approved+=("$line")
  done <"$APPROVED"
  for name in "${approved[@]}"; do
    found=""
    for i in "${!names[@]}"; do [ "${names[$i]}" = "$name" ] && found=1; done
    if [ -z "$found" ]; then
      echo "  $name: not in the list, skipped"
    elif [ -n "$APPLY" ]; then
      virsh snapshot-delete "$VM" "$name" >/dev/null || die "deleting $name failed: the rest were not touched"
      echo "  $name: deleted (no undo)"
    else
      echo "  $name: would be deleted"
    fi
  done
  for name in "${names[@]}"; do
    found=""
    for line in "${approved[@]}"; do [ "$line" = "$name" ] && found=1; done
    [ -n "$found" ] || echo "  $name: not approved, kept"
  done
  if [ -z "$APPLY" ]; then
    echo "dry run: nothing deleted. Add --apply to delete the approved names and take one clean snapshot."
    return 0
  fi
  name="clean-$(date -u +%Y%m%dT%H%M%SZ)"
  virsh snapshot-create-as "$VM" "$name" --description "after the shipping privacy sanitize" >/dev/null || die "the clean snapshot failed"
  echo "  $name: the clean snapshot, taken after the sanitize"
}

run_plan() {
  cat <<'EOF'
Shipping privacy gate (docs/ops/BOX_PREP.md, S11): after the owner's live tests, before the box ships. Run in this
order. Every real run is a session 98 procedure: NOT RUN by the builder (STUB tests only).
a) Evidence: copy the sanitized evidence off the box, then: privacy-sanitize.sh evidence --check DIR, and a person
   looks at every file for names, photos and message text. Raw copies stay off the repo.   Undo: not needed (read only).
b) Cloud: privacy-sanitize.sh cloud --account <owner account> [--device <box device>] --apply: revoke-device first
   when given (it ends the box's open sign-ins and their links), then disable-account. Without --device, cancel any
   open sign-in of the account by hand first (disable-account refuses with 409 ENROLLMENT_OPEN while one is open).
   The pilot setting no longer names the account. Audit entries stay.   Undo: enable-account; a revoked device has
   none (the box pairs again with prepare-box.sh vm).
c) Facebook (the owner, by hand): in Facebook's settings, "Where you're logged in", end the G10's session
   (UNVERIFIED wording against live Facebook).   Undo: none (signing in again is the owner's choice, not on this box).
d) Box, in the worker VM: sudo systemctl stop meta-lister-worker, then the dry run sudo bash privacy-sanitize.sh box
   (it lists the worker's screenshots by name and size, never their content), then sudo bash privacy-sanitize.sh box
   --apply --evidence-copied, typing the owner's account id when asked (never on the command line: sudo logs it).
   Both refuse, changing nothing, while a journal row of the account is not final, not reported, or an UNKNOWN no
   check (Check what happened) settled: settle those first (BOX_PREP.md section 7), never retry or mark one done.
   An UNKNOWN no check can settle: the owner may accept it after b) with --owner-accepts-unknown, typing disabled
   and each listed job id when asked; the cloud keeps it UNKNOWN (never resent), the box forgets its rows.
   --apply removes the account's rows from the worker's journal (deleted securely, the file compacted; other
   accounts' rows stay), the profile under its anchor and profile locks (with the extension activation), the anchor,
   Xvfb and temp leftovers, the screenshots in /var/lib/meta-lister-worker/evidence, the pilot drop-in, log lines
   naming the account (gzip logs too; the systemd journal only through journalctl), the systemd journal's older
   entries. It prints the sanitize time.   Undo: none: step a comes first.
e) Snapshots, on the G10 host: privacy-sanitize.sh snapshots lists every snapshot (those after 2026-11-17T16:59Z,
   and any whose time cannot be read, are marked as able to hold the owner's profile); the owner approves a list;
   snapshots --approved FILE --apply deletes those and takes one clean snapshot.   Undo: none for a deleted snapshot.
f) Clean Pilot Dealer staff profiles: their accounts stay PENDING_ENROLLMENT with isolated, never-signed-in profiles.
   Nobody signs in before the box is at Pilot Dealer.   Undo: not needed.
g) Check, read only: sudo bash privacy-sanitize.sh check --on vm in the worker VM and --on host on the G10 host, each
   with --accounts FILE --sanitized-at <time from d>, typing the owner's account id (then its names) when asked: PASS
   or FAIL per item (NOT HERE for the other place's items; the VM's include the screenshots and the worker's journal),
   never a file's content. Both must PASS.   Undo: not needed.
Shipping waits only on the SHIP READY lines in BOX_PREP.md.
EOF
}

case "$MODE" in
  plan) run_plan ;;
  evidence) run_evidence ;;
  cloud) run_cloud ;;
  box) run_box ;;
  snapshots) run_snapshots ;;
  "" | -h | --help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "unknown mode: $MODE (see --help)" ;;
esac
