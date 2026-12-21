import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import type { JobEnvelope, JobKind, Outcome } from '../src/shared/protocol.js';
import { Journal } from '../src/worker/journal.js';
import { bashPath, posix, quote, root, runs, SPAWN_LIMIT } from './ops.net-stubs.js';

/**
 * STUB tests of ops/host/privacy-sanitize.sh, the shipping privacy gate (task fab-1-box-prep, S11). The script runs in
 * Git Bash from a copy of the ops tree in a temp folder, with stub tools on PATH (systemctl, virsh, journalctl, pgrep,
 * flock, node, id) and META_LISTER_TEST_FS_ROOT putting every box path under the temp folder. The node stub ends the
 * admin CLI calls and hands every other call to this test's own node, so the worker's journal in the temp folder is
 * read and changed by real SQLite (written by the worker's real Journal class). Nothing touches the G10, its VM, the
 * cloud or Facebook. Every result is STUB; the real run is a session 98 procedure (NOT RUN).
 */

const EXT_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
const OWNER = 'acc-owner';
const COOKIE = 'STUBCOOKIEVALUE123';
const LICENCE = 'STUBLICENCE999';
const PROFILES = 'var/lib/meta-lister-worker/profiles';
const LOCKS = 'var/lib/meta-lister-profile-locks';
const DROPINS = 'etc/systemd/system/meta-lister-worker.service.d';
const anchorName = (account: string) => `${createHash('sha256').update(`/var/lib/meta-lister-worker/profiles/${account}`).digest('hex')}.lock`;
const NEW_SNAPSHOT = /^virsh snapshot-create-as meta-lister-vm clean-\d{8}T\d{6}Z/;

const LOG = String.raw`{ printf '%s' "${'$'}{0##*/}"; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$STUB_LOG"`;
const TOOL_STUBS: Record<string, string> = {
  systemctl: `case "$1" in
  is-active) [ "\${STUB_WORKER:-inactive}" = active ] && { echo active; exit 0; }; echo inactive; exit 3 ;;
  daemon-reload) exit 0 ;;
  *) echo "stub systemctl: unexpected call: $*" >&2; exit 64 ;;
esac`,
  virsh: `snaps="\${STUB_SNAPSHOTS:-}"
case "$1" in
  snapshot-list) for s in \${snaps//,/ }; do echo "\${s%%=*}"; done; echo ;;
  snapshot-dumpxml) [ -n "\${STUB_DUMPXML_FAIL:-}" ] && [ "$3" = "\${STUB_DUMPXML_FAIL}" ] && { echo 'error: failed to get domain snapshot' >&2; exit 1; }; for s in \${snaps//,/ }; do if [ "\${s%%=*}" = "$3" ]; then printf '<domainsnapshot>\\n  <name>%s</name>\\n  <creationTime>%s</creationTime>\\n</domainsnapshot>\\n' "$3" "\${s#*=}"; exit 0; fi; done; exit 1 ;;
  snapshot-delete | snapshot-create-as) exit 0 ;;
  *) echo "stub virsh: unexpected call: $*" >&2; exit 64 ;;
esac`,
  journalctl: `[ -f "$STUB_STATE/journal" ] && [ "$1" = --no-pager ] && cat "$STUB_STATE/journal"; exit 0`,
  pgrep: `[ -s "$STUB_STATE/pgrep" ] && { cat "$STUB_STATE/pgrep"; exit 0; }; exit 1`,
  flock: `[ -n "\${STUB_FLOCK_BUSY:-}" ] && exit 1; while [ "\${1#-}" != "$1" ]; do shift; done; f="$1"; shift; "$@"`,
  // The admin CLI never runs. Any other call (the journal read and delete) runs on this test's node; STUB_JOURNAL_RACE
  // names a script that changes the journal just before the delete, as a worker started in between would.
  node: `for a in "$@"; do case "$a" in */meta-lister-admin.mjs) exit 0 ;; esac; done
if [ -n "\${STUB_JOURNAL_RACE:-}" ] && [ "\${@: -1}" = delete ]; then "$STUB_REAL_NODE" "$STUB_JOURNAL_RACE" "\${@: -2:1}" || exit 70; fi
exec "$STUB_REAL_NODE" "$@"`,
  id: `if [ "$1" = -u ]; then echo 0; else echo 'uid=0(root)'; fi`,
};

interface Box {
  dir: string;
  fs: string;
  ops: string;
  bin: string;
  state: string;
  log: string;
  tmp: string;
}
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function newBox(): Box {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-sanitize-'));
  scratch.push(dir);
  const b: Box = { dir, fs: path.join(dir, 'fs'), ops: path.join(dir, 'release', 'ops'), bin: path.join(dir, 'bin'), state: path.join(dir, 'state'), log: '', tmp: path.join(dir, 'tmp') };
  b.log = path.join(b.state, 'calls.log');
  for (const d of [b.fs, b.bin, b.state, b.tmp, path.join(b.ops, 'lib'), path.join(b.ops, 'host'), path.join(b.ops, 'tools')]) mkdirSync(d, { recursive: true });
  copyFileSync(path.join(root, 'ops', 'lib', 'common.sh'), path.join(b.ops, 'lib', 'common.sh'));
  for (const s of ['prepare-box.sh', 'privacy-sanitize.sh']) copyFileSync(path.join(root, 'ops', 'host', s), path.join(b.ops, 'host', s));
  writeFileSync(path.join(b.ops, 'tools', 'meta-lister-admin.mjs'), '// stub: never run, node is a stub\n');
  for (const [name, body] of Object.entries(TOOL_STUBS)) writeFileSync(path.join(b.bin, name), `#!/usr/bin/env bash\n${LOG}\n${body}\n`, { mode: 0o755 });
  writeFileSync(b.log, '');
  return b;
}

interface Run {
  status: number;
  out: string;
  calls: string[];
}
function sanitize(b: Box, cases: { args: string[]; env?: Record<string, string>; input?: string }[]): Run[] {
  const script = posix(path.join(b.ops, 'host', 'privacy-sanitize.sh'));
  const lines = [
    `export STUB_LOG=${quote(posix(b.log))} STUB_STATE=${quote(posix(b.state))} STUB_REAL_NODE=${quote(posix(process.execPath))} META_LISTER_TEST_FS_ROOT=${quote(posix(b.fs))} TMPDIR=${quote(posix(b.tmp))} TMP=${quote(posix(b.tmp))} TEMP=${quote(posix(b.tmp))}`,
    `export PATH="$(cd ${quote(posix(b.bin))} && pwd -P):/usr/bin:/bin"`,
    `cd ${quote(posix(b.dir))}`,
  ];
  cases.forEach((c, i) => {
    const input = path.join(b.dir, `input-${i}`);
    writeFileSync(input, c.input ?? '');
    lines.push(`printf 'stub-case ${i}\\n' >>"$STUB_LOG"`);
    const envs = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`).join(' ');
    lines.push(`rc=0; ${envs} bash ${quote(script)} ${c.args.map(quote).join(' ')} <${quote(posix(input))} 2>&1 || rc=$?; printf '\\n@@case ${i} rc=%s\\n' "$rc"`);
  });
  const file = path.join(b.dir, `cases-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  const start = () => spawnSync(bashPath(), ['-c', `. ${quote(posix(file))}`], { cwd: root, encoding: 'utf8', timeout: SPAWN_LIMIT });
  let r = start();
  // Windows STATUS_DLL_INIT_FAILED: bash.exe did not start at all, so nothing ran; start it again (at most twice).
  for (let i = 0; i < 2 && r.status === 0xc0000142 && readFileSync(b.log, 'utf8') === ''; i++) r = start();
  const log = readFileSync(b.log, 'utf8').split('\n').filter((l) => l !== '');
  const results: Run[] = [];
  let rest = r.stdout ?? '';
  for (let i = 0; i < cases.length; i++) {
    const m = new RegExp(`\\n@@case ${i} rc=(\\d+)\\n`).exec(rest);
    if (!m) throw new Error(`case ${i} did not finish (status ${r.status}): ${rest.slice(-3000)}\n${(r.stderr ?? '').slice(-2000)}`);
    const s = log.indexOf(`stub-case ${i}`);
    const e = log.indexOf(`stub-case ${i + 1}`);
    results.push({ status: Number(m[1]), out: rest.slice(0, m.index), calls: log.slice(s + 1, e === -1 ? undefined : e) });
    rest = rest.slice(m.index + m[0].length);
  }
  writeFileSync(b.log, '');
  return results;
}

const put = (b: Box, rel: string, content: string | Buffer) => {
  const full = path.join(b.fs, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};
const has = (b: Box, rel: string) => existsSync(path.join(b.fs, rel));

/** The owner's signed-in profile with the extension activated, as the live tests leave it. */
function ownerBox(b: Box): void {
  put(b, `${PROFILES}/${OWNER}/Default/Cookies`, Buffer.from(`SQLite format 3\0.facebook.com c_user ${COOKIE}`));
  put(b, `${PROFILES}/${OWNER}/Default/Login Data`, Buffer.from('SQLite format 3\0 https://www.facebook.com/ owner'));
  put(b, `${PROFILES}/${OWNER}/Default/Local Extension Settings/${EXT_ID}/000003.log`, `licence ${LICENCE}`);
  put(b, `${LOCKS}/${anchorName(OWNER)}`, '');
  put(b, `${DROPINS}/20-pilot-facebook.conf`, `[Service]\nEnvironment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=${OWNER}\n`);
  put(b, `${DROPINS}/10-headed.conf`, '[Service]\nEnvironment=META_LISTER_WORKER_HEADED=1\n');
  put(b, 'tmp/.X99-lock', '1234\n');
  put(b, 'tmp/.X11-unix/X99', '');
  put(b, 'var/log/meta-lister/worker.log', `job for account ${OWNER} done\nsecond line\n`);
}
const leaked = (out: string) => [COOKIE, LICENCE, 'c_user', 'job for account', 'META_LISTER_PILOT_FACEBOOK_ACCOUNT='].filter((s) => out.includes(s));

// The worker's data folder (ops/vm/meta-lister-worker.service, META_LISTER_DATA_DIR): its screenshots and its journal.
const DATA = 'var/lib/meta-lister-worker';
const EVIDENCE = `${DATA}/evidence`;
const SHOT = 'job_c1-a1-created.png';
const SHOT_SECRET = 'SCREENSHOTSECRET';
const SHOT_TEXT = `PNG stub pixels ${SHOT_SECRET}`;
const HANDLE = 'owner.handle.stub';
const LISTING = 'Owner stub sedan';
const REPLY = 'REPLYTEXTSTUB see you at three';
/** What a row of the owner holds (envelope, read-back, reply text): never printed, and gone from the file after d). */
const ROW_WORDS = [HANDLE, LISTING, REPLY, 'marketplace/item/STUB'];
/** Any account's row content, in output: a run prints counts and file names only. */
const ROW_CONTENT = /handle\.stub|stub sedan|marketplace\/item|REPLYTEXTSTUB|other reply|SCREENSHOTSECRET/i;
const CHANGES = /^systemctl daemon-reload|^journalctl --(rotate|vacuum)|^flock /;

interface JournalRow {
  job: string;
  account?: string;
  kind?: JobKind;
  state: 'PREPARED' | 'MAYBE_SENT' | 'FINAL';
  outcome?: Outcome;
  reported?: boolean;
  /** VERIFY_OPERATION only: the job it looks at. */
  target?: string;
  result?: Record<string, unknown>;
}

function envelope(job: string, account: string, kind: JobKind, payload: unknown): JobEnvelope {
  const ids = { job_id: job, attempt_no: 1, device_id: 'dev_stub', account_id: account, operation_id: `op_${job}`, payload_hash: `hash_${job}` };
  return {
    envelope_version: 1,
    kind,
    tenant_id: 'ten_stub',
    dealership_id: 'dlr_stub',
    payload,
    ...ids,
    lease: { ...ids, issued_at: '2026-11-18T10:00:00Z', expires_at: '2026-11-18T10:10:00Z', signature: 'stub-signature' },
  };
}

/** Rows written by the worker's own Journal class (WAL mode, the whole envelope in each row), closed before a run. */
function journal(b: Box, rows: JournalRow[]): void {
  const file = path.join(b.fs, DATA, 'journal.db');
  mkdirSync(path.dirname(file), { recursive: true });
  const j = new Journal(file);
  try {
    for (const r of rows) {
      const account = r.account ?? OWNER;
      const kind = r.kind ?? 'CREATE_LISTING';
      const owner = account === OWNER;
      const target = { account_id: account, platform: 'facebook', platform_base_url: 'https://www.facebook.com', expected_handle: owner ? HANDLE : `${account}.handle.stub` };
      const payload =
        kind === 'VERIFY_OPERATION'
          ? { target_job_id: r.target }
          : kind === 'SEND_REPLY'
            ? { account: target, thread_id: 'thr_stub', text: owner ? REPLY : 'other reply' }
            : { account: target, listing: { title: owner ? LISTING : 'Other stub sedan', price: 12345 } };
      j.prepare(envelope(r.job, account, kind, payload));
      if (r.state === 'PREPARED') continue;
      j.markMaybeSent(r.job, 1);
      if (r.state === 'MAYBE_SENT') continue;
      const url = `https://www.facebook.com/marketplace/item/${owner ? 'STUB1' : 'OTHER1'}`;
      j.finalize(r.job, 1, { outcome: r.outcome ?? 'VERIFIED', result: r.result ?? { listing_url: url } });
      if (r.reported !== false) j.markReported(r.job, 1);
    }
  } finally {
    j.close();
  }
}

/** Every row of the box's journal, read only. */
function rowsOf(b: Box): Record<string, unknown>[] {
  const db = new DatabaseSync(path.join(b.fs, DATA, 'journal.db'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM attempts ORDER BY job_id, attempt_no').all();
  } finally {
    db.close();
  }
}

/** The journal file and its side files (-wal, -shm, -journal) as text, to look for what d) must remove. */
const journalText = (b: Box) =>
  ['', '-wal', '-shm', '-journal']
    .map((s) => path.join(b.fs, DATA, `journal.db${s}`))
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f).toString('latin1'))
    .join('\n');

/** The owner's rows after the live tests, each final, reported and settled: two UNKNOWNs settled by a check (VERIFY_OPERATION) that found the listing, or found it definitely absent; an UNKNOWN look (SYNC_INBOX) that changed nothing. */
const SETTLED: JournalRow[] = [
  { job: 'job_o1', state: 'FINAL', outcome: 'VERIFIED' },
  { job: 'job_o2', state: 'FINAL', outcome: 'UNKNOWN' },
  { job: 'job_v2', kind: 'VERIFY_OPERATION', target: 'job_o2', state: 'FINAL', outcome: 'VERIFIED', result: { target_job_id: 'job_o2', present: true, matches: true, diffs: [] } },
  { job: 'job_o3', kind: 'SYNC_INBOX', state: 'FINAL', outcome: 'UNKNOWN' },
  { job: 'job_o4', kind: 'SEND_REPLY', state: 'FINAL', outcome: 'VERIFIED' },
  { job: 'job_o5', state: 'FINAL', outcome: 'UNKNOWN' },
  { job: 'job_v5', kind: 'VERIFY_OPERATION', target: 'job_o5', state: 'FINAL', outcome: 'VERIFIED', result: { target_job_id: 'job_o5', present: false, matches: false, absence_definitive: true, diffs: [] } },
];
/** Another account's rows, one in flight and one not reported: they stay, and never hold up the owner's. */
const OTHERS: JournalRow[] = [
  { job: 'job_x1', account: 'acc-other', state: 'MAYBE_SENT' },
  { job: 'job_x2', account: 'acc-other', state: 'FINAL', outcome: 'VERIFIED', reported: false },
];

describe('privacy-sanitize.sh (STUB: the shipping privacy gate, no real box)', () => {
  it('plan lists steps a) to g) in order, with the undo of each, and changes nothing', { timeout: runs(1) }, () => {
    const b = newBox();
    ownerBox(b);
    const [r] = sanitize(b, [{ args: ['plan'] }]);
    expect(r!.status, r!.out).toBe(0);
    expect(r!.out).toMatch(/a\) [\s\S]*b\) [\s\S]*c\) [\s\S]*d\) [\s\S]*e\) [\s\S]*f\) [\s\S]*g\) /);
    expect(r!.out).toMatch(/undo/i);
    expect(r!.out).toContain('NOT RUN');
    expect(r!.calls).toEqual([]);
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
  });

  it('box refuses to delete the profile while the worker or a browser runs, and a dry run deletes nothing', { timeout: runs(1) }, () => {
    const b = newBox();
    ownerBox(b);
    // The id is typed when asked: sudo logs the command line to the journal and auth.log (F2).
    const args = ['box', '--apply', '--evidence-copied'];
    const input = `${OWNER}\n`;
    const [running, dry, onCmdLine, noId] = sanitize(b, [
      { args, env: { STUB_WORKER: 'active' }, input },
      { args: ['box'], input },
      { args: ['box', '--account', OWNER, '--apply'] },
      { args, input: '' },
    ]);
    expect(onCmdLine!.status, onCmdLine!.out).toBe(2);
    expect(onCmdLine!.out).toMatch(/refused: .*type the id when asked/);
    expect(onCmdLine!.out).not.toContain(OWNER);
    expect(noId!.status).toBe(1);
    expect(noId!.out).toMatch(/type the removed account's id when asked/);
    expect(running!.status, running!.out).toBe(2);
    expect(running!.out).toMatch(/refused: the worker is running/);
    expect(running!.out).toContain('systemctl stop meta-lister-worker');
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.out).toMatch(/dry run/);
    writeFileSync(path.join(b.state, 'pgrep'), `4242 chromium --user-data-dir=/var/lib/meta-lister-worker/profiles/${OWNER}\n`);
    const [browser] = sanitize(b, [{ args, input }]);
    expect(browser!.status, browser!.out).toBe(2);
    expect(browser!.out).toMatch(/refused: a browser or Xvfb is still running/);
    rmSync(path.join(b.state, 'pgrep'));
    const [busy] = sanitize(b, [{ args, env: { STUB_FLOCK_BUSY: '1' }, input }]);
    expect(busy!.status, busy!.out).not.toBe(0);
    expect(busy!.out).toMatch(/profile is in use/);
    for (const r of [running!, dry!, onCmdLine!, noId!, browser!, busy!]) {
      expect(leaked(r.out)).toEqual([]);
      expect(r.calls.filter((c) => /^systemctl daemon-reload|^journalctl --(rotate|vacuum)/.test(c))).toEqual([]);
    }
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
    expect(has(b, `${LOCKS}/${anchorName(OWNER)}`)).toBe(true);
    expect(has(b, `${DROPINS}/20-pilot-facebook.conf`)).toBe(true);
  });

  it('box --apply removes the profile under its anchor lock, the leftovers and the config naming the account, never printing contents', { timeout: runs(1) }, () => {
    const b = newBox();
    ownerBox(b);
    put(b, `${PROFILES}/acc-sales-1/Default/Preferences`, '{"account_info":[]}');
    // F3: the binary journal is handled by journalctl only, never rewritten as text.
    const journalFile = 'var/log/journal/0123abcd/system.journal';
    const journalBytes = Buffer.from(`LPKSHHRH\0\0\0${OWNER}\0\xff\xfe\0`, 'latin1');
    put(b, journalFile, journalBytes);
    put(b, 'var/log/syslog.2.gz', gzipSync(Buffer.from(`job for account ${OWNER} done\nsecond line\n`)));
    const binaryLog = 'var/log/meta-lister/trace.bin';
    const binaryBytes = Buffer.from(`\0\x01\x02${OWNER}\0\xff`, 'latin1');
    put(b, binaryLog, binaryBytes);
    const [r] = sanitize(b, [{ args: ['box', '--apply', '--evidence-copied'], input: `${OWNER}\n` }]);
    expect(r!.status, r!.out).toBe(0);
    expect(leaked(r!.out)).toEqual([]);
    const flock = r!.calls.filter((c) => c.startsWith('flock '));
    expect(flock[0]).toMatch(new RegExp(`^flock -n -x .*${anchorName(OWNER)} flock -n -x .*profiles/${OWNER} rm -rf -- .*profiles/${OWNER}$`));
    expect(has(b, `${PROFILES}/${OWNER}`)).toBe(false);
    expect(has(b, `${LOCKS}/${anchorName(OWNER)}`)).toBe(false);
    expect(has(b, `${PROFILES}/acc-sales-1/Default/Preferences`)).toBe(true);
    expect(has(b, `${DROPINS}/20-pilot-facebook.conf`)).toBe(false);
    expect(has(b, `${DROPINS}/10-headed.conf`)).toBe(true);
    expect(has(b, 'tmp/.X99-lock')).toBe(false);
    expect(has(b, 'tmp/.X11-unix/X99')).toBe(false);
    expect(readFileSync(path.join(b.fs, 'var/log/meta-lister/worker.log'), 'utf8')).not.toContain(OWNER);
    expect(readFileSync(path.join(b.fs, 'var/log/meta-lister/worker.log'), 'utf8')).toContain('second line');
    expect(readFileSync(path.join(b.fs, journalFile)).equals(journalBytes)).toBe(true);
    const gz = gunzipSync(readFileSync(path.join(b.fs, 'var/log/syslog.2.gz'))).toString('utf8');
    expect(gz).not.toContain(OWNER);
    expect(gz).toContain('second line');
    expect(readFileSync(path.join(b.fs, binaryLog)).equals(binaryBytes)).toBe(true);
    expect(r!.out).toMatch(/trace\.bin: not a text log but names the account: remove it by hand/);
    expect(r!.out).not.toMatch(/system\.journal/);
    expect(r!.calls).toContain('systemctl daemon-reload');
    expect(r!.calls).toContain('journalctl --rotate');
    expect(r!.calls).toContain('journalctl --vacuum-time=1s');
    expect(r!.out).toMatch(/sanitized at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/);
    expect(r!.out).toMatch(/no undo/i);
  });

  it('box --apply sets aside the store background drop-in with the pilot drop-in (the worker refuses it alone), and the dry run lists it', { timeout: runs(2) }, () => {
    const b = newBox();
    ownerBox(b);
    put(b, `${DROPINS}/30-store-bg-scene.conf`, '[Service]\nEnvironment=META_LISTER_STORE_BG_SCENE=showroom\n');
    const [dry, apply] = sanitize(b, [
      { args: ['box'], input: `${OWNER}
` },
      { args: ['box', '--apply', '--evidence-copied'], input: `${OWNER}
` },
    ]);
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.out).toMatch(/30-store-bg-scene\.conf is set aside with the pilot drop-in, in \/root\/s11-dropins-set-aside\//);
    expect(apply!.status, apply!.out).toBe(0);
    expect(has(b, `${DROPINS}/20-pilot-facebook.conf`)).toBe(false);
    expect(has(b, `${DROPINS}/30-store-bg-scene.conf`)).toBe(false);
    expect(has(b, `${DROPINS}/10-headed.conf`)).toBe(true);
    const aside = path.join(b.fs, 'root/s11-dropins-set-aside');
    const kept = readdirSync(aside).filter((n) => /^30-store-bg-scene\.conf\.\d{8}T\d{6}Z$/.test(n));
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(aside, kept[0]!), 'utf8')).toContain('META_LISTER_STORE_BG_SCENE=showroom');
    expect(apply!.out).toMatch(/30-store-bg-scene\.conf set aside in \/root\/s11-dropins-set-aside\/: the worker refuses META_LISTER_STORE_BG_SCENE without the pilot drop-in/);
  });

  it('box --apply keeps the from-cloud 20-pilot-facebook.conf (it names no account) and the store background drop-in beside it (wkr-fb-accounts-from-cloud, D47)', { timeout: runs(2) }, () => {
    const b = newBox();
    ownerBox(b);
    const fromCloud = readFileSync(path.join(root, 'ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf.from-cloud'), 'utf8')
      .replace('META_LISTER_EXTENSION_ID=REPLACE_FROM_RELEASE_JSON', `META_LISTER_EXTENSION_ID=${'a'.repeat(32)}`)
      .replace('META_LISTER_EXTENSION_VERSION=REPLACE_FROM_RELEASE_JSON', 'META_LISTER_EXTENSION_VERSION=1.3.0')
      .replace('META_LISTER_EXTENSION_TREE_SHA256=REPLACE_FROM_RELEASE_JSON', `META_LISTER_EXTENSION_TREE_SHA256=${'0'.repeat(64)}`);
    put(b, `${DROPINS}/20-pilot-facebook.conf`, fromCloud);
    put(b, `${DROPINS}/30-store-bg-scene.conf`, '[Service]\nEnvironment=META_LISTER_STORE_BG_SCENE=curb\n');
    const [dry, apply] = sanitize(b, [
      { args: ['box'], input: `${OWNER}\n` },
      { args: ['box', '--apply', '--evidence-copied'], input: `${OWNER}\n` },
    ]);
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.out).not.toMatch(/20-pilot-facebook\.conf names the account/);
    expect(dry!.out).not.toMatch(/set aside/);
    expect(apply!.status, apply!.out).toBe(0);
    expect(leaked(apply!.out)).toEqual([]);
    expect(has(b, `${PROFILES}/${OWNER}`)).toBe(false);
    expect(readFileSync(path.join(b.fs, DROPINS, '20-pilot-facebook.conf'), 'utf8')).toBe(fromCloud);
    expect(readFileSync(path.join(b.fs, DROPINS, '30-store-bg-scene.conf'), 'utf8')).toContain('META_LISTER_STORE_BG_SCENE=curb');
    expect(has(b, 'root/s11-dropins-set-aside')).toBe(false);
    expect(apply!.out).not.toMatch(/set aside|20-pilot-facebook\.conf removed/);
  });

  it('box lists the worker screenshots by name and size in a dry run, and removes them only with --apply after the copy-off (--evidence-copied)', { timeout: runs(2) }, () => {
    const b = newBox();
    ownerBox(b);
    put(b, `${EVIDENCE}/${SHOT}`, SHOT_TEXT);
    put(b, `${EVIDENCE}/job_c1-a1-filled.png`, 'PNG stub pixels two');
    const input = `${OWNER}\n`;
    const [dry, notCopied] = sanitize(b, [
      { args: ['box'], input },
      { args: ['box', '--apply'], input },
    ]);
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.out).toMatch(/screenshots in \/var\/lib\/meta-lister-worker\/evidence: 2 files/);
    expect(dry!.out).toMatch(new RegExp(`\\b${SHOT_TEXT.length} bytes\\s+job_c1-a1-created\\.png`));
    expect(dry!.out).toMatch(/\b19 bytes\s+job_c1-a1-filled\.png/);
    expect(dry!.out).toMatch(/--apply --evidence-copied/);
    expect(notCopied!.status, notCopied!.out).toBe(2);
    expect(notCopied!.out).toMatch(/refused: .*step a\).*--evidence-copied/);
    for (const r of [dry!, notCopied!]) {
      expect(r.out).not.toContain(SHOT_SECRET);
      expect(r.out).not.toContain('pixels');
      expect(leaked(r.out)).toEqual([]);
      expect(r.calls.filter((c) => CHANGES.test(c))).toEqual([]);
    }
    expect(readdirSync(path.join(b.fs, EVIDENCE)).sort()).toEqual(['job_c1-a1-created.png', 'job_c1-a1-filled.png']);
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
    const [apply] = sanitize(b, [{ args: ['box', '--apply', '--evidence-copied'], input }]);
    expect(apply!.status, apply!.out).toBe(0);
    expect(apply!.out).toMatch(/screenshots removed: 2 files/);
    expect(apply!.out).not.toContain(SHOT_SECRET);
    expect(readdirSync(path.join(b.fs, EVIDENCE))).toEqual([]);
    expect(has(b, `${PROFILES}/${OWNER}`)).toBe(false);
  });

  it('box refuses, changing nothing, while a journal row of the account is not final, not reported, or an UNKNOWN no check settled', { timeout: runs(2) }, () => {
    const b = newBox();
    ownerBox(b);
    put(b, `${EVIDENCE}/${SHOT}`, SHOT_TEXT);
    const why: Record<string, RegExp> = {
      'acc-open': /2 not final, 0 not reported, 0 UNKNOWN/,
      'acc-unreported': /0 not final, 1 not reported, 0 UNKNOWN/,
      'acc-unknown': /0 not final, 0 not reported, 1 UNKNOWN with no check that settled/,
      // A check that could not tell (not there, but not definitely absent) settles nothing: the job stays UNKNOWN.
      'acc-inconclusive': /0 not final, 0 not reported, 1 UNKNOWN with no check that settled/,
    };
    for (const a of Object.keys(why)) put(b, `${PROFILES}/${a}/Default/Preferences`, '{"account_info":[]}');
    journal(b, [
      { job: 'job_a1', account: 'acc-open', state: 'MAYBE_SENT' },
      { job: 'job_a2', account: 'acc-open', state: 'PREPARED' },
      { job: 'job_b1', account: 'acc-unreported', state: 'FINAL', outcome: 'VERIFIED', reported: false },
      { job: 'job_c1', account: 'acc-unknown', state: 'FINAL', outcome: 'UNKNOWN' },
      { job: 'job_d1', account: 'acc-inconclusive', state: 'FINAL', outcome: 'UNKNOWN' },
      { job: 'job_d2', account: 'acc-inconclusive', kind: 'VERIFY_OPERATION', target: 'job_d1', state: 'FINAL', outcome: 'VERIFIED', result: { target_job_id: 'job_d1', present: false, matches: false, absence_definitive: false, diffs: [] } },
      ...SETTLED,
    ]);
    const before = rowsOf(b);
    const accounts = Object.keys(why);
    const results = sanitize(b, accounts.flatMap((a) => [{ args: ['box'], input: `${a}\n` }, { args: ['box', '--apply', '--evidence-copied'], input: `${a}\n` }]));
    accounts.forEach((a, i) => {
      for (const r of [results[2 * i]!, results[2 * i + 1]!]) {
        expect(r.status, `${a}: ${r.out}`).toBe(2);
        expect(r.out).toMatch(/refused: the journal holds rows of this account that are not settled: /);
        expect(r.out).toMatch(why[a]!);
        expect(r.out).toMatch(/Check what happened/);
        expect(r.out).toMatch(/never retry/);
        expect(r.calls.filter((c) => CHANGES.test(c))).toEqual([]);
        expect(r.out).not.toMatch(ROW_CONTENT);
      }
      expect(has(b, `${PROFILES}/${a}/Default/Preferences`)).toBe(true);
    });
    expect(rowsOf(b)).toEqual(before);
    expect(has(b, `${EVIDENCE}/${SHOT}`)).toBe(true);
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);

    // A journal it cannot read is never taken as empty.
    const b2 = newBox();
    ownerBox(b2);
    put(b2, `${DATA}/journal.db`, 'not a database at all\n'.repeat(64));
    const [dry2, apply2] = sanitize(b2, [
      { args: ['box'], input: `${OWNER}\n` },
      { args: ['box', '--apply', '--evidence-copied'], input: `${OWNER}\n` },
    ]);
    for (const r of [dry2!, apply2!]) {
      expect(r.status, r.out).toBe(2);
      expect(r.out).toMatch(/refused: could not read the worker's journal/);
      expect(r.calls.filter((c) => CHANGES.test(c))).toEqual([]);
    }
    expect(has(b2, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
  });

  it('box --owner-accepts-unknown removes the owner-typed unsettled UNKNOWN rows of the disabled account, refuses on any other answer, and never touches other accounts', { timeout: runs(4) }, () => {
    // Owner decision 2026-11-20 (session 98, "option 2 for the rav4"): Facebook holds the RAV4 listing behind its
    // identity notice, so no check can settle that UNKNOWN. The cloud keeps it UNKNOWN (never resent); the box rows go.
    const RAV4 = 'job_0mwokrkmz9fbab5250f872248';
    const b = newBox();
    ownerBox(b);
    journal(b, [
      ...SETTLED,
      { job: RAV4, state: 'FINAL', outcome: 'UNKNOWN' },
      { job: 'job_r2', kind: 'SEND_REPLY', state: 'FINAL', outcome: 'UNKNOWN' },
      ...OTHERS,
      { job: 'job_x3', account: 'acc-other', state: 'FINAL', outcome: 'UNKNOWN' },
    ]);
    const before = rowsOf(b);
    const others = before.filter((r) => r.account_id !== OWNER);
    const flag = ['box', '--owner-accepts-unknown'];
    const apply = [...flag, '--apply', '--evidence-copied'];
    const ok = `${OWNER}\ndisabled\n${RAV4}\njob_r2\n`;
    const [noFlag, notDisabled, otherAccountsId, settledId, twice, onlyOne, onCmdLine, otherMode, dry] = sanitize(b, [
      { args: ['box', '--apply', '--evidence-copied'], input: ok },
      { args: apply, input: `${OWNER}\nyes\n${RAV4}\njob_r2\n` },
      { args: apply, input: `${OWNER}\ndisabled\njob_x3\njob_r2\n` },
      { args: apply, input: `${OWNER}\ndisabled\n${RAV4}\njob_o1\n` },
      { args: apply, input: `${OWNER}\ndisabled\n${RAV4}\n${RAV4}\n` },
      { args: apply, input: `${OWNER}\ndisabled\n${RAV4}\n` },
      { args: [...apply, RAV4], input: ok },
      { args: ['cloud', '--account', OWNER, '--owner-accepts-unknown'] },
      { args: flag, input: ok },
    ]);
    // Without the flag: unchanged, the same refusal as before.
    expect(noFlag!.status, noFlag!.out).toBe(2);
    expect(noFlag!.out).toMatch(/refused: the journal holds rows of this account that are not settled: 0 not final, 0 not reported, 2 UNKNOWN with no check that settled/);
    expect(notDisabled!.status, notDisabled!.out).toBe(2);
    expect(notDisabled!.out).toMatch(/refused: .*disabled.*step b\)/);
    for (const r of [otherAccountsId!, settledId!, twice!, onlyOne!]) {
      expect(r.status, r.out).toBe(2);
      expect(r.out).toMatch(/refused: .*not one of the listed job ids|refused: .*every listed job id/);
    }
    expect(onCmdLine!.status).not.toBe(0);
    expect(otherMode!.status).not.toBe(0);
    expect(otherMode!.out).toMatch(/--owner-accepts-unknown is for box only/);
    for (const r of [noFlag!, notDisabled!, otherAccountsId!, settledId!, twice!, onlyOne!, onCmdLine!, dry!]) {
      expect(r.calls.filter((c) => CHANGES.test(c))).toEqual([]);
      expect(r.out).not.toMatch(ROW_CONTENT);
      expect(leaked(r.out)).toEqual([]);
    }
    // Listed by id and kind only, never a row's content.
    for (const r of [notDisabled!, otherAccountsId!, dry!]) {
      expect(r.out).toContain(`${RAV4} CREATE_LISTING`);
      expect(r.out).toContain('job_r2 SEND_REPLY');
      expect(r.out).not.toContain('job_x3');
    }
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.out).toMatch(/dry run/);
    expect(dry!.out).toMatch(new RegExp(`owner accepts UNKNOWN .*: ${RAV4} job_r2$`, 'm'));
    expect(rowsOf(b)).toEqual(before);
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);

    const [applied] = sanitize(b, [{ args: apply, input: ok }]);
    expect(applied!.status, applied!.out).toBe(0);
    expect(applied!.out).toMatch(/journal: 9 rows of the account deleted/);
    // One line of the sanitize report names the job ids the owner accepted.
    const report = applied!.out.split('\n').filter((l) => /owner accepted UNKNOWN/.test(l));
    expect(report).toHaveLength(1);
    expect(report[0]).toMatch(new RegExp(`cloud keeps .*UNKNOWN.*never resent.*: ${RAV4} job_r2$`));
    expect(applied!.out).not.toMatch(ROW_CONTENT);
    expect(rowsOf(b)).toEqual(others);
    const left = journalText(b);
    for (const w of [OWNER, RAV4, ...ROW_WORDS]) expect(left).not.toContain(w);
    expect(left).toContain('job_x3');
    expect(has(b, `${PROFILES}/${OWNER}`)).toBe(false);

    // Any other row of the account that is not final or not reported still refuses, even with the ids typed.
    const b2 = newBox();
    ownerBox(b2);
    journal(b2, [{ job: RAV4, state: 'FINAL', outcome: 'UNKNOWN' }, { job: 'job_o9', state: 'MAYBE_SENT' }, { job: 'job_o8', state: 'FINAL', outcome: 'VERIFIED', reported: false }]);
    const before2 = rowsOf(b2);
    const [open2] = sanitize(b2, [{ args: apply, input: `${OWNER}\ndisabled\n${RAV4}\n` }]);
    expect(open2!.status, open2!.out).toBe(2);
    expect(open2!.out).toMatch(/refused: the journal holds rows of this account that are not settled: 1 not final, 1 not reported/);
    expect(open2!.calls.filter((c) => CHANGES.test(c))).toEqual([]);
    expect(rowsOf(b2)).toEqual(before2);

    // A new unsettled UNKNOWN of the account that appears between the typing and the delete stops the delete.
    const b3 = newBox();
    ownerBox(b3);
    journal(b3, [{ job: RAV4, state: 'FINAL', outcome: 'UNKNOWN' }, { job: 'job_o7', state: 'FINAL', outcome: 'VERIFIED' }]);
    const race = path.join(b3.dir, 'race.cjs');
    writeFileSync(race, `const { DatabaseSync } = require('node:sqlite');\nconst db = new DatabaseSync(process.argv[2]);\ndb.exec("UPDATE attempts SET outcome = 'UNKNOWN' WHERE job_id = 'job_o7'");\ndb.close();\n`);
    const [raced] = sanitize(b3, [{ args: apply, env: { STUB_JOURNAL_RACE: posix(race) }, input: `${OWNER}\ndisabled\n${RAV4}\n` }]);
    expect(raced!.status, raced!.out).toBe(2);
    expect(raced!.out).toMatch(/refused: the journal changed/);
    expect(raced!.calls.filter((c) => CHANGES.test(c))).toEqual([]);
    expect(rowsOf(b3).map((r) => r.job_id)).toEqual(['job_0mwokrkmz9fbab5250f872248', 'job_o7']);
    expect(has(b3, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
  });

  it('snapshots lists before deleting, deletes nothing without the approved list, and only approved listed names with it', { timeout: runs(1) }, () => {
    const b = newBox();
    const snaps = { STUB_SNAPSHOTS: `day1-working=${Date.parse('2026-11-17T18:00:00Z') / 1000},pre-test=${Date.parse('2026-11-16T09:00:00Z') / 1000}` };
    writeFileSync(path.join(b.dir, 'approved.txt'), '# owner approved 2026-11-20\nday1-working\nnot-a-snapshot\n');
    const approved = posix(path.join(b.dir, 'approved.txt'));
    const [list, noApply, apply] = sanitize(b, [
      { args: ['snapshots', '--apply'], env: snaps },
      { args: ['snapshots', '--approved', approved], env: snaps },
      { args: ['snapshots', '--approved', approved, '--apply'], env: snaps },
    ]);
    for (const r of [list!, noApply!, apply!]) {
      expect(r.out).toMatch(/day1-working\s+2026-11-17T18:00:00Z\s+after 2026-11-17T16:59Z/);
      expect(r.out).toMatch(/pre-test\s+2026-11-16T09:00:00Z/);
      expect(r.out).toMatch(/cloudhost backups hold the cloud database only/);
    }
    expect(list!.status).toBe(2);
    expect(list!.out).toMatch(/refused: no approved list/);
    expect(noApply!.status, noApply!.out).toBe(0);
    for (const r of [list!, noApply!]) expect(r.calls.filter((c) => /snapshot-(delete|create-as)/.test(c))).toEqual([]);
    expect(apply!.status, apply!.out).toBe(0);
    const changes = apply!.calls.filter((c) => /snapshot-(delete|create-as)/.test(c));
    expect(changes).toHaveLength(2);
    expect(changes[0]).toBe('virsh snapshot-delete meta-lister-vm day1-working');
    expect(changes[1]).toMatch(NEW_SNAPSHOT);
    expect(apply!.calls.findIndex((c) => c.startsWith('virsh snapshot-list'))).toBeLessThan(apply!.calls.indexOf(changes[0]!));
    expect(apply!.out).toMatch(/not-a-snapshot: not in the list, skipped/);
    expect(apply!.out).toMatch(/pre-test: not approved, kept/);
  });

  it('snapshots lists a snapshot whose time cannot be read as able to hold the owner profile, never as before, and deletes it when approved', { timeout: runs(1) }, () => {
    const b = newBox();
    const t = (iso: string) => Date.parse(iso) / 1000;
    // odd: no creation time in its XML; gone: virsh cannot read its XML at all.
    const env = { STUB_SNAPSHOTS: `odd=,gone=${t('2026-11-17T20:00:00Z')},day1-working=${t('2026-11-17T18:00:00Z')},pre-test=${t('2026-11-16T09:00:00Z')}`, STUB_DUMPXML_FAIL: 'gone' };
    writeFileSync(path.join(b.dir, 'approved.txt'), 'odd\ngone\n');
    const [list, apply] = sanitize(b, [
      { args: ['snapshots'], env },
      { args: ['snapshots', '--approved', posix(path.join(b.dir, 'approved.txt')), '--apply'], env },
    ]);
    for (const r of [list!, apply!]) {
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/e\) snapshots of meta-lister-vm: 4/);
      expect(r.out).toMatch(/\bodd\s+time unknown: can hold the owner's profile/);
      expect(r.out).toMatch(/\bgone\s+time unknown: can hold the owner's profile/);
      expect(r.out).not.toMatch(/1970-01-01/);
      expect(r.out).not.toMatch(/\b(odd|gone)\s+\S+\s+before/);
      expect(r.out).toMatch(/day1-working\s+2026-11-17T18:00:00Z\s+after 2026-11-17T16:59Z: can hold the owner's profile/);
      expect(r.out).toMatch(/pre-test\s+2026-11-16T09:00:00Z\s+before 2026-11-17T16:59Z/);
    }
    expect(list!.calls.filter((c) => /snapshot-(delete|create-as)/.test(c))).toEqual([]);
    const changes = apply!.calls.filter((c) => /snapshot-(delete|create-as)/.test(c));
    expect(changes).toHaveLength(3);
    expect(changes.slice(0, 2)).toEqual(['virsh snapshot-delete meta-lister-vm odd', 'virsh snapshot-delete meta-lister-vm gone']);
    expect(changes[2]).toMatch(NEW_SNAPSHOT);
    expect(apply!.out).toMatch(/day1-working: not approved, kept/);
  });

  it('cloud runs the existing revoke commands only with --apply; evidence refuses a folder with keys or cookies, naming files only', { timeout: runs(1) }, () => {
    const b = newBox();
    const ev = path.join(b.dir, 'evidence');
    mkdirSync(ev);
    writeFileSync(path.join(ev, 'result.json'), '{"status":"VERIFIED","listing":"testmarket"}\n');
    const [dry, apply, clean, noDevice] = sanitize(b, [
      { args: ['cloud', '--account', OWNER, '--device', 'dev-0001'] },
      { args: ['cloud', '--account', OWNER, '--device', 'dev-0001', '--apply'] },
      { args: ['evidence', '--check', posix(ev)] },
      { args: ['cloud', '--account', OWNER] },
    ]);
    expect(dry!.status, dry!.out).toBe(0);
    expect(dry!.calls).toEqual([]);
    expect(dry!.out).toContain(`disable-account --account ${OWNER}`);
    expect(apply!.status, apply!.out).toBe(0);
    // F5: the device revoke ends its enrollments and sign-in links first; then the account is disabled.
    expect(apply!.calls.filter((c) => c.startsWith('node '))).toEqual([
      expect.stringMatching(/^node .*ops\/tools\/meta-lister-admin\.mjs revoke-device --device dev-0001$/),
      expect.stringMatching(new RegExp(`^node .*ops/tools/meta-lister-admin\\.mjs disable-account --account ${OWNER}$`)),
    ]);
    expect(noDevice!.status, noDevice!.out).toBe(0);
    expect(noDevice!.out).toMatch(/cancel .*open sign-in/i);
    expect(noDevice!.out).toMatch(/ENROLLMENT_OPEN/);
    expect(noDevice!.out).not.toMatch(/revoke-device --device/);
    expect(apply!.out).toMatch(/Turn off the link/);
    expect(apply!.out).toContain('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
    expect(apply!.out).toMatch(/audit entries stay/i);
    expect(clean!.status, clean!.out).toBe(0);
    expect(clean!.out).toMatch(/PASS evidence/);

    writeFileSync(path.join(ev, 'cookies.txt'), `.facebook.com\tTRUE\t/\tc_user=${COOKIE}\n`);
    writeFileSync(path.join(ev, 'net.log'), 'up --auth-key=tskey-auth-kLeak123-abcdef\n');
    const [dirty] = sanitize(b, [{ args: ['evidence', '--check', posix(ev)] }]);
    expect(dirty!.status).toBe(1);
    expect(dirty!.out).toMatch(/FAIL evidence: .*cookies\.txt/);
    expect(dirty!.out).toMatch(/FAIL evidence: .*net\.log/);
    expect(dirty!.out).not.toMatch(/result\.json/);
    expect(leaked(dirty!.out)).toEqual([]);
    expect(dirty!.out).not.toContain('tskey-auth-kLeak123');
    expect(dirty!.out).toMatch(/names, photos and message text need a person to look/);
  });

  it('evidence reads every code in a file: a real pairing code before many examples still fails it', { timeout: runs(1) }, () => {
    // Under pipefail, `grep -o ... | grep -vq` gives the first grep's SIGPIPE (141) when grep -q stops at the real code
    // while the examples after it are still being written, so the file was let through.
    const b = newBox();
    const code = 'QRST-UVWX-YZ23';
    const examples = 'type the code, for example ABCD-EFGH-JKLM or XXXX-XXXX-XXXX\n'.repeat(60_000);
    const dirty = path.join(b.dir, 'evidence-dirty');
    const clean = path.join(b.dir, 'evidence-clean');
    mkdirSync(dirty);
    mkdirSync(clean);
    writeFileSync(path.join(dirty, 'pairing.log'), `pairing code ${code}\n${examples}`);
    writeFileSync(path.join(clean, 'pairing.log'), examples);
    const [d, c] = sanitize(b, [{ args: ['evidence', '--check', posix(dirty)] }, { args: ['evidence', '--check', posix(clean)] }]);
    expect(d!.status, d!.out).toBe(1);
    expect(d!.out).toMatch(/FAIL evidence: .*pairing\.log/);
    expect(d!.out).not.toContain(code);
    expect(c!.status, c!.out).toBe(0);
    expect(c!.out).toMatch(/PASS evidence: no key, token, cookie, code or browser database in 1 files/);
  });

  it('after box --apply the privacy check passes; check fails while the owner profile, a screenshot or a journal row of the owner is still there', { timeout: runs(3) }, () => {
    const b = newBox();
    ownerBox(b);
    put(b, `${EVIDENCE}/job_o1-a1-created.png`, SHOT_TEXT);
    journal(b, [...SETTLED, ...OTHERS]);
    const others = rowsOf(b).filter((r) => r.account_id !== OWNER);
    expect(others).toHaveLength(2);
    writeFileSync(path.join(b.dir, 'accounts.txt'), 'acc-sales-1 PENDING_ENROLLMENT\n');
    const accounts = posix(path.join(b.dir, 'accounts.txt'));
    const later = { STUB_SNAPSHOTS: `clean-1=${Math.floor(Date.now() / 1000) + 3600}` };
    const check = ['check', '--on', 'vm', '--accounts', accounts, '--sanitized-at'];
    const input = `${OWNER}\n`;
    // A worker started between the count and the delete puts a row of the owner back in flight: the delete counts
    // again inside its own transaction and refuses, changing nothing.
    const race = path.join(b.dir, 'race.cjs');
    writeFileSync(race, `const { DatabaseSync } = require('node:sqlite');\nconst db = new DatabaseSync(process.argv[2]);\ndb.exec("UPDATE attempts SET state = 'MAYBE_SENT' WHERE job_id = 'job_o1'");\ndb.close();\n`);
    // The session 98 positive control: before d) the gate must fail, naming the owner's profile.
    const [before, raced] = sanitize(b, [
      { args: [...check, '2026-11-20T10:00:00Z'], env: later, input },
      { args: ['box', '--apply', '--evidence-copied'], env: { STUB_JOURNAL_RACE: posix(race) }, input },
    ]);
    expect(before!.status).toBe(1);
    expect(before!.out).toMatch(/FAIL facebook-data: acc-owner \(facebook\.com in Cookies, facebook\.com in Login Data\)/);
    expect(before!.out).toMatch(/FAIL screenshots: 1 file left/);
    expect(before!.out).toMatch(/FAIL worker-journal: /);
    expect(before!.out).toMatch(/check privacy \(vm\): FAIL/);
    expect(raced!.status, raced!.out).toBe(2);
    expect(raced!.out).toMatch(/refused: the journal changed/);
    expect(raced!.calls.filter((c) => CHANGES.test(c))).toEqual([]);
    for (const r of [before!, raced!]) {
      expect(leaked(r.out)).toEqual([]);
      expect(r.out).not.toMatch(ROW_CONTENT);
    }
    expect(has(b, `${PROFILES}/${OWNER}/Default/Cookies`)).toBe(true);
    expect(has(b, `${EVIDENCE}/job_o1-a1-created.png`)).toBe(true);
    expect(rowsOf(b).filter((r) => r.state !== 'FINAL').map((r) => r.job_id)).toEqual(['job_o1', 'job_x1']);
    // The worker settles and reports that row again.
    const j = new Journal(path.join(b.fs, DATA, 'journal.db'));
    j.finalize('job_o1', 1, { outcome: 'VERIFIED' });
    j.markReported('job_o1', 1);
    j.close();
    // The binary journal file names the id; the box step leaves it to journalctl and the check reads the journal
    // through journalctl only (F3).
    put(b, 'var/log/journal/0123abcd/system.journal', Buffer.from(`LPKSHHRH\0${OWNER}\0`));
    const [box, again] = sanitize(b, [
      { args: ['box', '--apply', '--evidence-copied'], input },
      { args: ['box', '--apply', '--evidence-copied'], input },
    ]);
    expect(box!.status, box!.out).toBe(0);
    expect(box!.out).toMatch(/journal: 7 rows of the account deleted/);
    expect(again!.status, again!.out).toBe(0);
    expect(again!.out).toMatch(/journal: 0 rows of the account deleted/);
    for (const r of [box!, again!]) expect(r.out).not.toMatch(ROW_CONTENT);
    // Only the owner's rows went, and their bytes with them; the other account's rows are as they were.
    expect(rowsOf(b)).toEqual(others);
    const left = journalText(b);
    for (const w of [OWNER, ...ROW_WORDS]) expect(left).not.toContain(w);
    expect(left).toContain('acc-other');
    expect(readdirSync(path.join(b.fs, EVIDENCE))).toEqual([]);
    const at = /sanitized at (\S+)/.exec(box!.out)![1]!;
    const [after] = sanitize(b, [{ args: [...check, at], env: later, input }]);
    expect(after!.status, after!.out).toBe(0);
    expect(after!.out).toMatch(/PASS screenshots: /);
    expect(after!.out).toMatch(/PASS worker-journal: /);
    expect(after!.out).toMatch(/check privacy \(vm\): PASS/);
  });
});
