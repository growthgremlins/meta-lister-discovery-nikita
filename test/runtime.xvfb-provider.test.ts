import { beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DisplayError } from '../src/infrastructure/runtime/display.js';
import { XvfbDisplayProvider, accountKey, resetDisplayClaimsForTest, parseProcStatStartTime, type ChildLike, type StatLike, type XvfbDeps, type XvfbFs } from '../src/infrastructure/runtime/xvfb_provider.js';

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stderr = new PassThrough();
  displayFd = new PassThrough();
  signals: string[] = [];
  dieOnTerm = true;
  chosen = 0;
  kill(sig: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(sig);
    if ((sig === 'SIGTERM' && this.dieOnTerm) || sig === 'SIGKILL') this.die(null, sig);
    return true;
  }
  die(code: number | null, sig: string | null): void {
    this.exitCode = code;
    this.signalCode = sig;
    this.emit('exit', code, sig);
  }
}

const st = (o: Partial<{ dir: boolean; file: boolean; link: boolean; mode: number; uid: number }>): StatLike => ({
  isDirectory: () => o.dir ?? false,
  isFile: () => o.file ?? false,
  isSymbolicLink: () => o.link ?? false,
  mode: o.mode ?? 0,
  uid: o.uid ?? 1000,
});

function fakeFs(overrides: Partial<XvfbFs> = {}) {
  const dirs = new Map<string, StatLike>();
  const files = new Map<string, { mode: number; data: string }>();
  const removed: string[] = [];
  const fs: XvfbFs = {
    lstatSync: (p) => {
      const d = dirs.get(p);
      if (d) return d;
      const f = files.get(p);
      if (f) return st({ file: true, mode: f.mode });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    mkdirSync: (p, o) => void dirs.set(p, st({ dir: true, mode: 0o40000 | o.mode })),
    openSync: (p, _f, mode) => {
      if (files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      files.set(p, { mode: 0o100000 | mode, data: '' });
      return 7;
    },
    writeSync: () => {},
    closeSync: () => {},
    writeFileSync: (p, data, o) => void files.set(p, { mode: o.mode, data: String(data) }),
    renameSync: () => {},
    readFileSync: (p) => {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return f.data;
    },
    readdirSync: (p) => [...dirs.keys()].filter((d) => d.startsWith(`${p}/`) && !d.slice(p.length + 1).includes('/')).map((d) => d.slice(p.length + 1)),
    readlinkSync: () => '/usr/bin/Xvfb',
    rmSync: (p) => void removed.push(p),
    ...overrides,
  };
  return { fs, dirs, files, removed };
}

const ready = { ok: true as const, display: ':0', geometry: { width: 1920, height: 1080, depth: 24 as const }, vendor: 'fake', handshakeMs: 1 };

function setup(over: Partial<XvfbDeps> = {}, readyTimeoutMs = 500, xvfbPath?: string) {
  const child = new FakeChild();
  const f = fakeFs();
  const spawned: { cmd: string; args: string[] }[] = [];
  let alive = true;
  const provider = new XvfbDisplayProvider(
    { runtimeDir: '/run/w', readyTimeoutMs, releaseGraceMs: 20, socketDir: '/tmp/.X11-unix', ...(xvfbPath ? { xvfbPath } : {}) },
    {
      spawn: (cmd, args) => {
        spawned.push({ cmd, args });
        child.chosen = Number(String(args[0]).slice(1));
        return child as unknown as ChildLike;
      },
      fs: f.fs,
      handshake: async () => ready,
      kill: () => {
        if (!alive) throw esrch();
      },
      getuid: () => 1000,
      procUid: () => 1000,
      realpath: (p) => p.startsWith('/proc/') ? '/usr/bin/Xvfb' : p,
      platform: 'linux',
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      randomCookie: () => Buffer.alloc(16, 7),
      ...over,
    },
  );
  return { provider, child, f, spawned, setAlive: (a: boolean) => (alive = a) };
}

const esrch = () => Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
const up = (c: FakeChild) => setTimeout(() => c.displayFd.write(`${c.chosen}\n`), 5);
const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as DisplayError).code;
const zeros = Array.from({ length: 18 }, () => '0').join(' ');
const statLine = (start: string) => `900 (Xvfb) S ${zeros} ${start} 0`;

describe('XvfbDisplayProvider', () => {
  beforeEach(() => resetDisplayClaimsForTest());

  it('spawns Xvfb with exactly the ADR-03 argv', async () => {
    const s = setup();
    up(s.child);
    const lease = await s.provider.acquire('acct-1');
    const auth = `/run/w/x11/${accountKey('acct-1')}/Xauthority`;
    expect(s.spawned[0]).toEqual({
      cmd: 'Xvfb',
      args: [':0', '-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-nolisten', 'local', '-auth', auth, '-noreset'],
    });
    expect(lease.env()).toEqual({ DISPLAY: ':0', XAUTHORITY: auth });
    expect(s.provider.active()).toEqual([{ accountId: 'acct-1', display: ':0', serverPid: 4242 }]);
    expect(JSON.parse(s.f.files.get(`/run/w/x11/${accountKey('acct-1')}/owner.json`)!.data)).toMatchObject({ pid: 4242, display: ':0', uid: 1000 });
    expect(lease.isAlive()).toBe(true);
    await expect(lease.verify()).resolves.toMatchObject({ ok: true });
    expect(lease.lastVerify()).toMatchObject({ ok: true });
  });

  it('readiness timeout fails DISPLAY_START_TIMEOUT and cleans up the process and auth dir', async () => {
    const s = setup({}, 60);
    expect(await code(s.provider.acquire('a'))).toBe('DISPLAY_START_TIMEOUT');
    expect(s.child.signals).toContain('SIGTERM');
    expect(s.f.removed).toContain(`/run/w/x11/${accountKey('a')}`);
    expect(s.provider.active()).toEqual([]);
  });

  it('refuses insecure, symlinked and foreign directories and a 0644 auth file, spawning nothing', async () => {
    const mk = (path: string, v: StatLike) => {
      const s = setup();
      s.f.dirs.set(path, v);
      return s;
    };
    const a = mk('/run/w/x11', st({ dir: true, mode: 0o40755 }));
    expect(await code(a.provider.acquire('a'))).toBe('AUTH_FILE_INSECURE');
    const b = mk('/run/w/x11', st({ dir: true, link: true, mode: 0o40700 }));
    expect(await code(b.provider.acquire('a'))).toBe('AUTH_FILE_INSECURE');
    const c = mk('/run/w/x11', st({ dir: true, mode: 0o40700, uid: 0 }));
    expect(await code(c.provider.acquire('a'))).toBe('AUTH_FILE_INSECURE');
    const d = setup();
    d.f.dirs.set('/run/w/x11', st({ dir: true, mode: 0o40700 }));
    d.f.dirs.set(`/run/w/x11/${accountKey('a')}`, st({ dir: true, mode: 0o40700 }));
    d.f.files.set(`/run/w/x11/${accountKey('a')}/Xauthority`, { mode: 0o100644, data: '' });
    expect(await code(d.provider.acquire('a'))).toBe('AUTH_FILE_INSECURE');
    expect([a, b, c, d].flatMap((x) => x.spawned)).toEqual([]);
  });

  it('maps ENOENT to XVFB_BINARY_MISSING and non-Linux to NOT_LINUX', async () => {
    const s = setup();
    setTimeout(() => s.child.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' })), 5);
    expect(await code(s.provider.acquire('a'))).toBe('XVFB_BINARY_MISSING');
    expect(await code(setup({ platform: 'win32' }).provider.acquire('a'))).toBe('NOT_LINUX');
  });

  it('rejects GEOMETRY_MISMATCH and propagates AUTH_REJECTED', async () => {
    const g = setup({ handshake: async () => ({ ...ready, geometry: { width: 1280, height: 1024, depth: 24 } }) });
    up(g.child);
    expect(await code(g.provider.acquire('a'))).toBe('GEOMETRY_MISMATCH');
    const a = setup({ handshake: () => Promise.reject(new DisplayError('AUTH_REJECTED')) });
    up(a.child);
    expect(await code(a.provider.acquire('a'))).toBe('AUTH_REJECTED');
  });

  it('one lease per account; release is idempotent and frees the slot', async () => {
    const s = setup();
    up(s.child);
    const lease = await s.provider.acquire('a');
    expect(await code(s.provider.acquire('a'))).toBe('DISPLAY_IN_USE');
    await Promise.all([lease.release(), lease.release()]);
    await lease.release();
    expect(s.child.signals.filter((x) => x === 'SIGTERM')).toHaveLength(1);
    expect(s.f.removed.filter((p) => p.endsWith(accountKey('a')))).toHaveLength(1);
    expect(s.provider.active()).toEqual([]);
  });

  it('release escalates to SIGKILL only while our child has not exited', async () => {
    const s = setup();
    up(s.child);
    const lease = await s.provider.acquire('a');
    s.child.dieOnTerm = false;
    await lease.release();
    expect(s.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('loss event resolves lost with DISPLAY_LOST; isAlive and verify then fail', async () => {
    const s = setup();
    up(s.child);
    const lease = await s.provider.acquire('a');
    s.child.die(null, 'SIGKILL');
    await expect(lease.lost).resolves.toEqual({ code: 'DISPLAY_LOST', exitCode: null, signal: 'SIGKILL' });
    expect(lease.isAlive()).toBe(false);
    await expect(lease.verify()).rejects.toMatchObject({ code: 'DISPLAY_LOST' });
    expect(lease.lastVerify()).toMatchObject({ ok: false, code: 'DISPLAY_LOST' });
  });

  it('only ever removes paths inside our own x11 directory', async () => {
    const s = setup();
    up(s.child);
    const lease = await s.provider.acquire('a');
    await lease.release();
    await s.provider.reconcileOrphans();
    for (const p of s.f.removed) expect(p.startsWith('/run/w/x11/')).toBe(true);
  });

  describe('display number claims', () => {
    const otherProvider = () => {
      const child = new FakeChild();
      child.pid = 4343;
      const f = fakeFs();
      const provider = new XvfbDisplayProvider(
        { runtimeDir: '/run/w2', readyTimeoutMs: 500, releaseGraceMs: 20, socketDir: '/tmp/.X11-unix' },
        {
          spawn: (_c, args) => {
            child.chosen = Number(String(args[0]).slice(1));
            return child as unknown as ChildLike;
          },
          fs: f.fs,
          handshake: async () => ready,
          kill: () => {},
          getuid: () => 1000,
          procUid: () => 1000,
          realpath: (p) => p,
          platform: 'linux',
          sleep: () => Promise.resolve(),
          randomCookie: () => Buffer.alloc(16, 7),
        },
      );
      return { provider, child };
    };

    it('(a) a live lease keeps its number: another account and another provider instance get a different one', async () => {
      const s = setup();
      up(s.child);
      const l1 = await s.provider.acquire('a');
      const o = otherProvider();
      up(o.child);
      const l2 = await o.provider.acquire('b');
      expect(l1.display).toBe(':0');
      expect(l2.display).toBe(':1');
    });

    it('(a2) two concurrent acquires on one provider never share a number', async () => {
      const kids = [new FakeChild(), new FakeChild()];
      let i = 0;
      const s = setup({
        spawn: (_c, args) => {
          const k = kids[i++]!;
          k.pid = 5000 + i;
          k.chosen = Number(String(args[0]).slice(1));
          setTimeout(() => k.displayFd.write(`${k.chosen}\n`), 5);
          return k as unknown as ChildLike;
        },
      });
      const [x, y] = await Promise.all([s.provider.acquire('a'), s.provider.acquire('b')]);
      expect(new Set([x.display, y.display]).size).toBe(2);
    });

    it('(b) an existing socket file makes the provider choose 1 and the file is never removed', async () => {
      const s = setup();
      s.f.files.set('/tmp/.X11-unix/X0', { mode: 0o755, data: '' });
      up(s.child);
      const lease = await s.provider.acquire('a');
      expect(s.spawned[0]!.args[0]).toBe(':1');
      expect(lease.display).toBe(':1');
      await lease.release();
      expect(s.f.removed.filter((p) => p.startsWith('/tmp/'))).toEqual([]);
      expect(s.f.files.has('/tmp/.X11-unix/X0')).toBe(true);
    });

    it('(c) an existing /tmp/.X0-lock is skipped', async () => {
      const s = setup();
      s.f.files.set('/tmp/.X0-lock', { mode: 0o644, data: '' });
      up(s.child);
      const lease = await s.provider.acquire('a');
      expect(lease.display).toBe(':1');
      expect(s.f.files.has('/tmp/.X0-lock')).toBe(true);
    });

    it('(d) a displayfd number different from the requested one fails HANDSHAKE_FAILED and frees the claim', async () => {
      const s = setup();
      setTimeout(() => s.child.displayFd.write('7\n'), 5);
      expect(await code(s.provider.acquire('a'))).toBe('HANDSHAKE_FAILED');
      expect(s.child.signals).toContain('SIGTERM');
      const t = setup();
      up(t.child);
      expect((await t.provider.acquire('a')).display).toBe(':0');
    });

    it('(e) the number is reusable after a failed acquire and after release', async () => {
      const f = setup({}, 40);
      expect(await code(f.provider.acquire('a'))).toBe('DISPLAY_START_TIMEOUT');
      const s = setup();
      up(s.child);
      const l1 = await s.provider.acquire('a');
      expect(l1.display).toBe(':0');
      await l1.release();
      const t = setup();
      up(t.child);
      expect((await t.provider.acquire('b')).display).toBe(':0');
    });

    it('(f) all 64 candidates taken gives DISPLAY_IN_USE and spawns nothing', async () => {
      const s = setup();
      for (let n = 0; n < 64; n++) s.f.files.set(`/tmp/.X11-unix/X${n}`, { mode: 0o755, data: '' });
      expect(await code(s.provider.acquire('a'))).toBe('DISPLAY_IN_USE');
      expect(s.spawned).toEqual([]);
      expect(s.f.removed.filter((p) => p.startsWith('/tmp/'))).toEqual([]);
    });
  });


  describe('reconcileOrphans', () => {
    const owner = { pid: 900, start_time: '555', uid: 1000, cgroup: '0::/w', xvfb_path: '/usr/bin/Xvfb', display: ':5' };
    const seed = (s: ReturnType<typeof setup>, start: string) => {
      s.f.dirs.set('/run/w/x11', st({ dir: true, mode: 0o40700 }));
      s.f.dirs.set('/run/w/x11/0123456789abcdef', st({ dir: true, mode: 0o40700 }));
      s.f.files.set('/run/w/x11/0123456789abcdef/owner.json', { mode: 0o600, data: JSON.stringify(owner) });
      s.f.files.set('/proc/900/stat', { mode: 0o444, data: statLine(start) });
      s.f.files.set('/proc/900/cgroup', { mode: 0o444, data: '0::/w\n' });
    };

    it('parses start_time after the last paren', () => {
      expect(parseProcStatStartTime(statLine('555'))).toBe('555');
      expect(parseProcStatStartTime(`1 (a) b) S ${zeros} 77 0`)).toBe('77');
    });

    it('kills a process that matches exe, start_time, uid and cgroup', async () => {
      const sigs: unknown[] = [];
      let alive = true;
      const s = setup({
        kill: (_pid, sig) => {
          sigs.push(sig);
          if (!alive) throw esrch();
          if (sig === 'SIGTERM') alive = false;
        },
      }, 500, '/usr/bin/Xvfb');
      seed(s, '555');
      const r = await s.provider.reconcileOrphans();
      expect(r.killed).toEqual([900]);
      expect(sigs).toContain('SIGTERM');
      expect(s.f.removed).toContain('/run/w/x11/0123456789abcdef');
    });

    it('leaves a pid-reused process alone as ORPHAN_NOT_OURS', async () => {
      const sigs: unknown[] = [];
      const s = setup({ kill: (_p, sig) => void sigs.push(sig) }, 500, '/usr/bin/Xvfb');
      seed(s, '999');
      expect(await s.provider.reconcileOrphans()).toEqual({ killed: [], leftAlone: [{ pid: 900, reason: 'ORPHAN_NOT_OURS' }] });
      expect(sigs).toEqual([0]);
      expect(s.f.removed).toEqual([]);
    });

    it('removes our dir for a dead pid as NOT_RUNNING', async () => {
      const s = setup({}, 500, '/usr/bin/Xvfb');
      s.setAlive(false);
      seed(s, '555');
      expect(await s.provider.reconcileOrphans()).toEqual({ killed: [], leftAlone: [{ pid: 900, reason: 'NOT_RUNNING' }] });
      expect(s.f.removed).toEqual(['/run/w/x11/0123456789abcdef']);
    });

    describe('forged or unsafe records lead to no kill and no rm', () => {
      const X = '/usr/bin/Xvfb';
      const run = async (over: Partial<XvfbDeps>, tweak?: (s: ReturnType<typeof setup>) => void) => {
        const sigs: unknown[] = [];
        const s = setup({ kill: (_p, sig) => void sigs.push(sig), ...over }, 500, X);
        seed(s, '555');
        tweak?.(s);
        const r = await s.provider.reconcileOrphans();
        return { r, sigs, s };
      };
      const noHarm = (o: { sigs: unknown[]; s: ReturnType<typeof setup>; r: { killed: number[] } }) => {
        expect(o.r.killed).toEqual([]);
        expect(o.sigs.filter((x) => x !== 0)).toEqual([]);
        expect(o.s.f.removed).toEqual([]);
      };

      it('a record naming another binary does not match when the pid exe is not the configured Xvfb', async () => {
        const o = await run({ realpath: (p) => (p.startsWith('/proc/') ? '/usr/bin/evil' : p) }, (s) => {
          s.f.files.set('/run/w/x11/0123456789abcdef/owner.json', { mode: 0o600, data: JSON.stringify({ ...owner, xvfb_path: '/usr/bin/evil' }) });
        });
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 900, reason: 'ORPHAN_NOT_OURS' }]);
      });
      it('a record uid equal to ours does not help when /proc status shows another uid', async () => {
        noHarm(await run({ procUid: () => 0 }));
      });
      it('an unreadable process uid is not ours', async () => {
        noHarm(await run({ procUid: () => null }));
      });
      it('EPERM on kill(pid, 0) means alive and not ours', async () => {
        const o = await run({
          kill: () => {
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          },
        });
        expect(o.r).toEqual({ killed: [], leftAlone: [{ pid: 900, reason: 'ORPHAN_NOT_OURS' }] });
        expect(o.s.f.removed).toEqual([]);
      });
      it('a symlinked entry dir is left alone', async () => {
        const o = await run({}, (s) => s.f.dirs.set('/run/w/x11/0123456789abcdef', st({ link: true, mode: 0o40700 })));
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 0, reason: 'AUTH_FILE_INSECURE' }]);
      });
      it('an entry whose name is not a provider hash is left alone', async () => {
        const o = await run({}, (s) => s.f.dirs.set('/run/w/x11/evil', st({ dir: true, mode: 0o40700 })));
        expect(o.r.killed).toEqual([900]); // the genuine entry still reconciles
        expect(o.s.f.removed).not.toContain('/run/w/x11/evil');
        expect(o.r.leftAlone).toContainEqual({ pid: 0, reason: 'ORPHAN_NOT_OURS' });
      });
      it('owner.json with mode 0644 is not trusted', async () => {
        const o = await run({}, (s) => s.f.files.set('/run/w/x11/0123456789abcdef/owner.json', { mode: 0o644, data: JSON.stringify(owner) }));
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 0, reason: 'AUTH_FILE_INSECURE' }]);
      });
      it('owner.json owned by another uid is not trusted', async () => {
        const o = await run(
          { getuid: () => 1000 },
          (s) => {
            const orig = s.f.fs.lstatSync;
            s.f.fs.lstatSync = (p) => (p.endsWith('owner.json') ? st({ file: true, mode: 0o600, uid: 0 }) : orig(p));
          },
        );
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 0, reason: 'AUTH_FILE_INSECURE' }]);
      });
      it('malformed JSON does not throw and touches nothing', async () => {
        const o = await run({}, (s) => s.f.files.set('/run/w/x11/0123456789abcdef/owner.json', { mode: 0o600, data: '{nope' }));
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 0, reason: 'ORPHAN_NOT_OURS' }]);
      });
      it('an insecure x11 root: nothing killed, nothing removed', async () => {
        const o = await run({}, (s) => s.f.dirs.set('/run/w/x11', st({ dir: true, mode: 0o40755 })));
        noHarm(o);
        expect(o.r.leftAlone).toEqual([{ pid: 0, reason: 'AUTH_FILE_INSECURE' }]);
      });
      it('a throwing fs inside an entry is recorded, not thrown', async () => {
        const o = await run({}, (s) => {
          s.f.fs.readFileSync = () => {
            throw new Error('boom');
          };
        });
        noHarm(o);
      });
    });
  });
});
