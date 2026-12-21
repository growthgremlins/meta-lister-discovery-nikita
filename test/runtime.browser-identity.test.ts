import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectBrowserIdentity, redactArgv } from '../src/infrastructure/runtime/browser_identity.js';

const SECRET = 'XAUTH-COOKIE-SECRET-7f3a9c';
const WORKER = 1000;
const PROFILE = '/var/lib/dreidas/profiles/acct-1';

let root: string;

function proc(pid: number, ppid: number, comm: string, argv: string[]): void {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0`);
  writeFileSync(join(dir, 'cmdline'), `${argv.join('\0')}\0`);
  // planted content a collector must never read into the report
  writeFileSync(join(dir, 'environ'), `XAUTHORITY=/x/${SECRET}\0COOKIE=${SECRET}\0`);
  writeFileSync(join(dir, 'smaps_rollup'), 'Pss:                 100 kB\n');
}

const input = (over: object = {}) => ({
  accountId: 'acct-1',
  mode: 'headed' as const,
  headless: false,
  profileDir: PROFILE,
  executablePath: '/opt/chromium-1248/chrome-linux64/chrome',
  context: { browser: () => null },
  display: { display: ':99', xauthorityPath: '/run/x/auth', serverPid: 4242 },
  workerPid: WORKER,
  procRoot: root,
  startedAt: '2026-01-01T00:00:00.000Z',
  versionOf: async () => 'Chromium 1248.0',
  ...over,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fakeproc-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('collectBrowserIdentity (fake /proc)', () => {
  it('picks the browser under the worker and lists its tree, not an unrelated chrome', async () => {
    proc(WORKER, 1, 'node', ['node', 'worker']);
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${PROFILE}`, 'https://secret.example/x', '--no-first-run']);
    proc(2001, 2000, 'chrome', ['/c/chrome', '--type=renderer', `--user-data-dir=${PROFILE}`]);
    proc(2002, 2000, 'chrome', ['/c/chrome', '--type=gpu-process']);
    proc(2003, 2002, 'chrome', ['/c/chrome', '--type=utility']);
    proc(3000, 1, 'chrome', ['/c/chrome', `--user-data-dir=${PROFILE}`]); // other parent
    const r = await collectBrowserIdentity(input());
    expect(r.browser_pid).toBe(2000);
    expect(r.process_tree.map((e) => e.pid).sort()).toEqual([2000, 2001, 2002, 2003]);
    expect(r.process_tree.find((e) => e.pid === 2001)?.type).toBe('renderer');
    expect(r.process_tree.find((e) => e.pid === 2000)?.type).toBeNull();
    expect(r.pss_kib_total).toBe(400);
    expect(r.display).toBe(':99');
    expect(r.xvfb_pid).toBe(4242);
    expect(r.browser_version).toBe('Chromium 1248.0');
    expect(r.argv_redacted).toEqual(['/c/chrome', '--user-data-dir=<profile:acct-1>', '--no-first-run']);
  });

  it('leaks no environ, cookie or Xauthority content', async () => {
    proc(WORKER, 1, 'node', ['node']);
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${PROFILE}`]);
    const r = await collectBrowserIdentity(input());
    expect(r.browser_pid).toBe(2000);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain(PROFILE);
    expect(r.xauthority_path).toBe('/run/x/auth');
  });

  it('an empty or missing proc root is unproven, not a null pid', async () => {
    await expect(collectBrowserIdentity(input())).rejects.toMatchObject({ code: 'BROWSER_IDENTITY_UNPROVEN' });
    await expect(collectBrowserIdentity(input({ procRoot: join(root, 'missing') }))).rejects.toMatchObject({
      code: 'BROWSER_IDENTITY_UNPROVEN',
    });
  });
});

/** one space-joined cmdline field, as Chromium's setproctitle leaves it */
function retitled(pid: number, ppid: number, comm: string, line: string): void {
  proc(pid, ppid, comm, [line]);
}

describe('collectBrowserIdentity matching rules', () => {
  const P = '/p/acc_1';
  const inp = (o: object = {}) => input({ profileDir: P, ...o });
  const unproven = { code: 'BROWSER_IDENTITY_UNPROVEN' };
  beforeEach(() => proc(WORKER, 1, 'node', ['node']));

  it('finds a NUL-separated main process', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`, '--no-first-run']);
    expect((await collectBrowserIdentity(inp())).browser_pid).toBe(2000);
  });
  it('finds a retitled main process (one space-joined field)', async () => {
    retitled(2000, WORKER, 'chrome', `/c/chrome --user-data-dir=${P} --no-first-run`);
    retitled(2001, 2000, 'chrome', `/c/chrome --type=renderer --user-data-dir=${P}`);
    const r = await collectBrowserIdentity(inp());
    expect(r.browser_pid).toBe(2000);
    expect(r.process_tree.map((e) => e.pid).sort()).toEqual([2000, 2001]);
  });
  it('finds a retitled main process when the marker is last', async () => {
    retitled(2000, WORKER, 'chrome', `/c/chrome --no-first-run --user-data-dir=${P}`);
    expect((await collectBrowserIdentity(inp())).browser_pid).toBe(2000);
  });
  it('does not match a prefix collision, in either cmdline form', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}0`]);
    retitled(2001, WORKER, 'chrome', `/c/chrome --user-data-dir=${P}0 --x`);
    await expect(collectBrowserIdentity(inp())).rejects.toMatchObject(unproven);
  });
  it('never takes a --type= process as the main, in either form', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--type=renderer', `--user-data-dir=${P}`]);
    retitled(2001, WORKER, 'chrome', `/c/chrome --type=gpu-process --user-data-dir=${P}`);
    await expect(collectBrowserIdentity(inp())).rejects.toMatchObject(unproven);
  });
  it('does not match a process that does not descend from the worker', async () => {
    proc(2000, 1, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    await expect(collectBrowserIdentity(inp())).rejects.toMatchObject(unproven);
  });
  it('does not match a process whose comm is not chrome', async () => {
    proc(2000, WORKER, 'chrome-wrapper', ['/c/chrome', `--user-data-dir=${P}`]);
    await expect(collectBrowserIdentity(inp())).rejects.toMatchObject(unproven);
  });
  it('reports which path found the browser main', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    expect((await collectBrowserIdentity(inp())).browser_match).toBe('argv_element');
    rmSync(join(root, '2000'), { recursive: true });
    retitled(2001, WORKER, 'chrome', `/c/chrome --user-data-dir=${P} --x`);
    expect((await collectBrowserIdentity(inp())).browser_match).toBe('argv_token');
  });
  it('classifies each candidate exe and match in the diagnostic, never logging a path', async () => {
    proc(2000, 1, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]); // not ours: ancestry
    retitled(2001, 1, 'chrome', `/c/chrome --user-data-dir=${P}`);
    proc(2002, 1, 'chrome', ['/c/chrome', '--other']);
    proc(2003, 1, 'chrome', ['/c/chrome']);
    proc(2004, 1, 'chrome', ['/c/chrome']);
    const exes: Record<string, string> = {
      '2000': '/opt/exp/chrome',
      '2001': '/x/chrome-headless-shell',
      '2002': '/y/headless_shell',
      '2003': '/z/other-bin',
    };
    const readExe = (p: string) => {
      const pid = p.split(/[\\/]/).slice(-2)[0]!;
      if (!exes[pid]) throw new Error('ENOENT');
      return exes[pid]!;
    };
    let err: any;
    try {
      await collectBrowserIdentity(inp({ executablePath: '/opt/exp/chrome', readExe }));
    } catch (e) {
      err = e;
    }
    const by = (pid: number) => err.diagnostic.candidates.find((c: any) => c.pid === pid);
    expect(by(2000)).toMatchObject({ exe_kind: 'headed', match: 'argv_element' });
    expect(by(2001)).toMatchObject({ exe_kind: 'headless_shell', match: 'argv_token' });
    expect(by(2002)).toMatchObject({ exe_kind: 'headless_shell', match: 'none' });
    expect(by(2003)).toMatchObject({ exe_kind: 'other', match: 'none' });
    expect(by(2004)).toMatchObject({ exe_kind: 'unreadable', match: 'none' });
    expect(err.message).not.toContain('/opt/exp');
    expect(err.message).not.toContain('headless-shell');
  });
  it('a readable exe that differs from the pinned executable rejects the process', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    await expect(collectBrowserIdentity(inp({ readExe: () => '/some/other/binary' }))).rejects.toMatchObject(unproven);
  });
  it('an unreadable exe is recorded but does not by itself reject', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    const r = await collectBrowserIdentity(
      inp({
        readExe: () => {
          throw new Error('EACCES');
        },
      }),
    );
    expect(r.browser_pid).toBe(2000);
  });
  it('the unproven error carries a diagnostic with no argv, paths or secrets', async () => {
    proc(2000, 1, 'chrome', ['/c/chrome', `--user-data-dir=${P}`, 'https://secret.example/x']);
    let err: any;
    try {
      await collectBrowserIdentity(inp());
    } catch (e) {
      err = e;
    }
    expect(err.code).toBe('BROWSER_IDENTITY_UNPROVEN');
    expect(err.diagnostic.worker_pid).toBe(WORKER);
    expect(err.diagnostic.candidates[0]).toMatchObject({
      pid: 2000,
      ppid: 1,
      comm: 'chrome',
      argv_fields: 3,
      exact_marker: true,
      token_marker: false,
      has_type: false,
      descends_from_worker: false,
    });
    expect(err.message).toContain('BROWSER_IDENTITY_UNPROVEN');
    expect(err.message).not.toContain(P);
    expect(err.message).not.toContain('secret.example');
    expect(err.message).not.toContain(SECRET);
  });
});

describe('redactArgv', () => {
  it('drops args containing :// and replaces the profile dir', () => {
    expect(
      redactArgv(['chrome', '--user-data-dir=/p/x', 'https://a.example', '--proxy-server=http://h:1', '--flag=1'], 'a9'),
    ).toEqual(['chrome', '--user-data-dir=<profile:a9>', '--flag=1']);
  });
  it('leaves an empty argv empty', () => expect(redactArgv([], 'a')).toEqual([]));
});

describe('collectBrowserIdentity: retitled cmdlines and the SingletonLock anchor', () => {
  const P = '/var/lib/dreidas/profiles/acct-1';
  const HOST = 'g10-secret-host';
  const unproven = { code: 'BROWSER_IDENTITY_UNPROVEN' };
  const lock = (pid: number) => () => `${HOST}-${pid}`;
  const inp = (o: object = {}) => input({ profileDir: P, ...o });
  const joined = `/c/chrome --user-data-dir=${P} --no-first-run --enable-features=X`;
  const attempt = async (o: object = {}): Promise<{ ok?: any; err?: any }> => {
    try {
      return { ok: await collectBrowserIdentity(inp(o)) };
    } catch (e: any) {
      return { err: e };
    }
  };
  beforeEach(() => proc(WORKER, 1, 'node', ['node']));

  it('normal NUL elements: argv_element', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    expect((await collectBrowserIdentity(inp())).browser_match).toBe('argv_element');
  });
  it('full retitle: argv_token', async () => {
    proc(2000, WORKER, 'chrome', [joined]);
    expect((await collectBrowserIdentity(inp())).browser_match).toBe('argv_token');
  });
  it('partial retitle (joined field0 plus tail fields): argv_token', async () => {
    proc(2000, WORKER, 'chrome', [`/c/chrome --user-data-dir=${P} --no-first`, '-run', '--enable-features=X']);
    const r = await collectBrowserIdentity(inp());
    expect(r.browser_pid).toBe(2000);
    expect(r.browser_match).toBe('argv_token');
  });
  it('marker truncated at the 4096 cap but a valid lock pid: singleton_lock', async () => {
    proc(2000, WORKER, 'chrome', [`/c/chrome --user-data-dir=${P.slice(0, 12)}`]);
    const r = await collectBrowserIdentity(inp({ readSingletonLock: lock(2000) }));
    expect(r.browser_pid).toBe(2000);
    expect(r.browser_match).toBe('singleton_lock');
    expect(JSON.stringify(r)).not.toContain(HOST);
  });
  it('marker straddling field0/field1: throws without a lock, accepted with one', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome --user-data-dir=/var/lib/drei', 'das/profiles/acct-1 --x']);
    expect((await attempt()).err).toMatchObject(unproven);
    const r = await collectBrowserIdentity(inp({ readSingletonLock: lock(2000) }));
    expect(r).toMatchObject({ browser_pid: 2000, browser_match: 'singleton_lock' });
    expect(r.argv_redacted.join(' ')).not.toMatch(/dreidas|das\/profiles|acct-1 /);
  });
  it('stale lock pid absent from /proc and no marker: throws', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--other']);
    const { err } = await attempt({ readSingletonLock: lock(9999) });
    expect(err).toMatchObject(unproven);
    expect(err.diagnostic.lock).toMatchObject({ state: 'pid', pid: 9999, in_proc: false });
  });
  it('lock pid under a foreign parent: throws', async () => {
    proc(3000, 1, 'chrome', ['/c/chrome', '--other']);
    const { err } = await attempt({ readSingletonLock: lock(3000) });
    expect(err).toMatchObject(unproven);
    expect(err.diagnostic.lock.descends_from_worker).toBe(false);
  });
  it('lock pid that is a --type child: throws (separate and joined)', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--type=renderer']);
    expect((await attempt({ readSingletonLock: lock(2000) })).err).toMatchObject(unproven);
    rmSync(join(root, '2000'), { recursive: true });
    proc(2001, WORKER, 'chrome', ['/c/chrome --type=renderer --x', 'tail']);
    const { err } = await attempt({ readSingletonLock: lock(2001) });
    expect(err).toMatchObject(unproven);
    expect(err.diagnostic.lock.has_type).toBe(true);
  });
  it('lock pid with a readable wrong exe: throws', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--other']);
    const { err } = await attempt({ readSingletonLock: lock(2000), readExe: () => '/elsewhere/binary' });
    expect(err).toMatchObject(unproven);
    expect(err.diagnostic.lock.exe_kind).toBe('other');
  });
  it('lock pid whose comm is not chrome: throws', async () => {
    proc(2000, WORKER, 'bash', ['bash']);
    expect((await attempt({ readSingletonLock: lock(2000) })).err).toMatchObject(unproven);
  });
  it('two valid candidates throw (lock pid plus a different marker match)', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--other']);
    proc(2001, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    const { err } = await attempt({ readSingletonLock: lock(2000) });
    expect(err).toMatchObject(unproven);
    expect(err.diagnostic.accepted).toBe(2);
  });
  it('two marker matches throw', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    proc(2001, WORKER, 'chrome', [joined]);
    expect((await attempt()).err).toMatchObject(unproven);
  });
  it('the lock pid and a marker match on the same pid dedupe to one: the marker rule is reported', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    const r = await collectBrowserIdentity(inp({ readSingletonLock: lock(2000) }));
    expect(r.browser_match).toBe('argv_element');
  });
  it('--type= inside a joined field followed by tail fields is detected', async () => {
    proc(2000, WORKER, 'chrome', [`/c/chrome --type=renderer --user-data-dir=${P}`, 'tail', '--x']);
    expect((await attempt()).err).toMatchObject(unproven);
  });
  it('an unparsable lock target is recorded and ignored', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    const r = await collectBrowserIdentity(inp({ readSingletonLock: () => 'nohyphenpid' }));
    expect(r.browser_pid).toBe(2000);
    proc(2001, WORKER, 'chrome', ['/c/chrome', `--user-data-dir=${P}`]);
    const { err } = await attempt({ readSingletonLock: () => 'x-notanumber' });
    expect(err.diagnostic.lock.state).toBe('unparsed');
  });
  it('argv_redacted and the error message never hold the profile dir, hostname or ://, in every form', async () => {
    const forms: string[][] = [
      ['/c/chrome', `--user-data-dir=${P}`, 'https://a.example/x'],
      [`${joined} https://a.example/x --proxy-server=http://h:1`],
      [`/c/chrome --user-data-dir=${P} --no-first`, `-run ${P}/Default https://a.example`, '--flag'],
      ['/c/chrome --user-data-dir=/var/lib/drei', 'das/profiles/acct-1 https://a.example'],
    ];
    for (const argv of forms) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      proc(WORKER, 1, 'node', ['node']);
      proc(2000, WORKER, 'chrome', argv);
      const r = await collectBrowserIdentity(inp({ readSingletonLock: lock(2000) }));
      const red = JSON.stringify(r.argv_redacted);
      for (const bad of [P, 'dreidas', 'acct-1 ', HOST, '://']) expect(red, red).not.toContain(bad);
      expect(red).toContain('<profile:acct-1>');
      const { err } = await attempt({ readSingletonLock: lock(2000), readExe: () => `/x/${HOST}/other` });
      for (const bad of [P, HOST, '://', 'a.example']) expect(err.message).not.toContain(bad);
    }
  });
  it('process_tree type works for joined children, with or without tail fields', async () => {
    proc(2000, WORKER, 'chrome', [joined]);
    proc(2001, 2000, 'chrome', [`/c/chrome --type=renderer --user-data-dir=${P}`, 'tail']);
    proc(2002, 2000, 'chrome', ['/c/chrome --type=gpu-process']);
    const r = await collectBrowserIdentity(inp());
    expect(r.process_tree.find((e) => e.pid === 2001)?.type).toBe('renderer');
    expect(r.process_tree.find((e) => e.pid === 2002)?.type).toBe('gpu-process');
    expect(r.process_tree.find((e) => e.pid === 2000)?.type).toBeNull();
  });
  it('the diagnostic lock summary appears in the message and holds no path or host', async () => {
    proc(2000, WORKER, 'chrome', ['/c/chrome', '--other']);
    const { err } = await attempt({ readSingletonLock: lock(2000), readExe: () => '/x/other' });
    expect(err.message).toMatch(/lock=\{"state":"pid","pid":2000,"in_proc":true/);
    expect(err.message).not.toContain(HOST);
  });
  it.skipIf(process.platform !== 'linux')('reads a real SingletonLock symlink without touching it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'));
    try {
      symlinkSync('realhost-2000', join(dir, 'SingletonLock'));
      proc(2000, WORKER, 'chrome', ['/c/chrome', '--other']);
      const r = await collectBrowserIdentity(inp({ profileDir: dir }));
      expect(r).toMatchObject({ browser_pid: 2000, browser_match: 'singleton_lock' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('redactArgv token-aware', () => {
  it('replaces every occurrence of the profile dir in any field and drops :// tokens', () => {
    expect(redactArgv(['c --user-data-dir=/p/x --a=/p/x/y http://z --k', 'tail=/p/x'], 'a9', '/p/x')).toEqual([
      'c --user-data-dir=<profile:a9> --a=<profile:a9>/y --k',
      'tail=<profile:a9>',
    ]);
  });
});

describe('G10 retitle regression (probe shape: one field, args space-joined, trailing NUL)', () => {
  const P = '/var/lib/dreidas/profiles/acct-1';
  const base = `/opt/ms-playwright/chromium-1248/chrome-linux64/chrome --user-data-dir=${P} --no-first-run --window-position=0,0`;
  beforeEach(() => proc(WORKER, 1, 'node', ['node']));
  it('main plus typed children: the main is found via the lock, children excluded and typed', async () => {
    // main marker cut off the retitled title; children keep --type= only as a space token
    proc(2000, WORKER, 'chrome', ['/opt/ms-playwright/chromium-1248/chrome-linux64/chrome --no-first-run']);
    proc(2001, 2000, 'chrome', [`${base} --type=zygote --no-zygote-sandbox`]);
    proc(2002, 2001, 'chrome', [`${base} --type=gpu-process`]);
    proc(2003, 2001, 'chrome', [`${base} --type=renderer --lang=en-US`]);
    proc(2004, 2001, 'chrome', [`${base} --type=utility --utility-sub-type=network.mojom.NetworkService`]);
    const r = await collectBrowserIdentity(input({ profileDir: P, readSingletonLock: () => 'g10-2000' }));
    expect(r.browser_pid).toBe(2000);
    expect(r.browser_match).toBe('singleton_lock');
    expect(r.process_tree.map((e) => [e.pid, e.type])).toEqual([
      [2000, null],
      [2001, 'zygote'],
      [2002, 'gpu-process'],
      [2003, 'renderer'],
      [2004, 'utility'],
    ]);
  });
  it('with the marker intact in the retitled main: argv_token, children never chosen', async () => {
    proc(2000, WORKER, 'chrome', [base]);
    proc(2001, 2000, 'chrome', [`${base} --type=renderer`]);
    const r = await collectBrowserIdentity(input({ profileDir: P, readSingletonLock: () => 'g10-2000' }));
    expect(r).toMatchObject({ browser_pid: 2000, browser_match: 'argv_token' });
    expect(JSON.stringify(r.argv_redacted)).not.toContain(P);
    // Report shape W2c observed: one joined field, profile dir redacted inside it.
    expect(r.argv_redacted).toEqual([
      '/opt/ms-playwright/chromium-1248/chrome-linux64/chrome --user-data-dir=<profile:acct-1> --no-first-run --window-position=0,0',
    ]);
    expect(r.argv_redacted.flatMap((f) => f.split(' '))).toContain('--user-data-dir=<profile:acct-1>');
    expect(JSON.stringify(r)).not.toContain('/var/lib/dreidas/profiles');
  });
});
