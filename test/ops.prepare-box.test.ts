import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { bashPath, posix, quote, root, runs, SPAWN_LIMIT } from './ops.net-stubs.js';

/**
 * STUB tests of ops/host/prepare-box.sh (task fab-1-box-prep). The script runs in Git Bash from a copy of the ops tree
 * in a temp folder, where every script it calls is a stub that logs its call, and with stub tools on PATH (systemctl,
 * virsh, journalctl, pgrep, flock, id). META_LISTER_TEST_FS_ROOT puts every box path under the temp folder. Nothing
 * touches the G10, its VM, the tailnet or the cloud. Every result is STUB, not a host run.
 */

const EXT_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
const KEY = 'tskey-auth-kStubPrep1-abcdefghijklmnop';
const CODE = 'QRST-UVWX-YZ23';
const BOX = 'pilotdealer-1';
const DEALERSHIP = 'dealer-pilotdealer';
const SANITIZED_AT = '2026-11-20T10:00:00Z';
const SANITIZED_EPOCH = Date.parse(SANITIZED_AT) / 1000;

const LOG = String.raw`{ printf '%s' "${'$'}{0##*/}"; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$STUB_LOG"`;

/** The scripts prepare-box.sh calls, as stubs. Each logs `ops/<path> <args>`; none ever writes a key or a code. */
const SUB_SCRIPTS = ['host/setup-host.sh', 'host/create-vm.sh', 'host/check-network.sh', 'host/record-host.sh', 'vm/install-worker.sh', 'vm/pair-worker.sh', 'net/enroll-host.sh', 'net/enroll-vm.sh', 'net/set-worker-cloud-url.sh'];
const subStub = (rel: string) => {
  const head = `#!/usr/bin/env bash\n{ printf '%s' 'ops/${rel}'; for a in "$@"; do printf ' %s' "$a"; done; printf '\\n'; } >>"$STUB_LOG"\n`;
  if (rel.startsWith('net/enroll-')) {
    // The key comes on standard input; the stub records only whether it looked right.
    return `${head}IFS= read -r key || true\ncase "$key" in tskey-auth-kStub*) echo 'enroll key=ok' >>"$STUB_LOG" ;; '') echo 'enroll key=none' >>"$STUB_LOG" ;; *) echo 'enroll key=bad' >>"$STUB_LOG"; exit 1 ;; esac\n`;
  }
  if (rel === 'vm/pair-worker.sh') {
    // Asks for the code like the real one, then writes identity.json for the dealership the code was made for.
    return `${head}read -r -p 'Pairing code: ' code || true
case "$code" in ????-????-????) echo 'pair code=ok' >>"$STUB_LOG" ;; *) echo 'pair code=bad' >>"$STUB_LOG"; exit 1 ;; esac
if [ -n "$STUB_LEAK_CODE" ]; then mkdir -p "$META_LISTER_TEST_FS_ROOT/etc/meta-lister"; printf 'code=%s\\n' "$code" >"$META_LISTER_TEST_FS_ROOT/etc/meta-lister/leak.conf"; fi
d="$META_LISTER_TEST_FS_ROOT/var/lib/meta-lister-worker"; mkdir -p "$d"
printf '{\\n  "device_id": "dev-0001",\\n  "tenant_id": "t1",\\n  "dealership_id": "%s",\\n  "private_key_pem": "-----BEGIN PRIVATE KEY-----\\\\nMIIstub\\\\n-----END PRIVATE KEY-----"\\n}\\n' "\${STUB_PAIRED_DEALERSHIP:-${DEALERSHIP}}" >"$d/identity.json"
`;
  }
  // STUB_SETUP_RC: the exit code the stub setup-host.sh gives (3: done, but reboot into the new kernel first).
  if (rel === 'host/setup-host.sh') return `${head}exit "\${STUB_SETUP_RC:-0}"\n`;
  return `${head}${rel === 'host/check-network.sh' ? "echo 'USB Ethernet: none'\n" : ''}exit 0\n`;
};

const TOOL_STUBS: Record<string, string> = {
  systemctl: `case "$*" in
  'is-active meta-lister-worker.service' | 'is-active --quiet meta-lister-worker.service') [ "\${STUB_WORKER:-inactive}" = active ] && { echo active; exit 0; }; echo inactive; exit 3 ;;
  *) echo "stub systemctl: unexpected call: $*" >&2; exit 64 ;;
esac`,
  // STUB_VIRSH_FAIL: virsh cannot reach libvirt (no permission, or not the host), as `virsh` without sudo does.
  virsh: `snaps="\${STUB_SNAPSHOTS:-}"
[ -n "\${STUB_VIRSH_FAIL:-}" ] && { echo 'error: failed to connect to the hypervisor' >&2; exit 1; }
case "$1" in
  snapshot-list) [ "$2" = meta-lister-vm ] || exit 64; for s in \${snaps//,/ }; do echo "\${s%%=*}"; done; echo ;;
  snapshot-dumpxml) for s in \${snaps//,/ }; do if [ "\${s%%=*}" = "$3" ]; then printf '<domainsnapshot>\\n  <name>%s</name>\\n  <creationTime>%s</creationTime>\\n</domainsnapshot>\\n' "$3" "\${s#*=}"; exit 0; fi; done; echo "error: snapshot not found: $3" >&2; exit 1 ;;
  *) echo "stub virsh: unexpected call: $*" >&2; exit 64 ;;
esac`,
  // STUB_JOURNAL_FAIL: journalctl cannot open the journal.
  journalctl: `[ -n "\${STUB_JOURNAL_FAIL:-}" ] && { echo 'Failed to open journal' >&2; exit 1; }
[ -f "$STUB_STATE/journal" ] && cat "$STUB_STATE/journal"; exit 0`,
  // xz: reads only a stub file whose first line is STUBXZ (anything else is not a valid archive, as the real tool says).
  xz: `f="\${!#}"; [ "$(head -n 1 "$f")" = STUBXZ ] || { echo 'xz: File format not recognized' >&2; exit 1; }; tail -n +2 "$f"`,
  pgrep: `[ -s "$STUB_STATE/pgrep" ] && { cat "$STUB_STATE/pgrep"; exit 0; }; exit 1`,
  // STUB_UID: run as another user than root (sudo left out).
  id: `if [ "$1" = -u ]; then echo "\${STUB_UID:-0}"; else echo "uid=\${STUB_UID:-0}"; fi`,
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
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-prep-'));
  scratch.push(dir);
  const fs = path.join(dir, 'fs');
  const ops = path.join(dir, 'release', 'ops');
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  const tmp = path.join(dir, 'tmp');
  for (const d of [fs, bin, state, tmp, path.join(ops, 'lib'), path.join(ops, 'host'), path.join(ops, 'vm'), path.join(ops, 'net')]) mkdirSync(d, { recursive: true });
  copyFileSync(path.join(root, 'ops', 'lib', 'common.sh'), path.join(ops, 'lib', 'common.sh'));
  copyFileSync(path.join(root, 'ops', 'host', 'prepare-box.sh'), path.join(ops, 'host', 'prepare-box.sh'));
  for (const rel of SUB_SCRIPTS) writeFileSync(path.join(ops, rel), subStub(rel), { mode: 0o755 });
  for (const [name, body] of Object.entries(TOOL_STUBS)) writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${LOG}\n${body}\n`, { mode: 0o755 });
  const log = path.join(state, 'calls.log');
  writeFileSync(log, '');
  return { dir, fs, ops, bin, state, log, tmp };
}

interface Run {
  status: number;
  out: string;
  calls: string[];
}

/**
 * Several runs of prepare-box.sh in one Git Bash start (each start is slow on this PC). `hide` names tools that must not
 * be found at all: every system folder on PATH that holds one (Ubuntu's /usr/bin has a real journalctl) is replaced by a
 * folder of links to everything else in it, and the run stops before any case if a hidden tool is still found.
 */
function prep(b: Box, cases: { args: string[]; env?: Record<string, string>; input?: string }[], hide: string[] = []): Run[] {
  const script = posix(path.join(b.ops, 'host', 'prepare-box.sh'));
  const lines = [
    `export STUB_LOG=${quote(posix(b.log))} STUB_STATE=${quote(posix(b.state))} META_LISTER_TEST_FS_ROOT=${quote(posix(b.fs))} TMPDIR=${quote(posix(b.tmp))} TMP=${quote(posix(b.tmp))} TEMP=${quote(posix(b.tmp))}`,
    `export PATH="$(cd ${quote(posix(b.bin))} && pwd -P):/usr/bin:/bin"`,
  ];
  if (hide.length > 0) {
    const names = hide.map(quote).join(' ');
    lines.push(
      `hidden_path="\${PATH%%:*}"; n=0`,
      `for d in /usr/bin /bin; do has=""; for t in ${names}; do [ -e "$d/$t" ] && has=1; done`,
      `  if [ -z "$has" ]; then hidden_path="$hidden_path:$d"; continue; fi`,
      `  n=$((n + 1)); m=${quote(posix(b.dir))}/hidden-path-$n; mkdir -p "$m"`,
      `  for f in "$d"/*; do t="\${f##*/}"; case " ${hide.join(' ')} " in *" $t "*) continue ;; esac; ln -s "$f" "$m/$t"; done`,
      `  hidden_path="$hidden_path:$m"; done`,
      `export PATH="$hidden_path"`,
      `for t in ${names}; do if command -v "$t" >/dev/null 2>&1; then echo "hide: $t is still on PATH at $(command -v "$t")"; exit 70; fi; done`,
    );
  }
  lines.push(`cd ${quote(posix(b.dir))}`);
  cases.forEach((c, i) => {
    const input = path.join(b.dir, `input-${i}`);
    writeFileSync(input, c.input ?? '');
    lines.push(`printf 'stub-case ${i}\\n' >>"$STUB_LOG"`);
    const envs = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`).join(' ');
    lines.push(`rc=0; ${envs} bash ${quote(script)} ${c.args.map(quote).join(' ')} <${quote(posix(input))} 2>&1 || rc=$?; printf '\\n@@case ${i} rc=%s\\n' "$rc"`);
  });
  const file = path.join(b.dir, `cases-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  let r = spawnSync(bashPath(), ['-c', `. ${quote(posix(file))}`], { cwd: root, encoding: 'utf8', timeout: SPAWN_LIMIT });
  // Windows STATUS_DLL_INIT_FAILED: bash.exe did not start at all, so nothing ran; start it again (at most twice).
  for (let i = 0; i < 2 && r.status === 0xc0000142 && readFileSync(b.log, 'utf8') === ''; i++) r = spawnSync(bashPath(), ['-c', `. ${quote(posix(file))}`], { cwd: root, encoding: 'utf8', timeout: SPAWN_LIMIT });
  const log = readFileSync(b.log, 'utf8').split('\n').filter((l) => l !== '');
  const results: Run[] = [];
  let rest = r.stdout ?? '';
  for (let i = 0; i < cases.length; i++) {
    const m = new RegExp(`\\n@@case ${i} rc=(\\d+)\\n`).exec(rest);
    if (!m) throw new Error(`case ${i} did not finish (status ${r.status}): ${rest.slice(-3000)}\n${(r.stderr ?? '').slice(-2000)}`);
    const start = log.indexOf(`stub-case ${i}`);
    const end = log.indexOf(`stub-case ${i + 1}`);
    results.push({ status: Number(m[1]), out: rest.slice(0, m.index), calls: log.slice(start + 1, end === -1 ? undefined : end) });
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
const PROFILES = 'var/lib/meta-lister-worker/profiles';
const LOCKS = 'var/lib/meta-lister-profile-locks';
const anchorName = (account: string) => `${createHash('sha256').update(`/var/lib/meta-lister-worker/profiles/${account}`).digest('hex')}.lock`;
/** The worker's screenshots (src/worker/main.ts saves them here) and its attempt journal (src/worker/journal.ts). */
const SHOTS = 'var/lib/meta-lister-worker/evidence';
const JOURNAL = 'var/lib/meta-lister-worker/journal.db';
/** A journal file whose rows name only an account that stays (its bytes are what the check reads, never its rows). */
const CLEAN_JOURNAL = Buffer.from('SQLite format 3\0\x10\0{"account_id":"acc-sales-1","kind":"CREATE_LISTING"}\0', 'latin1');

/** A profile Chromium opened but nobody signed in to: files exist, with no Facebook or extension data. */
function cleanProfile(b: Box, account: string): void {
  put(b, `${PROFILES}/${account}/Default/Preferences`, '{"profile":{"name":"Person 1"},"account_info":[]}');
  put(b, `${PROFILES}/${account}/Default/Cookies`, Buffer.from('SQLite format 3\0 CREATE TABLE cookies(host_key TEXT)'));
  put(b, `${PROFILES}/${account}/Default/Local Storage/leveldb/000003.log`, '');
  put(b, `${LOCKS}/${anchorName(account)}`, '');
}

/** Every file under dir with its size, mtime and content hash: proof that a run wrote nothing. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const full = path.join(d, e);
      const st = statSync(full);
      if (st.isDirectory()) {
        out[`${full}/`] = String(st.mtimeMs);
        walk(full);
      } else out[full] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}

/** A gzipped ustar archive of the given files, in order, as GNU tar reads it (a release tarball without a build). */
function tarGz(files: [string, string][]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, body] of files) {
    const data = Buffer.from(body);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const SECRET_TEXT = /tskey-|PRIVATE KEY|private_key|password|passwd|token|secret|cookie|BEGIN [A-Z ]*KEY|\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b/i;
const scriptCalls = (calls: string[]) => calls.filter((c) => c.startsWith('ops/'));

describe('prepare-box.sh (STUB: no real host, VM, tailnet or cloud)', () => {
  it('host mode only sequences the existing host scripts, in order, with the key on standard input', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'keys.pub'), 'ssh-ed25519 AAAAC3NzaStub owner@pc\n');
    const [r] = prep(b, [{ args: ['host', '--box', BOX, '--ssh-key-file', posix(path.join(b.dir, 'keys.pub')), '--grow-root'], input: `${KEY}\n` }]);
    expect(r!.status, r!.out).toBe(0);
    expect(scriptCalls(r!.calls)).toEqual([
      'ops/host/setup-host.sh --grow-root',
      `ops/host/create-vm.sh --ssh-key-file ${posix(path.join(b.dir, 'keys.pub'))}`,
      `ops/net/enroll-host.sh --hostname dreidas-${BOX}-host --auth-key-stdin`,
      'ops/host/check-network.sh',
      'ops/host/record-host.sh',
    ]);
    expect(r!.calls).toContain('enroll key=ok');
    expect(r!.out).not.toContain(KEY);
    expect(r!.out).toContain('USB Ethernet: none');
    // The key never reaches a file.
    for (const content of Object.keys(tree(b.dir)).filter((f) => !f.endsWith('/') && !/input-\d/.test(f))) {
      expect(readFileSync(content, 'utf8')).not.toContain(KEY);
    }
  });

  it('host mode stops after setup-host.sh when it asks for a reboot (new kernel), and stops on a failure', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'keys.pub'), 'ssh-ed25519 AAAAC3NzaStub owner@pc\n');
    const args = ['host', '--box', BOX, '--ssh-key-file', posix(path.join(b.dir, 'keys.pub'))];
    const [reboot, failed] = prep(b, [
      { args, env: { STUB_SETUP_RC: '3' }, input: `${KEY}\n` },
      { args, env: { STUB_SETUP_RC: '1' }, input: `${KEY}\n` },
    ]);
    // Reboot first: no VM, tailnet identity or network report from the old kernel. Exit 3, not a failure.
    expect(reboot!.status, reboot!.out).toBe(3);
    expect(scriptCalls(reboot!.calls)).toEqual(['ops/host/setup-host.sh']);
    expect(reboot!.out).toContain('prepare-box v2, host of box');
    expect(reboot!.out).toContain('reboot the host now (sudo reboot), then run the same prepare-box.sh host command again');
    expect(reboot!.out).toContain('PASS secrets: nothing reusable holds a key or code');
    expect(reboot!.out).not.toContain(KEY);
    expect(failed!.status, failed!.out).toBe(1);
    expect(scriptCalls(failed!.calls)).toEqual(['ops/host/setup-host.sh']);
    expect(failed!.out).toContain('setup-host.sh failed');
    expect(failed!.out).not.toContain('reboot the host now');
  });

  it('vm mode installs, enrolls, pairs (code typed at the prompt), switches to the tailnet and checks the dealership', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'meta-lister-platform-0.1.0-abc1234.tar.gz'), 'not really a tarball');
    const release = posix(path.join(b.dir, 'meta-lister-platform-0.1.0-abc1234.tar.gz'));
    const tailnet = 'https://cloudhost.tail-stub.invalid:9444';
    const args = ['vm', '--box', BOX, '--release', release, '--cloud', 'http://192.168.1.50:8080', '--tailnet-url', tailnet, '--dealership', DEALERSHIP];
    const [ok, wrongDealer] = prep(b, [
      { args, input: `${KEY}\n${CODE}\n` },
      // Second run on the same box: already paired, so no code is asked; the identity names another dealership.
      { args: [...args.slice(0, -1), 'dealer-other'], input: '\n' },
    ]);
    expect(ok!.status, ok!.out).toBe(0);
    expect(scriptCalls(ok!.calls)).toEqual([
      `ops/vm/install-worker.sh ${release}`,
      `ops/net/enroll-vm.sh --hostname dreidas-${BOX}-vm --auth-key-stdin`,
      `ops/vm/pair-worker.sh --cloud http://192.168.1.50:8080 --name dreidas-${BOX}-vm`,
      `ops/net/set-worker-cloud-url.sh tailnet --url ${tailnet}`,
      'ops/net/set-worker-cloud-url.sh status',
    ]);
    expect(ok!.calls).toContain('enroll key=ok');
    expect(ok!.calls).toContain('pair code=ok');
    expect(ok!.out).toContain(`dealership ${DEALERSHIP}: matches`);
    expect(ok!.out).not.toContain(KEY);
    expect(ok!.out).not.toContain(CODE);

    expect(wrongDealer!.status).toBe(1);
    expect(scriptCalls(wrongDealer!.calls)).not.toContain(`ops/vm/pair-worker.sh --cloud http://192.168.1.50:8080 --name dreidas-${BOX}-vm`);
    expect(wrongDealer!.out).toContain('already paired');
    expect(wrongDealer!.out).toMatch(/paired to dealership dealer-pilotdealer, not dealer-other/);
  });

  it('refuses a pairing code or tailnet key on the command line or in the environment, before any step runs', { timeout: runs(1) }, () => {
    const b = newBox();
    const base = ['vm', '--box', BOX, '--release', 'x.tar.gz', '--cloud', 'http://c:8080', '--tailnet-url', 'https://g:9444', '--dealership', DEALERSHIP];
    const results = prep(b, [
      { args: [...base, '--code', CODE] },
      { args: [...base, '--auth-key-file', '/tmp/key'] },
      { args: ['host', '--box', BOX, '--ssh-key-file', KEY] },
      { args: ['manifest', '--box', BOX, '--preparer', CODE.replace(/-/g, '')] },
      { args: base, env: { TS_AUTHKEY: KEY } },
      { args: base, env: { META_LISTER_PAIRING_CODE: CODE } },
    ]);
    for (const r of results) {
      expect(r.status, r.out).toBe(2);
      expect(r.out).toMatch(/refused/);
      expect(scriptCalls(r.calls)).toEqual([]);
      expect(r.out).not.toContain(KEY);
      expect(r.out).not.toContain(CODE);
    }
  });

  it('refuses when a tailnet key or pairing code is stored in the image or the repo, naming only the file', { timeout: runs(1) }, () => {
    const b = newBox();
    // The documented examples are not codes.
    writeFileSync(path.join(b.ops, 'vm', 'example.txt'), 'type the code, for example ABCD-EFGH-JKLM or XXXX-XXXX-XXXX\n');
    const clean = prep(b, [{ args: ['--check', 'secrets'] }])[0]!;
    expect(clean.status, clean.out).toBe(0);
    expect(clean.out).toContain('PASS secrets');

    put(b, 'var/lib/libvirt/meta-lister/meta-lister-vm/user-data', `#cloud-config\nruncmd:\n  - tailscale up --auth-key=${KEY}\n`);
    writeFileSync(path.join(b.ops, 'vm', 'notes.txt'), `pair with ${CODE}\n`);
    put(b, 'root/.bash_history', `sudo bash pair-worker.sh --code ${CODE}\n`);
    writeFileSync(path.join(b.dir, 'keys.pub'), 'ssh-ed25519 AAAAC3NzaStub owner@pc\n');
    const [check, host] = prep(b, [{ args: ['--check', 'secrets'] }, { args: ['host', '--box', BOX, '--ssh-key-file', posix(path.join(b.dir, 'keys.pub'))], input: `${KEY}\n` }]);
    for (const r of [check!, host!]) {
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/FAIL secrets: .*user-data/);
      expect(r.out).toMatch(/FAIL secrets: .*notes\.txt/);
      expect(r.out).toMatch(/FAIL secrets: .*\.bash_history/);
      expect(r.out).not.toContain(KEY);
      expect(r.out).not.toContain(CODE);
    }
    expect(scriptCalls(host!.calls)).toEqual([]);
  });

  it('reads the whole release tarball: a key or code early in a big archive still fails the scan, a clean one passes', { timeout: runs(1) }, () => {
    // Under pipefail, `tar ... | grep -q` gives tar's SIGPIPE (141) when grep stops at its first match while tar still
    // writes, so the `if` read a found key as "none" (seen in Git Bash 5 runs of 5). Each archive here goes on well past
    // a pipe's buffer after the secret.
    const b = newBox();
    const filler = 'ops/zz-filler.txt';
    const examples = 'for example ABCD-EFGH-JKLM or XXXX-XXXX-XXXX\n'.repeat(60_000);
    const tarballs = {
      key: tarGz([['ops/net/notes.txt', `up --auth-key=${KEY}\n`], [filler, 'filler line\n'.repeat(100_000)]]),
      code: tarGz([['ops/vm/notes.txt', `pair with ${CODE}\n`], ['ops/vm/examples.txt', examples]]),
      clean: tarGz([['ops/vm/examples.txt', examples], [filler, 'filler line\n'.repeat(100_000)]]),
    };
    // A name relative to the box folder the runs start in: GNU tar takes `C:/...` for a remote `host:path` archive.
    const release = (name: string) => `meta-lister-platform-0.1.0-${name}.tar.gz`;
    for (const [name, data] of Object.entries(tarballs)) writeFileSync(path.join(b.dir, release(name)), data);
    const [key, code, clean] = prep(b, ['key', 'code', 'clean'].map((name) => ({ args: ['--check', 'secrets', '--release', release(name)] })));
    for (const [r, name] of [[key!, 'key'], [code!, 'code']] as const) {
      expect(r.status, `${name}: ${r.out}`).toBe(1);
      expect(r.out, name).toContain(`FAIL secrets: ${release(name)} (the release tarball)`);
      expect(r.out, name).not.toContain(KEY);
      expect(r.out, name).not.toContain(CODE);
    }
    expect(clean!.status, clean!.out).toBe(0);
    expect(clean!.out).toContain('PASS secrets');
    expect(clean!.out).not.toMatch(/could not read the release tarball/);
  });

  it('stops when a step stores the pairing code on the box (the final secret scan)', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'meta-lister-platform-0.1.0-abc1234.tar.gz'), 'stub');
    const release = posix(path.join(b.dir, 'meta-lister-platform-0.1.0-abc1234.tar.gz'));
    const [r] = prep(b, [
      {
        args: ['vm', '--box', BOX, '--release', release, '--cloud', 'http://c:8080', '--tailnet-url', 'https://g:9444', '--dealership', DEALERSHIP],
        env: { STUB_LEAK_CODE: '1' },
        input: `${KEY}\n${CODE}\n`,
      },
    ]);
    expect(r!.status).not.toBe(0);
    expect(r!.out).toMatch(/FAIL secrets: .*leak\.conf/);
    expect(r!.out).not.toContain(CODE);
  });

  it('the real repo (ops and docs) holds no tailnet key or pairing code', { timeout: runs(1) }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-prep-repo-'));
    scratch.push(dir);
    const r = spawnSync(bashPath(), [posix(path.join(root, 'ops', 'host', 'prepare-box.sh')), '--check', 'secrets'], {
      cwd: root,
      encoding: 'utf8',
      timeout: SPAWN_LIMIT,
      env: { ...process.env, META_LISTER_TEST_FS_ROOT: posix(dir) },
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('PASS secrets');
  });

  it('--check profiles passes on a clean box and fails on an extra or a signed-in profile, writing nothing and printing no contents', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'accounts.txt'), '# Pilot Dealer staff\nacc-sales-1 PENDING_ENROLLMENT\nacc-sales-2 PENDING_ENROLLMENT\n');
    const accounts = ['--accounts', posix(path.join(b.dir, 'accounts.txt'))];
    cleanProfile(b, 'acc-sales-1');
    const before1 = tree(b.dir);
    const [clean] = prep(b, [{ args: ['--check', 'profiles', ...accounts] }]);
    expect(clean!.status, clean!.out).toBe(0);
    expect(clean!.out).toMatch(/PASS profile acc-sales-1/);
    expect(clean!.out).toMatch(/PASS profile acc-sales-2: no profile yet/);
    expect(clean!.out).toMatch(/check profiles: PASS/);

    cleanProfile(b, 'acc-owner');
    put(b, `${PROFILES}/acc-sales-1/Default/Network/Cookies`, Buffer.from('SQLite format 3\0.facebook.com c_user STUBCOOKIEVALUE123'));
    // The sign-in can sit only in SQLite's side files, in History, or in compacted (compressed) LevelDB files whose
    // text does not show: each still counts (F6; real Chromium file names, UNVERIFIED on a real profile until session 98).
    cleanProfile(b, 'acc-sales-2');
    put(b, `${PROFILES}/acc-sales-2/Default/Network/Cookies-journal`, Buffer.from('\0\0.facebook.com xs STUBCOOKIEVALUE123'));
    put(b, `${PROFILES}/acc-sales-2/Default/History`, Buffer.from('SQLite format 3\0https://www.facebook.com/marketplace/'));
    put(b, `${PROFILES}/acc-sales-2/Default/Local Storage/leveldb/000005.ldb`, Buffer.from([0x0a, 0x8f, 0x01, 0xf0, 0x3d, 0x5f, 0x68, 0x74, 0x74, 0x70]));
    const before = tree(b.dir);
    const [dirty, nonRoot, all] = prep(b, [
      { args: ['--check', 'profiles', ...accounts] },
      // Without sudo the worker's 0700 data folder cannot be read: the check refuses instead of skipping (F1).
      { args: ['--check', 'profiles', ...accounts], env: { STUB_UID: '1000' } },
      { args: ['--check', 'all'] },
    ]);
    expect(dirty!.status).toBe(1);
    expect(dirty!.out).toMatch(/FAIL profile acc-owner: not in the accounts list/);
    expect(dirty!.out).toMatch(/FAIL profile acc-sales-1: not clean \(facebook\.com in Cookies\)/);
    expect(dirty!.out).toMatch(/FAIL profile acc-sales-2: not clean \(facebook\.com in Cookies, facebook\.com in History, compacted site storage it cannot read as text\)/);
    expect(dirty!.out).toMatch(/check profiles: FAIL/);
    expect(dirty!.out).not.toContain('STUBCOOKIEVALUE123');
    expect(dirty!.out).not.toContain('c_user');
    expect(dirty!.out).not.toContain('marketplace');
    expect(nonRoot!.status).toBe(1);
    expect(nonRoot!.out).toMatch(/run this with sudo/);
    expect(nonRoot!.out).not.toMatch(/PASS|SKIP/);
    expect(all!.status).toBe(1);
    expect(all!.out).toMatch(/--check all.*--accounts/);
    // Read only: no file changed (the run's own case files and log aside).
    const strip = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([f]) => !/cases-|input-|calls\.log|[\\/]state[\\/]?$|[\\/]$/.test(f)));
    expect(strip(tree(b.dir))).toEqual(strip(before));
    expect(Object.keys(strip(before1)).length).toBeGreaterThan(0);
    expect(dirty!.calls.filter((c) => !/^(systemctl is-active|virsh snapshot-(list|dumpxml)|journalctl|pgrep|id)\b/.test(c))).toEqual([]);
  });

  it('--check profiles fails, never skips, where there is no worker data folder (not the VM)', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'accounts.txt'), 'acc-sales-1 PENDING_ENROLLMENT\n');
    const [r] = prep(b, [{ args: ['--check', 'profiles', '--accounts', posix(path.join(b.dir, 'accounts.txt'))] }]);
    expect(r!.status).toBe(1);
    expect(r!.out).toMatch(/FAIL profiles: no worker data folder here \(run this in the worker VM, with sudo\)/);
    expect(r!.out).not.toMatch(/SKIP|PASS/);
  });

  it('--check privacy fails on each leftover and passes on a clean box, in the VM and on the host, printing no contents', { timeout: runs(2) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'accounts.txt'), 'acc-sales-1 PENDING_ENROLLMENT\nacc-sales-2 PENDING_ENROLLMENT\n');
    const common = ['--accounts', posix(path.join(b.dir, 'accounts.txt')), '--sanitized-at', SANITIZED_AT];
    const on = { vm: ['--check', 'privacy', '--on', 'vm', ...common], host: ['--check', 'privacy', '--on', 'host', ...common] };
    // The removed account's id is typed when asked (standard input), never on the command line: sudo logs the
    // command line to the journal and auth.log, where the check would then find it (F2).
    const ID = 'acc-owner\n';
    const after = `clean-1=${SANITIZED_EPOCH + 60}`;
    cleanProfile(b, 'acc-sales-1');
    put(b, 'etc/systemd/system/meta-lister-worker.service.d/10-headed.conf', '[Service]\nEnvironment=META_LISTER_WORKER_HEADED=1\n');
    put(b, 'var/log/syslog', 'worker started\n');
    // The binary journal files are read through journalctl only, never grepped (F3): this one names the id.
    put(b, 'var/log/journal/0123abcd/system.journal', Buffer.from('LPKSHHRH\0\0\0acc-owner\0\0'));
    // What d) leaves in the worker's data folder: an empty screenshot folder (an empty file holds no picture) and the
    // worker's journal with the rows of the accounts that stay.
    put(b, `${SHOTS}/job_y1-a1-empty.png`, '');
    put(b, JOURNAL, CLEAN_JOURNAL);
    const runOne = (where: 'vm' | 'host', env: Record<string, string> = {}, input = ID) => prep(b, [{ args: on[where], env: { STUB_SNAPSHOTS: after, ...env }, input }])[0]!;

    const [vm, host] = prep(b, [
      { args: on.vm, env: { STUB_SNAPSHOTS: after }, input: ID },
      { args: on.host, env: { STUB_SNAPSHOTS: after }, input: ID },
    ]);
    expect(vm!.status, vm!.out).toBe(0);
    for (const item of ['profiles', 'facebook-data', 'extension-storage', 'anchors', 'config', 'logs', 'screenshots', 'worker-journal']) expect(vm!.out).toMatch(new RegExp(`PASS ${item}`));
    expect(vm!.out).toMatch(/PASS screenshots: none left/);
    expect(vm!.out).toMatch(/PASS worker-journal: no row names a removed account/);
    expect(vm!.out).toMatch(/NOT HERE snapshots: checked on the G10 host \(--on host\)/);
    expect(vm!.out).toMatch(/check privacy \(vm\): PASS/);
    expect(vm!.calls).toContain('journalctl --no-pager -o export');
    expect(host!.status, host!.out).toBe(0);
    for (const item of ['snapshots', 'config', 'logs']) expect(host!.out).toMatch(new RegExp(`PASS ${item}`));
    expect(host!.out).toMatch(/NOT HERE profiles, facebook-data, extension-storage, anchors, screenshots, worker-journal: checked in the worker VM \(--on vm\)/);
    expect(host!.out).not.toMatch(/PASS (profiles|facebook-data|extension-storage|anchors|screenshots|worker-journal)/);
    expect(host!.out).toMatch(/check privacy \(host\): PASS/);
    expect(host!.calls).toContain('virsh snapshot-list meta-lister-vm --name');

    const T = SANITIZED_EPOCH;
    const cases: { name: string; where: 'vm' | 'host'; make: () => void; undo: () => void; expected: RegExp; env?: Record<string, string>; input?: string }[] = [
      {
        name: 'signed-in profile (the owner profile still there)',
        where: 'vm',
        make: () => cleanProfile(b, 'acc-owner'),
        undo: () => rmSync(path.join(b.fs, PROFILES, 'acc-owner'), { recursive: true }),
        expected: /FAIL profiles: .*acc-owner.*not a listed clean profile/,
      },
      {
        name: 'Facebook cookie file',
        where: 'vm',
        make: () => put(b, `${PROFILES}/acc-sales-1/Default/Cookies`, Buffer.from('SQLite format 3\0.facebook.com xs STUBCOOKIEVALUE123')),
        undo: () => cleanProfile(b, 'acc-sales-1'),
        expected: /FAIL facebook-data: acc-sales-1 \(facebook\.com in Cookies\)/,
      },
      {
        name: 'Facebook cookie only in the SQLite write-ahead file (F6)',
        where: 'vm',
        make: () => put(b, `${PROFILES}/acc-sales-1/Default/Network/Cookies-wal`, Buffer.from('\0\0.facebook.com xs STUBCOOKIEVALUE123')),
        undo: () => rmSync(path.join(b.fs, PROFILES, 'acc-sales-1', 'Default', 'Network'), { recursive: true }),
        expected: /FAIL facebook-data: acc-sales-1 \(facebook\.com in Cookies\)/,
      },
      {
        name: 'compacted LevelDB site storage (F6)',
        where: 'vm',
        make: () => put(b, `${PROFILES}/acc-sales-1/Default/Local Storage/leveldb/000007.ldb`, Buffer.from([0x0a, 0x8f, 0x01, 0xf0, 0x3d, 0x5f])),
        undo: () => rmSync(path.join(b.fs, PROFILES, 'acc-sales-1', 'Default', 'Local Storage', 'leveldb', '000007.ldb')),
        expected: /FAIL facebook-data: acc-sales-1 \(compacted site storage it cannot read as text\)/,
      },
      {
        name: 'extension activation storage',
        where: 'vm',
        make: () => put(b, `${PROFILES}/acc-sales-1/Default/Local Extension Settings/${EXT_ID}/000003.log`, 'licence STUBLICENCE999 activated'),
        undo: () => rmSync(path.join(b.fs, PROFILES, 'acc-sales-1', 'Default', 'Local Extension Settings'), { recursive: true }),
        expected: /FAIL extension-storage: acc-sales-1/,
      },
      {
        name: 'snapshot older than the sanitize',
        where: 'host',
        make: () => undefined,
        undo: () => undefined,
        env: { STUB_SNAPSHOTS: `day1-working=${T - 86400},${after}` },
        expected: /FAIL snapshots: day1-working was taken before the sanitize/,
      },
      {
        name: 'snapshot whose time cannot be read',
        where: 'host',
        make: () => undefined,
        undo: () => undefined,
        env: { STUB_SNAPSHOTS: `odd=,${after}` },
        expected: /FAIL snapshots: odd: could not read when it was taken/,
      },
      {
        name: 'virsh cannot list the snapshots (no sudo, or not the host)',
        where: 'host',
        make: () => undefined,
        undo: () => undefined,
        env: { STUB_VIRSH_FAIL: '1' },
        expected: /FAIL snapshots: could not list the snapshots of meta-lister-vm/,
      },
      {
        name: 'config naming the removed account (VM)',
        where: 'vm',
        make: () => put(b, 'etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf', '[Service]\nEnvironment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=acc-owner\n'),
        undo: () => rmSync(path.join(b.fs, 'etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf')),
        expected: /FAIL config: .*20-pilot-facebook\.conf names a removed account/,
      },
      {
        name: 'config naming the removed account (host)',
        where: 'host',
        make: () => put(b, 'etc/meta-lister/pilot.env', 'META_LISTER_PILOT_FACEBOOK_ACCOUNT=acc-owner\n'),
        undo: () => rmSync(path.join(b.fs, 'etc/meta-lister'), { recursive: true }),
        expected: /FAIL config: .*pilot\.env names a removed account/,
      },
      {
        name: 'log naming the removed account',
        where: 'vm',
        make: () => put(b, 'var/log/syslog', 'worker: job for account acc-owner done\n'),
        undo: () => put(b, 'var/log/syslog', 'worker started\n'),
        expected: /FAIL logs: .*syslog names a removed account/,
      },
      {
        name: 'log naming a removed handle typed after the id',
        where: 'vm',
        make: () => put(b, 'var/log/syslog', 'worker: listing by Owner Handle posted\n'),
        undo: () => put(b, 'var/log/syslog', 'worker started\n'),
        input: 'acc-owner\nOwner Handle\n\n',
        expected: /FAIL logs: .*syslog names a removed account/,
      },
      {
        name: 'gzip-rotated log naming the removed account (read, not skipped)',
        where: 'host',
        make: () => put(b, 'var/log/syslog.2.gz', gzipSync(Buffer.from('worker: job for account acc-owner done\n'))),
        undo: () => rmSync(path.join(b.fs, 'var/log/syslog.2.gz')),
        expected: /FAIL logs: .*syslog\.2\.gz names a removed account/,
      },
      {
        name: 'log compressed in a format the check cannot read',
        where: 'vm',
        make: () => put(b, 'var/log/syslog.3.xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])),
        undo: () => rmSync(path.join(b.fs, 'var/log/syslog.3.xz')),
        expected: /FAIL logs: could not read .*syslog\.3\.xz/,
      },
      {
        name: 'xz-rotated log naming the removed account (read with xz)',
        where: 'vm',
        make: () => put(b, 'var/log/apt/eipp.log.xz', 'STUBXZ\nworker: job for account acc-owner done\n'),
        undo: () => rmSync(path.join(b.fs, 'var/log/apt'), { recursive: true }),
        expected: /FAIL logs: .*eipp\.log\.xz names a removed account/,
      },
      {
        name: 'zstd-rotated log with zstd not installed (still unread)',
        where: 'vm',
        make: () => put(b, 'var/log/syslog.4.zst', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])),
        undo: () => rmSync(path.join(b.fs, 'var/log/syslog.4.zst')),
        expected: /FAIL logs: could not read .*syslog\.4\.zst/,
      },
      {
        name: 'journal that cannot be read',
        where: 'host',
        make: () => undefined,
        undo: () => undefined,
        env: { STUB_JOURNAL_FAIL: '1' },
        expected: /FAIL logs: could not read the journal \(run this with sudo\)/,
      },
      {
        name: 'leftover anchor of the removed profile',
        where: 'vm',
        make: () => put(b, `${LOCKS}/${anchorName('acc-owner')}`, ''),
        undo: () => rmSync(path.join(b.fs, LOCKS, anchorName('acc-owner'))),
        expected: /FAIL anchors: 1 anchor belongs to no listed account/,
      },
      {
        name: 'one screenshot left in the worker data folder (count only)',
        where: 'vm',
        make: () => put(b, `${SHOTS}/job_x1-a1-created.png`, 'PNG stub pixels SCREENSHOTSECRET'),
        undo: () => rmSync(path.join(b.fs, SHOTS, 'job_x1-a1-created.png')),
        expected: /FAIL screenshots: 1 file left in \/var\/lib\/meta-lister-worker\/evidence/,
      },
      {
        name: 'screenshots left in a folder under the evidence folder',
        where: 'vm',
        make: () => {
          put(b, `${SHOTS}/old/job_x2-a1-filled.png`, 'PNG stub pixels SCREENSHOTSECRET');
          put(b, `${SHOTS}/old/job_x2-a1-created.png`, 'PNG stub pixels SCREENSHOTSECRET');
        },
        undo: () => rmSync(path.join(b.fs, SHOTS, 'old'), { recursive: true }),
        expected: /FAIL screenshots: 2 files left in \/var\/lib\/meta-lister-worker\/evidence/,
      },
      {
        name: 'worker journal row naming the removed account',
        where: 'vm',
        make: () => put(b, JOURNAL, Buffer.from('SQLite format 3\0\x10\0{"account_id":"acc-owner","kind":"CREATE_LISTING","payload":{"listing":{"title":"Owner stub sedan"}}}\0', 'latin1')),
        undo: () => put(b, JOURNAL, CLEAN_JOURNAL),
        expected: /FAIL worker-journal: \/var\/lib\/meta-lister-worker\/journal\.db still holds rows naming a removed account/,
      },
      {
        name: 'worker journal row naming the removed account only in its write-ahead file',
        where: 'vm',
        make: () => put(b, `${JOURNAL}-wal`, Buffer.from('\x37\x7f\x06\x82\0\0{"account_id":"acc-owner"}\0', 'latin1')),
        undo: () => rmSync(path.join(b.fs, `${JOURNAL}-wal`)),
        expected: /FAIL worker-journal: \/var\/lib\/meta-lister-worker\/journal\.db still holds rows naming a removed account/,
      },
      {
        name: 'worker journal that cannot be read (a folder where its rollback file goes)',
        where: 'vm',
        make: () => mkdirSync(path.join(b.fs, `${JOURNAL}-journal`)),
        undo: () => rmSync(path.join(b.fs, `${JOURNAL}-journal`), { recursive: true }),
        expected: /FAIL worker-journal: could not read \/var\/lib\/meta-lister-worker\/journal\.db/,
      },
    ];
    for (const c of cases) {
      c.make();
      const r = runOne(c.where, c.env, c.input);
      c.undo();
      expect(r.status, `${c.name}: ${r.out}`).toBe(1);
      expect(r.out, c.name).toMatch(c.expected);
      expect(r.out, c.name).toMatch(new RegExp(`check privacy \\(${c.where}\\): FAIL`));
      for (const content of ['STUBCOOKIEVALUE123', 'STUBLICENCE999', 'job for account', 'META_LISTER_PILOT_FACEBOOK_ACCOUNT=', 'Owner Handle', 'SCREENSHOTSECRET', 'job_x1-a1', 'job_x2-a1', 'Owner stub sedan']) expect(r.out, c.name).not.toContain(content);
    }
    // An xz log that does not name the account is read and passes (no logs FAIL).
    put(b, 'var/log/apt/eipp.log.xz', 'STUBXZ\nworker started\n');
    const cleanXz = runOne('vm');
    rmSync(path.join(b.fs, 'var/log/apt'), { recursive: true });
    expect(cleanXz.status, cleanXz.out).toBe(0);
    expect(cleanXz.out).toMatch(/PASS logs/);
    // The journal is checked through journalctl, every field (count only).
    writeFileSync(path.join(b.state, 'journal'), '_CMDLINE=node worker sign-in for acc-owner finished\n');
    const journal = runOne('vm');
    expect(journal.status).toBe(1);
    expect(journal.out).toMatch(/FAIL logs: the journal names a removed account \(1 line\)/);
    expect(journal.out).not.toContain('sign-in for');
    expect(journal.calls).toContain('journalctl --no-pager -o export');
  });

  it('--check privacy names a listed account that is not PENDING_ENROLLMENT even when it is not the last line, never exiting silently', { timeout: runs(1) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'accounts.txt'), 'acc-sales-1 READY\nacc-sales-2 PENDING_ENROLLMENT\n');
    const common = ['--accounts', posix(path.join(b.dir, 'accounts.txt')), '--sanitized-at', SANITIZED_AT];
    cleanProfile(b, 'acc-sales-1');
    cleanProfile(b, 'acc-sales-2');
    const [r] = prep(b, [{ args: ['--check', 'privacy', '--on', 'vm', ...common], env: { STUB_SNAPSHOTS: `clean-1=${SANITIZED_EPOCH + 60}` }, input: 'acc-owner\n' }]);
    expect(r!.out).toMatch(/FAIL profiles: .*acc-sales-1 is listed as READY, not PENDING_ENROLLMENT/);
    expect(r!.out).toMatch(/check privacy \(vm\): FAIL/);
    expect(r!.status, r!.out).toBe(1);
  });

  it('--check privacy refuses the id on the command line and fails, never passes, when it cannot read what it checks', { timeout: runs(2) }, () => {
    const b = newBox();
    writeFileSync(path.join(b.dir, 'accounts.txt'), 'acc-sales-1 PENDING_ENROLLMENT\n');
    const common = ['--accounts', posix(path.join(b.dir, 'accounts.txt')), '--sanitized-at', SANITIZED_AT];
    const vm = ['--check', 'privacy', '--on', 'vm', ...common];
    const host = ['--check', 'privacy', '--on', 'host', ...common];
    const ID = 'acc-owner\n';
    const [noSudo, onCmdLine, onCmdLineEq, oldStdinFlag, noPlace, badPlace, noId, badId, noDataFolder] = prep(b, [
      { args: vm, env: { STUB_UID: '1000' }, input: ID },
      { args: ['--check', 'privacy', '--removed-account', 'acc-owner', '--on', 'vm', ...common] },
      { args: ['--check', 'privacy', '--removed-account=acc-owner', '--on', 'host', ...common] },
      { args: [...vm, '--removed-names-stdin'], input: ID },
      { args: ['--check', 'privacy', ...common], input: ID },
      { args: ['--check', 'privacy', '--on', 'desk', ...common], input: ID },
      { args: vm, input: '' },
      { args: vm, input: 'not an id!\n' },
      // A fresh box: no worker data folder, so this is not the VM (or sudo was left out).
      { args: vm, input: ID },
    ]);
    expect(noSudo!.status).toBe(1);
    expect(noSudo!.out).toMatch(/run this with sudo/);
    for (const r of [onCmdLine!, onCmdLineEq!]) {
      expect(r.status, r.out).toBe(2);
      expect(r.out).toMatch(/refused/);
      expect(r.out).toMatch(/type it when asked/);
      expect(r.out).not.toContain('acc-owner');
    }
    expect(oldStdinFlag!.status).toBe(1);
    expect(oldStdinFlag!.out).toMatch(/unknown option: --removed-names-stdin/);
    for (const r of [noPlace!, badPlace!]) {
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(/--on vm .*--on host/);
    }
    expect(noId!.status).toBe(1);
    expect(noId!.out).toMatch(/type the removed account's id when asked/);
    expect(badId!.status).toBe(1);
    expect(badId!.out).toMatch(/the first line is the removed account's id/);
    expect(noDataFolder!.status).toBe(1);
    expect(noDataFolder!.out).toMatch(/FAIL profiles, facebook-data, extension-storage, screenshots, worker-journal: no worker data folder here/);
    expect(noDataFolder!.out).toMatch(/check privacy \(vm\): FAIL/);
    for (const r of [noSudo!, onCmdLine!, onCmdLineEq!, oldStdinFlag!, noPlace!, badPlace!, noId!, badId!, noDataFolder!]) expect(r.out).not.toMatch(/: PASS/);

    // No virsh or journalctl at all: the host items fail rather than pass on nothing read. Not in the stub folder and
    // not in the system folders either (a Linux runner has a real journalctl in /usr/bin); prep stops if one is found.
    rmSync(path.join(b.bin, 'virsh'));
    rmSync(path.join(b.bin, 'journalctl'));
    const [bare] = prep(b, [{ args: host, input: ID }], ['virsh', 'journalctl']);
    expect(bare!.status).toBe(1);
    expect(bare!.out).toMatch(/FAIL snapshots: no virsh here/);
    expect(bare!.out).toMatch(/FAIL logs: no journalctl here/);
    expect(bare!.out).toMatch(/check privacy \(host\): FAIL/);
  });

  it('writes and prints a manifest with ids and versions only', { timeout: runs(1) }, () => {
    const b = newBox();
    put(
      b,
      'opt/meta-lister-platform/current/RELEASE.json',
      `{\n  "format": 1,\n  "name": "meta-lister-platform-0.2.0-abc1234",\n  "version": "0.2.0",\n  "git_sha": "abc1234",\n  "protocol_version": 3,\n  "extension": {\n    "build": "store",\n    "id": "${EXT_ID}",\n    "version": "1.3.0",\n    "tree_sha256": "dd3b39d197e4e8639198902844cfe6db2d3c969e89658ff924da350236e99a18",\n    "source_tree_sha256": "${'1'.repeat(64)}"\n  }\n}\n`,
    );
    put(
      b,
      'var/lib/meta-lister-worker/identity.json',
      '{\n  "device_id": "dev-0001",\n  "tenant_id": "t1",\n  "dealership_id": "dealer-pilotdealer",\n  "cloud_url": "https://cloudhost.tail-stub.invalid:9444",\n  "private_key_pem": "-----BEGIN PRIVATE KEY-----\\nMIIstubPRIVATE\\n-----END PRIVATE KEY-----"\n}\n',
    );
    const out = posix(path.join(b.dir, 'manifest.txt'));
    const [r] = prep(b, [{ args: ['manifest', '--box', BOX, '--preparer', 'Founder A', '--out', out] }]);
    expect(r!.status, r!.out).toBe(0);
    const text = readFileSync(path.join(b.dir, 'manifest.txt'), 'utf8');
    for (const line of [
      'release: meta-lister-platform-0.2.0-abc1234',
      'release version: 0.2.0',
      'extension tree sha256: dd3b39d197e4e8639198902844cfe6db2d3c969e89658ff924da350236e99a18',
      'worker version: 0.2.0',
      `tailnet device: dreidas-${BOX}-vm (host: dreidas-${BOX}-host)`,
      'device id: dev-0001',
      'dealership id: dealer-pilotdealer',
      'preparer: Founder A',
    ]) {
      expect(text).toContain(line);
      expect(r!.out).toContain(line);
    }
    expect(text).toMatch(/^date: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m);
    expect(text).not.toMatch(SECRET_TEXT);
    expect(text).not.toContain('MIIstub');
    expect(text).not.toContain('1111111111');
  });

  it('plan prints the whole sequence and changes nothing', { timeout: runs(1) }, () => {
    const b = newBox();
    const before = tree(b.fs);
    const [r] = prep(b, [{ args: ['plan'] }]);
    expect(r!.status, r!.out).toBe(0);
    expect(r!.out).toMatch(/setup-host\.sh[\s\S]*create-vm\.sh[\s\S]*enroll-host\.sh[\s\S]*install-worker\.sh[\s\S]*enroll-vm\.sh[\s\S]*pair-worker\.sh[\s\S]*set-worker-cloud-url\.sh[\s\S]*manifest[\s\S]*privacy-sanitize\.sh/);
    expect(scriptCalls(r!.calls)).toEqual([]);
    expect(tree(b.fs)).toEqual(before);
  });
});

describe('box prep documents (fab-1-box-prep)', () => {
  const doc = readFileSync(path.join(root, 'docs/ops/BOX_PREP.md'), 'utf8');
  const yaml = readFileSync(path.join(root, 'ops/host/netplan-usb-ethernet.yaml'), 'utf8');

  it('BOX_PREP.md has the checklist, the manifest, the on-site steps, D23, the privacy gate and sign-off', () => {
    for (const heading of ['## 2. Checklist', '## 3. Shipping manifest', "## 5. On site: the owner's team with the box", '## 6. Physical security for an unencrypted box (D23)', '## 7. Shipping privacy gate (S11)', '## 8. Owner sign-off']) {
      expect(doc).toContain(heading);
    }
    expect(doc).toMatch(/SHIP READY/);
    expect(doc).toMatch(/BIOS/);
    expect(doc).toMatch(/auto-login/i);
    expect(doc).toMatch(/Machines page/);
    expect(doc).toMatch(/revoke-device/);
    expect(doc).toMatch(/TPM2[\s\S]*not applied/);
    for (const step of ['a)', 'b)', 'c)', 'd)', 'e)', 'f)', 'g)']) expect(doc).toContain(`| ${step} |`);
    // The gate's box steps run with sudo; the id is typed when asked, never on the command line (F1, F2).
    for (const step of ['d)', 'f)', 'g)']) expect(doc.split('\n').find((l) => l.startsWith(`| ${step} |`))).toMatch(/sudo bash/);
    expect(doc.split('\n').find((l) => l.startsWith('| g) |'))).toMatch(/--on vm[\s\S]*--on host/);
    expect(doc).not.toMatch(/--removed-account|--removed-names-stdin/);
  });

  it('SHIP READY covers the whole milestone: each further item NOT RUN, with where it is proven', () => {
    // Lines 9 to 13 are the milestone's further items (F4); line 14 is the owner's sign-off.
    const rows = doc.split('\n').filter((l) => /^\| (9|1[0-3]) \|/.test(l));
    const items: [RegExp, RegExp][] = [
      [/Store publishing/, /OWNER_LIVE_TEST\.md/],
      [/restart/i, /G10_DAY1_RUNBOOK\.md/],
      [/external network/i, /G10_OFFSITE\.md/],
      [/remote maintenance/i, /G10_OFFSITE\.md/],
      [/on-site onboarding/i, /DEALERSHIP_ONBOARDING\.md/],
    ];
    expect(rows).toHaveLength(items.length);
    items.forEach(([what, where], i) => {
      expect(rows[i]).toMatch(what);
      expect(rows[i]).toMatch(where);
    });
    expect(doc).toMatch(/SHIP READY[^\n]*lines 1 to 14/);
    expect(doc.split('\n').find((l) => l.startsWith('| 14 |'))).toMatch(/Sign-off/);
    expect(doc).toMatch(/Checklist lines 1-14 ticked; privacy gate g\) PASS --on vm and --on host/);
    // The session 98 positive control: g) before d) must FAIL on the owner's profile (F6).
    expect(doc).toMatch(/positive control[\s\S]*before d\)[\s\S]*FAIL/i);
  });

  it('section 7 says what stays on the box and why, and settles the journal by a read before d)', () => {
    const s7 = doc.slice(doc.indexOf('## 7. Shipping privacy gate'), doc.indexOf('## 8. Owner sign-off'));
    const row = (step: string) => s7.split('\n').find((l) => l.startsWith(`| ${step} |`)) ?? '';
    // d) removes the screenshots and the account's journal rows, only after the copy-off of a) (R1, ADDENDUM).
    expect(row('d)')).toMatch(/sudo bash privacy-sanitize\.sh box --apply --evidence-copied/);
    expect(row('d)')).toMatch(/screenshots[^|]*names and sizes, never their content/);
    expect(row('d)')).toMatch(/journal rows[^|]*final[^|]*reported/);
    expect(row('d)')).toMatch(/refuses[^|]*changes nothing/);
    // e) marks a snapshot whose time cannot be read as able to hold the owner's profile (R3).
    expect(row('e)')).toMatch(/time cannot be read/);
    // g) in the VM covers the screenshots and the worker's journal.
    expect(row('g)')).toMatch(/--on vm[^|]*screenshots[^|]*worker's journal/);
    // Before d): a read-only count; an open or UNKNOWN row is settled through the read (VERIFY_OPERATION), never by a
    // retry or a success set by hand (R2).
    expect(s7).toMatch(/\*\*Settle the account's journal rows first[^\n]*NOT RUN/);
    expect(s7).toMatch(/read-only count/);
    expect(s7).toMatch(/Check what happened[^.]*VERIFY_OPERATION/);
    expect(s7).toMatch(/never retry a job/i);
    expect(s7).toMatch(/never mark one done by hand/i);
    // What the journal really holds (ADDENDUM), and what stays on the box.
    expect(s7).toMatch(/\*\*What stays on the box, and why\.\*\*/);
    for (const held of ['expected_handle', 'listing', 'read-back', 'reply']) expect(s7).toContain(held);
    expect(s7).not.toMatch(/ids and states/);
    expect(s7).toMatch(/`identity\.json`[^.]*device credential[^.]*never printed/);
    expect(s7).toMatch(/`identity\.json\.old`[\s\S]*RESCUE\.md/);
    expect(s7).toMatch(/No change to the journal's schema/);
  });

  it('every checklist line and the live steps are NOT RUN; the adapters are cited', () => {
    const rows = doc.split('\n').filter((l) => /^\| \d+ \|/.test(l));
    expect(rows.length).toBe(14);
    for (const row of rows) expect(row).toMatch(/NOT RUN \|$/);
    for (const chip of ['RTL8153', 'RTL8156', 'AX88179']) expect(doc).toContain(chip);
    expect(doc).toContain('https://github.com/torvalds/linux/blob/v6.8/drivers/net/usb/r8152.c');
    expect(doc).toContain('https://github.com/torvalds/linux/blob/v6.8/drivers/net/usb/ax88179_178a.c');
    expect(doc).toMatch(/git\.launchpad\.net\/~ubuntu-kernel\/ubuntu\/\+source\/linux\/\+git\/noble/);
    expect(doc).not.toMatch(/\bLIVE\b/);
  });

  it('every doc the box scripts cite exists', () => {
    for (const s of ['prepare-box.sh', 'privacy-sanitize.sh', 'check-network.sh']) {
      const text = readFileSync(path.join(root, 'ops', 'host', s), 'utf8');
      const cited = [...text.matchAll(/docs\/[A-Za-z0-9_./-]+\.md/g)].map(([d]) => d);
      expect(cited.length, `${s} cites a doc`).toBeGreaterThan(0);
      for (const d of cited) expect(existsSync(path.join(root, d)), `${s} cites ${d}`).toBe(true);
    }
  });

  it('the netplan file matches the adapter by driver and puts the cable before Wi-Fi', () => {
    expect(yaml).toMatch(/match:\s*\n(\s*#.*\n)*\s*driver: \[r8152, ax88179_178a, cdc_ncm, cdc_ether\]/);
    expect(yaml).toMatch(/route-metric: 100/);
    expect(yaml).toMatch(/optional: true/);
    expect(yaml).not.toMatch(/driver: \[[^\]]*r8169/);
  });
});
