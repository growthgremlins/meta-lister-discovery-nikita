import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DisplayLease, DisplayProvider } from '../src/infrastructure/runtime/display.js';
import { BrowserIdentityError, collectBrowserIdentity, type IdentityDiagnostic } from '../src/infrastructure/runtime/browser_identity.js';
import { BrowserModeConfigError } from '../src/worker/browser_mode.js';
import { BrowserSupervisor, WORKER_OWNS_SHUTDOWN, type BrowserSupervisorOptions } from '../src/worker/browser.js';
import { ProfileOwnershipError, type ProfileGuard, type ProfileLease } from '../src/worker/profile_guard.js';

vi.mock('../src/worker/extension/spec.js', () => ({
  extensionLaunchArgs: (s: { dir: string }) => [`--disable-extensions-except=${s.dir}`, `--load-extension=${s.dir}`],
  verifyExtensionTree: vi.fn(async () => undefined),
  validateLoadedExtension: vi.fn(async () => ({})),
}));
vi.mock('../src/infrastructure/runtime/browser_identity.js', async (orig) => ({
  ...(await orig<typeof import('../src/infrastructure/runtime/browser_identity.js')>()),
  // the fake launch has no browser process in /proc; the real collector is covered by runtime.browser-identity.test.ts
  collectBrowserIdentity: vi.fn(async (i: { accountId: string; mode: string; headless: boolean; executablePath: string }) => ({
    account_id: i.accountId,
    mode: i.mode,
    headless: i.headless,
    executable_path: i.executablePath,
    browser_version: 'fake',
    argv_redacted: [],
    display: null,
    xauthority_path: null,
    xvfb_pid: null,
    browser_pid: 4242,
    browser_match: 'argv_element',
    process_tree: [],
    pss_kib_total: null,
    started_at: '2026-01-01T00:00:00.000Z',
  })),
}));
const ext = await import('../src/worker/extension/spec.js');
const spec = { dir: '/x/ext', expectedId: 'id', expectedVersion: '1', treeSha256: 'h' } as never;

let events: string[];
const rec = (e: string): void => void events.push(e);

function fakeLease(): ProfileLease {
  return {
    profileDir: '',
    ownerPid: undefined,
    verify: () => (rec('profile.verify'), { ok: true }),
    onLost: () => undefined,
    noteBrowserStarted: async () => undefined,
    waitUntilProfileFree: async () => (rec('free?'), true),
    release: async () => rec('profile.release'),
  } as unknown as ProfileLease;
}
const guard = (): ProfileGuard => ({ kind: 'kernel', claim: async () => (rec('claim'), fakeLease()) }) as unknown as ProfileGuard;

class FakeDisplay implements DisplayProvider {
  acquires = 0;
  releases = 0;
  failAcquire = false;
  failVerify = false;
  alive = true;
  lastV: unknown = null;
  verifyCalls = 0;
  verifyImpl: (() => Promise<unknown>) | null = null;
  lose!: () => void;
  async acquire(accountId: string): Promise<DisplayLease> {
    rec('acquire');
    this.acquires++;
    if (this.failAcquire) throw new Error('acquire failed');
    const lost = new Promise<never>((resolve) => (this.lose = () => resolve({ code: 'DISPLAY_LOST' } as never)));
    return {
      accountId,
      display: ':77',
      xauthorityPath: '/tmp/auth',
      geometry: { width: 1920, height: 1080, depth: 24 },
      serverPid: 4242,
      startedAt: new Date().toISOString(),
      lost,
      env: () => ({ DISPLAY: ':77', XAUTHORITY: '/tmp/auth' }),
      verify: async () => {
        rec('display.verify');
        this.verifyCalls++;
        if (this.verifyImpl) return (await this.verifyImpl()) as never;
        if (this.failVerify) throw new Error('verify failed');
        return { ok: true };
      },
      isAlive: () => this.alive,
      lastVerify: () => this.lastV,
      release: async () => {
        rec('display.release');
        this.releases++;
      },
    } as unknown as DisplayLease;
  }
  async reconcileOrphans() {
    return { killed: [], leftAlone: [] };
  }
  active() {
    return [];
  }
}

const fakeContext = () => {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const cdpSent: string[] = [];
  return {
    on: (n: string, h: (...args: unknown[]) => void) => void (handlers[n] = h),
    close: async () => {
      rec('browser.close');
      handlers['close']?.();
    },
    browser: () => ({ version: () => '156.0' }),
    pages: () => [],
    // Issue #438: every CDP command the supervisor sends to a page, with that page's address.
    newCDPSession: async (p: { url(): string }) => ({
      send: async (method: string) => void cdpSent.push(`${method} ${p.url()}`),
      detach: async () => undefined,
    }),
    handlers,
    cdpSent,
  };
};

let dir: string;
let sup: BrowserSupervisor | undefined;
let launchSpy: ReturnType<typeof vi.spyOn>;
let display: FakeDisplay;
const make = (o: Partial<BrowserSupervisorOptions> = {}): BrowserSupervisor =>
  (sup = new BrowserSupervisor(dir, { headless: false, mode: 'headed', display, guard: guard(), monitorMs: 20, closeTimeoutMs: 200, ...o } as BrowserSupervisorOptions));

beforeEach(() => {
  events = [];
  dir = mkdtempSync(path.join(tmpdir(), 'hs-'));
  mkdirSync(path.join(dir, 'acc_1'), { mode: 0o700 });
  display = new FakeDisplay();
  vi.mocked(ext.verifyExtensionTree).mockReset().mockResolvedValue(undefined);
  vi.mocked(ext.validateLoadedExtension).mockReset().mockResolvedValue({} as never);
  launchSpy = vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async () => (rec('launch'), fakeContext())) as never);
});
afterEach(async () => {
  await sup?.closeAll?.().catch(() => undefined);
  sup = undefined;
  launchSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});
const balanced = (): void => expect(display.releases).toBe(display.acquires);

describe('constructor mode conflicts', () => {
  const bad: [string, Partial<BrowserSupervisorOptions>][] = [
    ['headed with headless true', { headless: true }],
    ['headed without display', { display: undefined }],
    ['headless mode with headless false', { mode: 'headless', display: undefined }],
    ['legacy-headed with headless true', { mode: 'legacy-headed', headless: true, display: undefined }],
    ['display with headless', { mode: 'headless', headless: true }],
    ['extension with legacy-headed', { mode: 'legacy-headed', display: undefined, extension: spec }],
    ['extension with headless', { mode: 'headless', headless: true, display: undefined, extension: spec }],
  ];
  for (const [name, o] of bad) {
    it(name, () => {
      expect(() => make(o)).toThrow(BrowserModeConfigError);
      expect(() => make(o)).toThrow(/BROWSER_MODE_CONFLICT|needs|need/);
    });
  }
});

describe('launch options of the unchanged paths', () => {
  // restart-signin-durability: plus Playwright's own signal handlers off (the worker alone shuts its browsers down).
  const base = { ...WORKER_OWNS_SHUTDOWN, viewport: { width: 1280, height: 900 }, acceptDownloads: false };
  it('headless passes exactly the old options', async () => {
    make({ headless: true, mode: undefined, display: undefined });
    await sup!.context('acc_1');
    expect(launchSpy.mock.calls[0]![1]).toStrictEqual({ headless: true, ...base });
  });
  it('legacy-headed passes exactly the old options', async () => {
    make({ headless: false, mode: undefined, display: undefined });
    await sup!.context('acc_1');
    expect(launchSpy.mock.calls[0]![1]).toStrictEqual({ headless: false, ...base });
    expect(display.acquires).toBe(0);
  });
});

describe('the Store side panel keeps its own size (issue #438)', () => {
  const PANEL = 'chrome-extension://id/src/panel/index.html'; // spec.expectedId is 'id'
  const launched = async (o: Partial<BrowserSupervisorOptions>) => {
    const ctx = fakeContext();
    launchSpy.mockImplementation((async () => ctx) as never);
    make(o);
    await sup!.context('acc_1');
    return ctx;
  };
  it('a launch changes nothing for the panel: no page is watched, no CDP command is sent, the launch viewport stays', async () => {
    const modes: Partial<BrowserSupervisorOptions>[] = [
      { extension: spec },
      {},
      { headless: true, mode: undefined, display: undefined },
      { headless: false, mode: undefined, display: undefined },
    ];
    for (const o of modes) {
      const ctx = await launched(o);
      expect(ctx.handlers['page']).toBeUndefined();
      expect(ctx.cdpSent).toEqual([]);
      expect(launchSpy.mock.calls.at(-1)![1]).toMatchObject({ viewport: { width: 1280, height: 900 } });
      await sup!.closeAll();
    }
  });
  it('names the panel address only for a headed browser with the extension (take control asks for it)', () => {
    expect(make({ extension: spec }).panelUrl()).toBe(PANEL);
    expect(make().panelUrl()).toBeNull();
    expect(make({ headless: true, mode: undefined, display: undefined }).panelUrl()).toBeNull();
  });
});

describe('headed launch order (ADR-05)', () => {
  it('runs the steps in order with the exact launch options', async () => {
    make({ extension: spec });
    await sup!.context('acc_1');
    expect(events.slice(0, events.indexOf('launch') + 1)).toEqual(['claim', 'acquire', 'display.verify', 'profile.verify', 'launch']);
    expect(vi.mocked(ext.verifyExtensionTree)).toHaveBeenCalledWith(spec);
    expect(vi.mocked(ext.validateLoadedExtension)).toHaveBeenCalledTimes(1);
    const o = launchSpy.mock.calls[0]![1] as unknown as { headless: boolean; args: string[]; env: Record<string, string>; deviceScaleFactor: number };
    expect(o.headless).toBe(false);
    expect(o).toMatchObject(WORKER_OWNS_SHUTDOWN); // restart-signin-durability: Playwright's signal handlers off headed too
    expect(o.args).toEqual(['--window-position=0,0', '--disable-extensions-except=/x/ext', '--load-extension=/x/ext']);
    expect(o.env['DISPLAY']).toBe(':77');
    expect(o.env['XAUTHORITY']).toBe('/tmp/auth');
    expect(o.env['WAYLAND_DISPLAY']).toBeUndefined();
    expect(o.deviceScaleFactor).toBe(1);
  });
  it('without an extension only --window-position is added', async () => {
    make();
    await sup!.context('acc_1');
    expect((launchSpy.mock.calls[0]![1] as unknown as { args: string[] }).args).toEqual(['--window-position=0,0']);
    expect(vi.mocked(ext.verifyExtensionTree)).not.toHaveBeenCalled();
  });
  it('reports an identity without the profile path', async () => {
    const onIdentity = vi.fn();
    make({ onIdentity });
    await sup!.context('acc_1');
    const r = onIdentity.mock.calls[0]![0];
    expect(r).toMatchObject({ account_id: 'acc_1', mode: 'headed' });
    expect(JSON.stringify(r)).not.toContain(dir);
  });
  it('close(): browser, profile, then display', async () => {
    make();
    await sup!.context('acc_1');
    events.length = 0;
    await sup!.close('acc_1');
    expect(events.indexOf('browser.close')).toBeLessThan(events.indexOf('profile.release'));
    expect(events.indexOf('profile.release')).toBeLessThan(events.indexOf('display.release'));
    expect(events.at(-1)).toBe('display.release');
    balanced();
  });
  it('display loss fences: display released last', async () => {
    make();
    await sup!.context('acc_1');
    events.length = 0;
    display.lose();
    await vi.waitFor(() => expect(display.releases).toBe(1));
    expect(events.at(-1)).toBe('display.release');
    expect(events).toContain('browser.close');
    expect(events.indexOf('browser.close')).toBeLessThan(events.indexOf('profile.release'));
  });
  it('an unexpected browser exit releases the display after the profile', async () => {
    make();
    const ctx = fakeContext();
    launchSpy.mockImplementationOnce((async () => ctx) as never);
    await sup!.context('acc_1');
    events.length = 0;
    ctx.handlers['close']!();
    await vi.waitFor(() => expect(display.releases).toBe(1));
    expect(events.indexOf('profile.release')).toBeLessThan(events.indexOf('display.release'));
  });
});

describe('fail closed, every throw point releases', () => {
  it('acquire throws: profile released, no display release', async () => {
    display.failAcquire = true;
    make();
    await expect(sup!.context('acc_1')).rejects.toThrow('acquire failed');
    expect(events).toContain('profile.release');
    expect(display.releases).toBe(0);
    expect(launchSpy).not.toHaveBeenCalled();
  });
  it('display verify fails', async () => {
    display.failVerify = true;
    make();
    await expect(sup!.context('acc_1')).rejects.toThrow('verify failed');
    expect(launchSpy).not.toHaveBeenCalled();
    expect(events).toContain('profile.release');
    balanced();
  });
  it('extension tree verify fails', async () => {
    vi.mocked(ext.verifyExtensionTree).mockRejectedValue(new Error('EXTENSION_INVALID'));
    make({ extension: spec });
    await expect(sup!.context('acc_1')).rejects.toThrow('EXTENSION_INVALID');
    expect(launchSpy).not.toHaveBeenCalled();
    balanced();
  });
  it('profile verify fails last, before launch', async () => {
    const g = { kind: 'kernel', claim: async () => ({ ...fakeLease(), verify: () => ({ ok: false, reason: 'gone' }) }) } as unknown as ProfileGuard;
    make({ guard: g });
    await expect(sup!.context('acc_1')).rejects.toThrow(ProfileOwnershipError);
    expect(launchSpy).not.toHaveBeenCalled();
    balanced();
  });
  it('launch throws', async () => {
    launchSpy.mockRejectedValueOnce(new Error('boom'));
    make();
    await expect(sup!.context('acc_1')).rejects.toThrow('boom');
    expect(events).toContain('profile.release');
    balanced();
  });
  it('extension validation fails after launch: close, profile, display, rethrow', async () => {
    vi.mocked(ext.validateLoadedExtension).mockRejectedValue(new Error('EXTENSION_NOT_LOADED'));
    make({ extension: spec });
    await expect(sup!.context('acc_1')).rejects.toThrow('EXTENSION_NOT_LOADED');
    const after = events.slice(events.indexOf('launch') + 1).filter((e) => e !== 'profile.verify');
    expect(after[0]).toBe('browser.close');
    expect(after.at(-1)).toBe('display.release');
    balanced();
  });
  it('browser identity unproven after launch: logs the diagnostic only, close, profile, display, rethrow', async () => {
    const diag: IdentityDiagnostic = {
      worker_pid: 100,
      lock: { state: 'pid', pid: 555, in_proc: true, descends_from_worker: true, has_type: false, exe_kind: 'headed' },
      accepted: 0,
      candidates: [
        {
          pid: 555, ppid: 100, comm: 'chrome', argv_fields: 1, match: 'none', is_lock_pid: true, exe_kind: 'headed',
          exact_marker: false, token_marker: false, has_type: false, descends_from_worker: true, ancestors: [{ pid: 100, comm: 'node' }],
        },
      ],
    };
    vi.mocked(collectBrowserIdentity).mockRejectedValueOnce(new BrowserIdentityError(diag));
    const logs: { level: string; msg: string; fields: unknown }[] = [];
    make({ logger: { log: (level: string, msg: string, fields?: unknown) => void logs.push({ level, msg, fields }) } as never });
    await expect(sup!.context('acc_1')).rejects.toMatchObject({ code: 'BROWSER_IDENTITY_UNPROVEN' });
    const after = events.slice(events.indexOf('launch') + 1).filter((e) => e !== 'profile.verify');
    const close = after.indexOf('browser.close');
    const prof = after.indexOf('profile.release');
    const disp = after.indexOf('display.release');
    expect(close).toBeGreaterThanOrEqual(0);
    expect(prof).toBeGreaterThan(close);
    expect(disp).toBeGreaterThan(prof);
    expect(vi.mocked(ext.validateLoadedExtension)).not.toHaveBeenCalled();
    balanced();
    const rec1 = logs.find((l) => l.msg === 'headed browser identity unproven');
    expect(rec1?.level).toBe('error');
    expect(rec1?.fields).toMatchObject({ worker_pid: 100, accepted: 0, lock: { pid: 555 } });
    const text = JSON.stringify(rec1?.fields);
    expect(text).not.toContain(dir);
    expect(text).not.toContain('/');
    expect(logs.some((l) => l.msg === 'headed browser identity')).toBe(false);
  });
  it('a refused claim never acquires a display', async () => {
    const g = { kind: 'kernel', claim: async () => { throw new ProfileOwnershipError('PROFILE_LOCKED' as never, 'x'); } } as unknown as ProfileGuard;
    make({ guard: g });
    await expect(sup!.context('acc_1')).rejects.toThrow();
    expect(display.acquires).toBe(0);
  });
  it('never launches headless', async () => {
    make();
    await sup!.context('acc_1');
    for (const c of launchSpy.mock.calls) expect((c[1] as unknown as { headless: boolean }).headless).toBe(false);
  });
});

describe('display handshake after launch (ADR-04)', () => {
  const rejectWith = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));
  it('the monitor fences when verify starts rejecting; MAYBE_SENT would be blocked', async () => {
    make();
    await sup!.context('acc_1');
    display.verifyImpl = rejectWith('HANDSHAKE_FAILED');
    await vi.waitFor(() => expect(display.releases).toBe(1));
    expect(sup!.state('acc_1')).toBe('STOPPED');
    expect(() => sup!.assertOwnership('acc_1')).toThrow(ProfileOwnershipError);
  });
  it('a not-ok result fences with DISPLAY_LOST when it has no code', async () => {
    make();
    await sup!.context('acc_1');
    display.verifyImpl = async () => ({ ok: false });
    await vi.waitFor(() => expect(display.releases).toBe(1));
    expect(() => sup!.assertOwnership('acc_1')).toThrow(ProfileOwnershipError);
    expect(events.some((e) => e === 'browser.close')).toBe(true);
  });
  it('keeps one verify in flight per entry', async () => {
    make();
    await sup!.context('acc_1');
    const before = display.verifyCalls;
    let release!: () => void;
    display.verifyImpl = () => new Promise((r) => (release = () => r({ ok: true })));
    await new Promise((r) => setTimeout(r, 150)); // many 20 ms ticks
    expect(display.verifyCalls - before).toBe(1);
    release();
    await vi.waitFor(() => expect(display.verifyCalls - before).toBeGreaterThan(1));
  });
  it('context() on an open entry with a failing verify throws and fences', async () => {
    make({ monitorMs: 60_000 });
    await sup!.context('acc_1');
    display.verifyImpl = rejectWith('AUTH_REJECTED');
    await expect(sup!.context('acc_1')).rejects.toBeInstanceOf(ProfileOwnershipError);
    await vi.waitFor(() => expect(display.releases).toBe(1));
    expect(sup!.state('acc_1')).toBe('STOPPED');
  });
  it('a late failure from an old entry does not fence a relaunched entry', async () => {
    make();
    await sup!.context('acc_1');
    let fail!: () => void;
    display.verifyImpl = () => new Promise((_, rej) => (fail = () => rej(new Error('late'))));
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    await sup!.close('acc_1');
    display.verifyImpl = null;
    await sup!.context('acc_1');
    fail();
    await new Promise((r) => setTimeout(r, 100));
    expect(sup!.isFenced('acc_1')).toBe(false);
    expect(display.releases).toBe(1); // only the first, closed, session
    expect(sup!.state('acc_1')).toBe('RUNNING');
    expect(() => sup!.assertOwnership('acc_1')).not.toThrow();
  });
});

describe('assertOwnership', () => {
  it('returns undefined, not a thenable', async () => {
    make();
    await sup!.context('acc_1');
    const r: void = sup!.assertOwnership('acc_1');
    expect(r).toBeUndefined();
  });
  it('a dead display throws and fences', async () => {
    make();
    await sup!.context('acc_1');
    display.alive = false;
    expect(() => sup!.assertOwnership('acc_1')).toThrow(ProfileOwnershipError);
    await vi.waitFor(() => expect(display.releases).toBe(1));
  });
  it('a failed last display verify throws and fences (blocks MAYBE_SENT)', async () => {
    make();
    await sup!.context('acc_1');
    display.lastV = { ok: false, code: 'HANDSHAKE_FAILED' };
    expect(() => sup!.assertOwnership('acc_1')).toThrow(/HANDSHAKE_FAILED/);
    await vi.waitFor(() => expect(display.releases).toBe(1));
  });
  it('NOT_AUTHORIZED refuses without fencing', async () => {
    let ok = true;
    make({ authorize: () => ok } as never);
    await sup!.context('acc_1');
    ok = false;
    expect(() => sup!.assertOwnership('acc_1')).toThrow(expect.objectContaining({ reason: 'NOT_AUTHORIZED' }));
    expect(sup!.isFenced('acc_1')).toBe(false);
  });
});
