import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireProfileLock } from '../src/infrastructure/runtime/profile_lock.js';
import { peerUidFromInstance, validateTrust } from '../src/ops/profile-anchor.js';
import { generateEd25519, signB64 } from '../src/shared/crypto.js';
import { profileGrantText } from '../src/shared/signing.js';
import { anchorFileName, requirePrivilegedOrSkip, sudo } from './helpers/lock-root.js';

/**
 * Root-side lock-anchor provisioning (src/ops/profile-anchor.ts), run as root through passwordless sudo exactly as the
 * socket service runs it: `serve <instance>` with one request line on stdin. Linux with sudo only (the G10 VM, GitHub's
 * runners); DREIDAS_REQUIRE_PRIVILEGED_TESTS=1 turns a skip into a failure. The socket units themselves are exercised
 * under systemd in test/e2e.profile-anchor.test.ts.
 */

const onLinux = process.platform === 'linux';
const privileged = onLinux && requirePrivilegedOrSkip();
const HELPER = path.resolve('src/ops/profile-anchor.ts');
const ME = onLinux ? userInfo().username : '';
const MY_UID = onLinux ? process.getuid!() : -1;
const PEER = `7-${process.pid}-${MY_UID}`;
const IDS = { tenant_id: 'ten_anchortest', dealership_id: 'dlr_anchortest', device_id: 'dev_anchortest' };

interface Setup {
  lockRoot: string;
  trustDir: string;
  trustFile: string;
  work: string;
  profiles: string;
  identity: string;
  cloud: { privateKeyPem: string; publicKeyPem: string };
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function envFor(s: Setup, overrides: Partial<Record<string, string>> = {}): string[] {
  const env = {
    META_LISTER_ANCHOR_LOCK_ROOT: s.lockRoot,
    META_LISTER_ANCHOR_PROFILES_DIR: s.profiles,
    META_LISTER_ANCHOR_TRUST_FILE: s.trustFile,
    META_LISTER_ANCHOR_WORKER_USER: ME,
    ...overrides,
  };
  return Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

/** The helper as root, the way the socket unit starts it (stdin/stdout are the connection). */
function asRoot(s: Setup, args: string[], input = '', overrides: Partial<Record<string, string>> = {}): Run {
  const r = spawnSync('sudo', ['-n', 'env', ...envFor(s, overrides), process.execPath, '--import', 'tsx', HELPER, ...args], {
    input,
    encoding: 'utf8',
    cwd: process.cwd(),
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function asRootAsync(s: Setup, args: string[], input: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn('sudo', ['-n', 'env', ...envFor(s), process.execPath, '--import', 'tsx', HELPER, ...args], { cwd: process.cwd() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const answer = (run: Run): any => JSON.parse(run.stdout.trim().split('\n').pop()!);
const grantFor = (s: Setup, accountId: string, ids = IDS, key = s.cloud.privateKeyPem) => signB64(key, profileGrantText({ ...ids, account_id: accountId }));
const provisionLine = (s: Setup, accountId: string, grant = grantFor(s, accountId)) => `${JSON.stringify({ v: 1, op: 'provision', account_id: accountId, grant })}\n`;
const serve = (s: Setup, line: string, peer = PEER, overrides: Partial<Record<string, string>> = {}) => asRoot(s, ['serve', peer], line, overrides);
const anchorOf = (s: Setup, accountId: string) => path.join(s.lockRoot, anchorFileName(path.join(s.profiles, accountId)));
const identityOf = (st: { dev: number; ino: number; mtimeMs: number; ctimeMs: number }) => `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;

function makeSetup(): Setup {
  const tag = randomBytes(6).toString('hex');
  const lockRoot = `/run/mlpa-locks-${tag}`;
  const trustDir = `/run/mlpa-trust-${tag}`;
  sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', lockRoot, trustDir);
  const work = mkdtempSync(path.join(tmpdir(), 'meta-lister-anchor-'));
  const profiles = path.join(work, 'profiles');
  mkdirSync(profiles, { mode: 0o700 });
  const cloud = generateEd25519();
  const identity = path.join(work, 'identity.json');
  writeFileSync(
    identity,
    JSON.stringify({ ...IDS, cloud_url: 'http://127.0.0.1:1', private_key_pem: 'TEST', public_key_pem: 'TEST', cloud_signing_public_key_pem: cloud.publicKeyPem, protocol_version: 1, paired_at: 'x' }),
    { mode: 0o600 },
  );
  const s: Setup = { lockRoot, trustDir, trustFile: path.join(trustDir, 'device-trust.json'), work, profiles, identity, cloud };
  const pinned = asRoot(s, ['pin-trust', '--identity', identity]);
  if (pinned.status !== 0) throw new Error(`pin-trust failed: ${pinned.stderr}${pinned.stdout}`);
  return s;
}

function removeSetup(s: Setup): void {
  sudo('rm', '-rf', '--one-file-system', s.lockRoot, s.trustDir);
  rmSync(s.work, { recursive: true, force: true });
}

/** sha256 over every name, type, size and content below `dir`: a profile that is "unchanged" must hash the same. */
function treeHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = lstatSync(full);
      hash.update(`${path.relative(dir, full)}|${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f'}|${st.size}|${st.mtimeMs}\n`);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) hash.update(readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

describe('profile-anchor pure parts (any platform)', () => {
  it('takes the peer uid only from the systemd instance name "<n>-<pid>-<uid>"', () => {
    expect(peerUidFromInstance('0-1234-997')).toBe(997);
    for (const bad of [undefined, '', '0-1234', '0-1234-x', '0-unknown', '../0-1-2', '0-1-2-3']) expect(peerUidFromInstance(bad)).toBeUndefined();
  });

  it('keeps only the trust fields and refuses ids that are not ids or keys that are not Ed25519', () => {
    const key = generateEd25519().publicKeyPem;
    expect(validateTrust({ ...IDS, cloud_signing_public_key_pem: key, private_key_pem: 'SECRET' }, 'x')).toEqual({ version: 1, ...IDS, cloud_signing_public_key_pem: key });
    expect(() => validateTrust({ ...IDS, device_id: '../etc', cloud_signing_public_key_pem: key }, 'x')).toThrow(/device_id/);
    expect(() => validateTrust({ ...IDS, cloud_signing_public_key_pem: 'nope' }, 'x')).toThrow(/public key/);
  });
});

describe.runIf(privileged)('root-side lock-anchor provisioning (real root via sudo)', () => {
  let s: Setup;
  beforeEach(() => {
    s = makeSetup();
  });
  afterEach(() => removeSetup(s));

  it('creates the root-owned 0644 anchor named after the canonical profile path, and the lock code accepts it', async () => {
    const run = serve(s, provisionLine(s, 'acc_new1'));
    expect(run.status, run.stderr).toBe(0);
    const profile = path.join(s.profiles, 'acc_new1');
    expect(answer(run)).toEqual({ v: 1, ok: true, op: 'provision', result: 'CREATED', anchor: anchorOf(s, 'acc_new1'), profile });
    expect(run.stderr).toContain(`peer_uid=${MY_UID} CREATED`);
    const st = lstatSync(anchorOf(s, 'acc_new1'));
    expect(st.isFile()).toBe(true);
    expect([st.uid, st.gid, st.mode & 0o7777, st.nlink]).toEqual([0, 0, 0o644, 1]);
    expect(readFileSync(anchorOf(s, 'acc_new1'), 'utf8')).toBe(`meta-lister profile lock anchor v1\nprofile ${profile}\n`);
    expect(readdirSync(s.lockRoot)).toEqual([anchorFileName(profile)]); // no temporary file left behind
    // Enrollment creates the profile next; the worker's kernel lock then takes and confirms this anchor.
    mkdirSync(profile, { mode: 0o700 });
    const lock = await acquireProfileLock(profile, { anchorRoot: s.lockRoot, timeoutMs: 5_000 });
    try {
      expect(lock.verifyOwnership()).toEqual({ ok: true });
      expect(lock.identity.anchorPath).toBe(anchorOf(s, 'acc_new1'));
    } finally {
      await lock.release();
    }
  });

  it('is idempotent: a second request (an interrupted enrollment run again) keeps the same anchor untouched', () => {
    expect(answer(serve(s, provisionLine(s, 'acc_again'))).result).toBe('CREATED');
    const before = identityOf(statSync(anchorOf(s, 'acc_again')));
    const again = serve(s, provisionLine(s, 'acc_again'));
    expect(answer(again)).toMatchObject({ ok: true, result: 'EXISTS' });
    expect(identityOf(statSync(anchorOf(s, 'acc_again')))).toBe(before);
  });

  it('never replaces or modifies an anchor that is held, even under many simultaneous requests', async () => {
    const profile = path.join(s.profiles, 'acc_held');
    expect(answer(serve(s, provisionLine(s, 'acc_held'))).result).toBe('CREATED');
    mkdirSync(profile, { mode: 0o700 });
    const lock = await acquireProfileLock(profile, { anchorRoot: s.lockRoot, timeoutMs: 5_000 });
    try {
      const before = identityOf(statSync(anchorOf(s, 'acc_held')));
      const content = readFileSync(anchorOf(s, 'acc_held'), 'utf8');
      const runs = await Promise.all(Array.from({ length: 10 }, () => asRootAsync(s, ['serve', PEER], provisionLine(s, 'acc_held'))));
      expect(runs.map((r) => answer(r).result)).toEqual(Array(10).fill('EXISTS'));
      expect(identityOf(statSync(anchorOf(s, 'acc_held')))).toBe(before);
      expect(readFileSync(anchorOf(s, 'acc_held'), 'utf8')).toBe(content);
      expect(lock.verifyOwnership()).toEqual({ ok: true }); // still the very inode the lock holds
    } finally {
      await lock.release();
    }
  });

  it('simultaneous enrollments of a new account create exactly one anchor', async () => {
    const runs = await Promise.all(Array.from({ length: 12 }, () => asRootAsync(s, ['serve', PEER], provisionLine(s, 'acc_race'))));
    const results = runs.map((r) => answer(r).result).sort();
    expect(results.filter((r) => r === 'CREATED')).toHaveLength(1);
    expect(results.filter((r) => r === 'EXISTS')).toHaveLength(11);
    expect(readdirSync(s.lockRoot)).toEqual([anchorFileName(path.join(s.profiles, 'acc_race'))]);
  });

  it('loses the race cleanly: another request links the anchor first, exactly between the check and link()', () => {
    // Deterministic, unlike starting many processes: the hook plants a root-owned anchor right before this copy links.
    const profile = path.join(s.profiles, 'acc_racer');
    const anchor = anchorOf(s, 'acc_racer');
    const script = path.join(s.work, 'race.mjs');
    writeFileSync(
      script,
      [
        `import { execFileSync } from 'node:child_process';`,
        `import { readdirSync, statSync } from 'node:fs';`,
        `const { ensureAnchor } = await import(${JSON.stringify(pathToFileURL(HELPER).href)});`,
        `let planted;`,
        `const r = ensureAnchor(${JSON.stringify(s.lockRoot)}, ${JSON.stringify(profile)}, { beforeLink: () => {`,
        `  execFileSync('install', ['-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', ${JSON.stringify(anchor)}]);`,
        `  planted = statSync(${JSON.stringify(anchor)}).ino;`,
        `} });`,
        `console.log(JSON.stringify({ result: r.result, planted, now: statSync(${JSON.stringify(anchor)}).ino, entries: readdirSync(${JSON.stringify(s.lockRoot)}) }));`,
      ].join('\n'),
    );
    const r = spawnSync('sudo', ['-n', process.execPath, '--import', 'tsx', script], { encoding: 'utf8', cwd: process.cwd() });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
    expect(out.result).toBe('EXISTS');
    expect(out.now).toBe(out.planted); // the winner's anchor, not replaced
    expect(out.entries).toEqual([path.basename(anchor)]); // no temporary file left behind
    expect(readFileSync(anchor, 'utf8')).toBe(''); // and not modified (the planted one was empty)
  });

  it('never quotes the identity file in an error (it holds the device private key)', () => {
    writeFileSync(s.identity, '{"private_key_pem": "SECRET-KEY-MATERIAL-XYZ", broken');
    const r = asRoot(s, ['pin-trust', '--identity', s.identity, '--replace']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not valid JSON');
    expect(`${r.stdout}${r.stderr}`).not.toContain('SECRET-KEY-MATERIAL-XYZ');
  });

  it('refuses without the cloud grant for exactly this device, dealership and account', () => {
    const other = generateEd25519();
    const cases: [string, string][] = [
      ['another account', grantFor(s, 'acc_victim')],
      ['another device', grantFor(s, 'acc_g', { ...IDS, device_id: 'dev_other' })],
      ['another dealership', grantFor(s, 'acc_g', { ...IDS, dealership_id: 'dlr_other' })],
      ['another key', grantFor(s, 'acc_g', IDS, other.privateKeyPem)],
      ['garbage', 'bm90IGEgc2lnbmF0dXJl'],
    ];
    for (const [why, grant] of cases) {
      const run = serve(s, provisionLine(s, 'acc_g', grant));
      expect(answer(run), why).toMatchObject({ ok: false, code: 'NOT_AUTHORIZED' });
      expect(run.status, why).toBe(1);
    }
    expect(answer(serve(s, `${JSON.stringify({ v: 1, op: 'provision', account_id: 'acc_g', grant: '' })}\n`))).toMatchObject({ code: 'NOT_AUTHORIZED' });
    expect(readdirSync(s.lockRoot)).toEqual([]);
  });

  it('serves only the worker user, as systemd identifies the peer', () => {
    for (const peer of ['7-1-0', '7-1-424242', '7-unknown', 'garbage']) {
      expect(answer(serve(s, provisionLine(s, 'acc_peer'), peer)), peer).toMatchObject({ ok: false, code: 'NOT_AUTHORIZED' });
    }
    expect(readdirSync(s.lockRoot)).toEqual([]);
  });

  it('accepts no path, no extra field and no malformed request', () => {
    const grant = grantFor(s, 'acc_x');
    const bad = [
      { v: 1, op: 'provision', account_id: '../../etc', grant },
      { v: 1, op: 'provision', account_id: 'acc_x/../../etc', grant },
      { v: 1, op: 'provision', account_id: 'acc_x', grant, profile: '/etc' },
      { v: 1, op: 'provision', account_id: 'acc_x', grant, anchor: '/etc/passwd' },
      { v: 2, op: 'provision', account_id: 'acc_x', grant },
      { v: 1, op: 'delete', account_id: 'acc_x', grant },
      [1, 2],
    ];
    for (const request of bad) {
      expect(answer(serve(s, `${JSON.stringify(request)}\n`)), JSON.stringify(request)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect(answer(serve(s, 'not json\n'))).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(answer(serve(s, `${'x'.repeat(9_000)}`))).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(answer(serve(s, ''))).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(readdirSync(s.lockRoot)).toEqual([]);
  });

  it('fails closed on an unsafe lock root: group-writable, not root-owned, symlinked, or under a writable directory', () => {
    const line = provisionLine(s, 'acc_lr');
    sudo('chmod', '0775', s.lockRoot);
    expect(answer(serve(s, line))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    sudo('chmod', '0755', s.lockRoot);
    sudo('chown', ME, s.lockRoot);
    expect(answer(serve(s, line))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    sudo('chown', 'root', s.lockRoot);
    const link = `${s.lockRoot}-link`;
    sudo('ln', '-s', s.lockRoot, link);
    try {
      expect(answer(serve(s, line, PEER, { META_LISTER_ANCHOR_LOCK_ROOT: link }))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    } finally {
      sudo('rm', '-f', link);
    }
    const inWorkerDir = path.join(s.work, 'root-owned-locks');
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', inWorkerDir);
    expect(answer(serve(s, line, PEER, { META_LISTER_ANCHOR_LOCK_ROOT: inWorkerDir }))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    sudo('rm', '-rf', inWorkerDir);
    expect(answer(serve(s, line, PEER, { META_LISTER_ANCHOR_LOCK_ROOT: `${s.lockRoot}-missing` }))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    expect(readdirSync(s.lockRoot)).toEqual([]);
  });

  it('refuses symlink attacks on the profile and the profiles folder, and creates nothing', () => {
    symlinkSync('/etc', path.join(s.profiles, 'acc_sym'));
    expect(answer(serve(s, provisionLine(s, 'acc_sym')))).toMatchObject({ ok: false, code: 'UNSAFE_PROFILE' });
    writeFileSync(path.join(s.profiles, 'acc_file'), 'not a profile');
    expect(answer(serve(s, provisionLine(s, 'acc_file')))).toMatchObject({ ok: false, code: 'UNSAFE_PROFILE' });
    // The whole profiles folder swapped for a symlink to the lock root.
    const real = `${s.profiles}-real`;
    spawnSync('mv', [s.profiles, real]);
    symlinkSync(s.lockRoot, s.profiles);
    expect(answer(serve(s, provisionLine(s, 'acc_pd')))).toMatchObject({ ok: false, code: 'UNSAFE_PROFILE' });
    expect(readdirSync(s.lockRoot)).toEqual([]);
  });

  it('leaves an unsafe existing anchor exactly as it is and refuses: symlink, FIFO, worker-owned, writable, directory', () => {
    const cases: [string, (anchor: string) => void][] = [
      ['symlink', (a) => sudo('ln', '-s', '/etc/passwd', a)],
      ['fifo', (a) => sudo('mkfifo', '-m', '0644', a)],
      ['worker-owned', (a) => sudo('install', '-m', '0644', '-o', ME, '/dev/null', a)],
      ['world-writable', (a) => sudo('install', '-m', '0666', '-o', 'root', '/dev/null', a)],
      ['directory', (a) => sudo('install', '-d', '-m', '0755', '-o', 'root', a)],
    ];
    for (const [why, plant] of cases) {
      const id = `acc_${why.replace(/-/g, '')}`;
      const anchor = anchorOf(s, id);
      plant(anchor);
      const before = lstatSync(anchor);
      const started = Date.now();
      const run = serve(s, provisionLine(s, id));
      expect(answer(run), why).toMatchObject({ ok: false, code: 'ANCHOR_UNSAFE' });
      expect(Date.now() - started, `${why}: must not hang`).toBeLessThan(20_000);
      const after = lstatSync(anchor);
      expect([after.ino, after.mode, after.uid, after.mtimeMs], why).toEqual([before.ino, before.mode, before.uid, before.mtimeMs]);
    }
    expect(readFileSync('/etc/passwd', 'utf8')).toContain('root:'); // never written through the symlink
  });

  it('fails closed without a usable pinned trust', () => {
    const line = provisionLine(s, 'acc_t');
    sudo('mv', s.trustFile, `${s.trustFile}.away`);
    expect(answer(serve(s, line))).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' });
    sudo('install', '-m', '0644', '-o', ME, `${s.trustFile}.away`, s.trustFile);
    expect(answer(serve(s, line))).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' }); // not root-owned
    sudo('install', '-m', '0644', '-o', 'root', `${s.trustFile}.away`, s.trustFile);
    sudo('chmod', '0777', s.trustDir);
    expect(answer(serve(s, line))).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' }); // folder writable by anyone
    sudo('chmod', '0755', s.trustDir);
    expect(answer(serve(s, line))).toMatchObject({ ok: true, result: 'CREATED' });
  });

  it('cleans up after an interrupted run: stale temporary files go, a half-linked anchor is kept and reused', () => {
    // A copy killed after writing its temporary file, and one killed between link() and unlink().
    const stale = path.join(s.lockRoot, `.anchor-tmp-${'a'.repeat(32)}`);
    sudo('install', '-m', '0644', '-o', 'root', '/dev/null', stale);
    sudo('touch', '-d', '10 minutes ago', stale);
    const anchor = anchorOf(s, 'acc_half');
    const halfTemp = path.join(s.lockRoot, `.anchor-tmp-${'b'.repeat(32)}`);
    sudo('install', '-m', '0644', '-o', 'root', '/dev/null', halfTemp);
    sudo('ln', halfTemp, anchor);
    sudo('touch', '-h', '-d', '10 minutes ago', halfTemp);
    const inode = lstatSync(anchor).ino;
    expect(answer(serve(s, provisionLine(s, 'acc_half')))).toMatchObject({ ok: true, result: 'EXISTS' });
    expect(lstatSync(anchor).ino).toBe(inode);
    expect(readdirSync(s.lockRoot).sort()).toEqual([path.basename(anchor)]);
  });

  it('answers a ping only when everything it needs is in place', () => {
    expect(answer(serve(s, '{"v":1,"op":"ping"}\n'))).toEqual({ v: 1, ok: true, op: 'ping' });
    sudo('chmod', '0777', s.lockRoot);
    expect(answer(serve(s, '{"v":1,"op":"ping"}\n'))).toMatchObject({ ok: false, code: 'UNSAFE_LOCK_ROOT' });
    sudo('chmod', '0755', s.lockRoot);
  });

  it('at upgrade, anchors every existing profile without changing it; refuses, untouched, what only looks like one', () => {
    for (const id of ['acc_seller1', 'acc_seller2']) {
      const dir = path.join(s.profiles, id, 'Default');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dir, 'Cookies'), `session of ${id}`);
    }
    symlinkSync('/etc', path.join(s.profiles, 'acc_link'));
    writeFileSync(path.join(s.profiles, 'acc_notadir'), 'x');
    mkdirSync(path.join(s.profiles, 'Not An Id'));
    const before = treeHash(s.profiles);
    const sellers = () => ['acc_seller1', 'acc_seller2'].map((id) => treeHash(path.join(s.profiles, id))).join(',');
    const sellersBefore = sellers();

    const dry = asRoot(s, ['provision-existing', '--dry-run']);
    expect(dry.status, dry.stderr).toBe(1); // the look-alikes below fail the dry run as well
    expect(dry.stdout).toContain('WOULD CREATE');
    expect(dry.stderr).toMatch(/FAILED acc_link: /);
    expect(readdirSync(s.lockRoot)).toEqual([]);

    // Account-id names that are not plain directories fail closed (exit 1: install-worker.sh stops before switching);
    // the real profiles are anchored all the same.
    const run = asRoot(s, ['provision-existing']);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stdout).toContain(`CREATED ${anchorFileName(path.join(s.profiles, 'acc_seller1'))}`);
    expect(run.stderr).toMatch(/FAILED acc_link: .*not a plain directory/);
    expect(run.stderr).toMatch(/FAILED acc_notadir: .*not a plain directory/);
    expect(run.stdout).toMatch(/SKIPPED Not An Id: not an account id/);
    expect(run.stdout).toContain('2 profile(s) anchored, 1 skipped, 2 failed');
    expect(readdirSync(s.lockRoot).sort()).toEqual(['acc_seller1', 'acc_seller2'].map((id) => anchorFileName(path.join(s.profiles, id))).sort());
    expect(treeHash(s.profiles)).toBe(before);
    expect(lstatSync(path.join(s.profiles, 'acc_link')).isSymbolicLink()).toBe(true);
    expect(asRoot(s, ['check']).stderr).toContain('profile acc_link cannot be anchored');

    // With the look-alikes gone (by hand, after looking at them), a repeat changes nothing and the check is ready.
    rmSync(path.join(s.profiles, 'acc_link'));
    rmSync(path.join(s.profiles, 'acc_notadir'));
    const again = asRoot(s, ['provision-existing']);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain(`EXISTS ${anchorFileName(path.join(s.profiles, 'acc_seller1'))}`);
    expect(sellers()).toBe(sellersBefore);

    const check = asRoot(s, ['check']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toContain('profile lock provisioning: ready');
    expect(check.stdout).toContain('not a profile, skipped: Not An Id');
  });

  it('check reports a profile without an anchor; pin-trust keeps a different pin unless asked to replace it', () => {
    mkdirSync(path.join(s.profiles, 'acc_bare'), { mode: 0o700 });
    const check = asRoot(s, ['check']);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('has no anchor yet');

    expect(asRoot(s, ['pin-trust', '--identity', s.identity]).stdout).toContain('already pinned');
    const repaired = JSON.parse(readFileSync(s.identity, 'utf8'));
    writeFileSync(s.identity, JSON.stringify({ ...repaired, device_id: 'dev_repaired' }));
    const refused = asRoot(s, ['pin-trust', '--identity', s.identity]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('differs');
    expect(JSON.parse(readFileSync(s.trustFile, 'utf8')).device_id).toBe(IDS.device_id);
    expect(asRoot(s, ['pin-trust', '--identity', s.identity, '--replace']).status).toBe(0);
    const pinned = JSON.parse(readFileSync(s.trustFile, 'utf8'));
    expect(pinned).toEqual({ version: 1, ...IDS, device_id: 'dev_repaired', cloud_signing_public_key_pem: s.cloud.publicKeyPem });
    const st = lstatSync(s.trustFile);
    expect([st.uid, st.mode & 0o777]).toEqual([0, 0o644]);
    // A symlinked identity is not followed.
    const link = path.join(s.work, 'identity-link.json');
    symlinkSync(s.identity, link);
    expect(asRoot(s, ['pin-trust', '--identity', link, '--replace']).status).toBe(1);
  });

  it('refuses to run as anyone but root', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', HELPER, 'check'], { encoding: 'utf8', cwd: process.cwd() });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('run this as root');
  });
});

