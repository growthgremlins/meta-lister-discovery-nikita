import { mkdtemp, mkdir, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { BrowserContext, Worker } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { createExtensionBridge, type BridgeEnvelope } from '../src/worker/extension/bridge.js';
import {
  computeExtensionId,
  computeTreeSha256,
  ExtensionError,
  extensionHost,
  extensionLaunchArgs,
  validateLoadedExtension,
  verifyExtensionTree,
} from '../src/worker/extension/spec.js';
import { createAttemptScope, createInspectionScope, createTestScope } from '../src/worker/operator/scopes.js';
import {
  FIXTURE_DIR,
  FIXTURE_EXPECTED_ID,
  FIXTURE_TREE_SHA256,
  FIXTURE_VERSION,
  fixtureSpec,
  tightFixtureCopy,
} from './fixtures/extensions/cycle2-synthetic-constants.js';

// W2d (G10, 2026-11-16): the test user's umask is 0002, so a file created without an explicit mode is group-writable,
// and the extension tree check rightly rejects it. CI's umask is 0022 and hid this. On POSIX this whole file runs under
// umask 0002, so CI reproduces the G10 condition. Every tree the tests build or launch sets explicit modes.
const G10_UMASK = 0o002;
let savedUmask: number | undefined;
beforeAll(() => {
  if (process.platform !== 'win32') savedUmask = process.umask(G10_UMASK);
});
afterAll(() => {
  if (savedUmask !== undefined) process.umask(savedUmask);
});

type Behavior = (env: BridgeEnvelope, call: number) => Promise<unknown> | unknown;
function fakeWorker(url: string, behavior: Behavior) {
  const handlers = new Map<string, Array<() => void>>();
  let calls = 0;
  const w = {
    url: () => url,
    on: (ev: string, cb: () => void) => {
      handlers.set(ev, [...(handlers.get(ev) ?? []), cb]);
      return w;
    },
    emitClose: () => (handlers.get('close') ?? []).forEach((cb) => cb()),
    // Faithful to Playwright: a string is evaluated as an expression (never called with the argument; a function value
    // is not serialisable, so the result is undefined); a function is called with the argument inside the worker, where
    // the extension's globalThis.__dreidasHandle is the behavior.
    evaluate: async (fn: unknown, env: unknown) => {
      calls += 1;
      if (typeof fn === 'string') return undefined;
      const g = globalThis as unknown as { __dreidasHandle?: unknown };
      const prev = g.__dreidasHandle;
      g.__dreidasHandle = (e: unknown) => behavior(e as BridgeEnvelope, calls);
      try {
        return await (fn as (a: unknown) => unknown)(env);
      } finally {
        g.__dreidasHandle = prev;
      }
    },
    get calls() {
      return calls;
    },
  };
  return w;
}
const echo = (env: BridgeEnvelope, body: unknown = {}) => ({ ...env, body });
const ctx = {} as BrowserContext;
const scope = createTestScope();

describe('extension bridge: envelope, correlation, UNSUPPORTED, retry', () => {
  it('sends a v1 envelope with correlation id and nonce and returns the matching reply', async () => {
    let seen: BridgeEnvelope | undefined;
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => {
      seen = env;
      return echo(env, { pong: true });
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker });
    const r = await bridge.request(scope, 'ping', {});
    expect(seen).toMatchObject({ v: 1, kind: 'ping' });
    expect(seen!.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen!.nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(r.correlation_id).toBe(seen!.correlation_id);
    expect(r.body).toEqual({ pong: true });
    expect(bridge.id).toBe(FIXTURE_EXPECTED_ID);
    expect(bridge.version).toBe(FIXTURE_VERSION);
  });

  it('uses a fresh correlation id per request and rejects a reply with the wrong correlation or nonce', async () => {
    const ids: string[] = [];
    const w = fakeWorker('chrome-extension://x/sw.js', (env, n) => {
      ids.push(env.correlation_id);
      return n === 3 ? { ...env, correlation_id: 'other' } : n === 4 ? { ...env, nonce: 'bad' } : echo(env);
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker });
    await bridge.request(scope, 'ping', {});
    await bridge.request(scope, 'ping', {});
    expect(new Set(ids).size).toBe(2);
    await expect(bridge.request(scope, 'ping', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(bridge.request(scope, 'ping', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('regression: the evaluated handler is a real function, not a string (a string is never called by Playwright)', async () => {
    let seen: unknown;
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env));
    const orig = w.evaluate;
    w.evaluate = async (fn: unknown, env: unknown) => {
      seen = fn;
      return orig(fn, env);
    };
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker, retryDelayMs: 1 });
    await expect(bridge.request(scope, 'ping', {})).resolves.toMatchObject({ kind: 'ping' });
    expect(typeof seen).toBe('function');
    // the old string form would make the faithful fake return undefined, i.e. a reply that does not match the request
    const stringForm = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env));
    expect(await stringForm.evaluate('(env) => globalThis.__dreidasHandle(env)', {})).toBeUndefined();
  });

  it('maps an UNSUPPORTED reply to ExtensionError and sends it exactly once', async () => {
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env, { error: 'UNSUPPORTED' }));
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker, retryDelayMs: 1 });
    await expect(bridge.request(scope, 'read_state', {})).rejects.toMatchObject({ name: 'ExtensionError', code: 'UNSUPPORTED' });
    expect(w.calls).toBe(1);
  });

  it('retries a read kind once after a service worker restart, 500 ms apart', async () => {
    const times: number[] = [];
    const w = fakeWorker('chrome-extension://x/sw.js', (env, n) => {
      times.push(Date.now());
      if (n === 1) throw new Error('Target closed');
      return echo(env, { ok: true });
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker });
    const r = await bridge.request(scope, 'read_state', {});
    expect(r.body).toEqual({ ok: true });
    expect(w.calls).toBe(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(450);
  });

  it('makes at most 2 attempts and then surfaces SW_RESTARTED', async () => {
    const w = fakeWorker('chrome-extension://x/sw.js', () => {
      throw new Error('Target closed');
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker, retryDelayMs: 1 });
    await expect(bridge.request(scope, 'ping', {})).rejects.toMatchObject({ code: 'SW_RESTARTED' });
    expect(w.calls).toBe(2);
  });

  it('does not retry a timeout or an unrelated error', async () => {
    const slow = fakeWorker('chrome-extension://x/sw.js', () => new Promise(() => undefined));
    const b1 = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => slow as unknown as Worker, retryDelayMs: 1 });
    await expect(b1.request(scope, 'ping', {}, 20)).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT' });
    expect(slow.calls).toBe(1);
    const bad = fakeWorker('chrome-extension://x/sw.js', () => {
      throw new Error('boom');
    });
    const b2 = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => bad as unknown as Worker, retryDelayMs: 1 });
    await expect(b2.request(scope, 'ping', {})).rejects.toThrow('boom');
    expect(bad.calls).toBe(1);
  });

  it('a stopped worker that really restarted (new boot id) is woken, reported as SW_RESTARTED and a read retries once', async () => {
    let woke = 0;
    let boot = 'B1';
    let pings = 0;
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => {
      if (env.kind === 'read_state') return echo(env, { boot_id: boot });
      pings += 1;
      if (pings === 1) return new Promise(() => undefined);
      return echo(env, { back: true });
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => w as unknown as Worker,
      retryDelayMs: 1,
      wakeOnTimeout: async () => void ((woke += 1), (boot = 'B2')),
    });
    const r = await bridge.request(scope, 'ping', {}, 20);
    expect(r.body).toEqual({ back: true });
    expect(woke).toBe(1);
    expect(pings).toBe(2);
  });

  it('a stopped worker that returns as a different handle also counts as restart evidence', async () => {
    const first = fakeWorker('chrome-extension://x/sw.js', (env) => (env.kind === 'ping' ? new Promise(() => undefined) : echo(env, { boot_id: 'B1' })));
    const second = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env, env.kind === 'ping' ? { pong: true } : { boot_id: 'B1' }));
    let acquired = 0;
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => (++acquired <= 1 ? first : second) as unknown as Worker,
      retryDelayMs: 1,
      wakeOnTimeout: async () => undefined,
    });
    // after the timeout acquire returns the second handle
    const r = await bridge.request(scope, 'ping', {}, 20);
    expect(r.body).toEqual({ pong: true });
  });

  it('a hung worker that is woken but keeps the same handle and boot id is attempted exactly once, then BRIDGE_TIMEOUT', async () => {
    let pings = 0;
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => {
      if (env.kind === 'ping') {
        pings += 1;
        return new Promise(() => undefined);
      }
      return echo(env, { boot_id: 'B1' });
    });
    let woke = 0;
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => w as unknown as Worker,
      retryDelayMs: 1,
      wakeOnTimeout: async () => void (woke += 1),
    });
    await expect(bridge.request(scope, 'ping', {}, 20)).rejects.toMatchObject({ code: 'BRIDGE_TIMEOUT' });
    expect(pings).toBe(1);
    expect(woke).toBe(1);
  });

  it('re-acquires the worker after its close event', async () => {
    const first = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env));
    const second = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env, { second: true }));
    let n = 0;
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => (++n === 1 ? first : second) as unknown as Worker,
    });
    await bridge.request(scope, 'ping', {});
    first.emitClose();
    const r = await bridge.request(scope, 'ping', {});
    expect(r.body).toEqual({ second: true });
    expect(n).toBe(2);
  });

  it('rejects scopes other than inspection or test, and rejects action kinds at compile time', async () => {
    const w = fakeWorker('chrome-extension://x/sw.js', (env) => echo(env));
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker });
    await expect(bridge.request(createInspectionScope(), 'ping', {})).resolves.toBeDefined();
    await expect(bridge.request(createAttemptScope('j', 1) as never, 'ping', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(bridge.request({} as never, 'ping', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    // @ts-expect-error a non-idempotent (action) kind is not part of IdempotentKind
    await bridge.request(scope, 'click_listing', {}).catch(() => undefined);
    expect(w.calls).toBeLessThanOrEqual(2);
  });
});

describe('validateLoadedExtension with fakes', () => {
  const fakeCtx = (workers: unknown[]) =>
    ({ serviceWorkers: () => workers, waitForEvent: () => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10)) }) as unknown as BrowserContext;
  const sw = (host: string, version: string) =>
    ({ url: () => `chrome-extension://${host}/background.js`, evaluate: async () => version }) as unknown as Worker;

  it('accepts the expected id and version', async () => {
    await expect(validateLoadedExtension(fakeCtx([sw(FIXTURE_EXPECTED_ID, FIXTURE_VERSION)]), fixtureSpec())).resolves.toBeDefined();
  });
  it('fails closed on a different id, a version mismatch, or no worker', async () => {
    await expect(validateLoadedExtension(fakeCtx([sw('zzzz', FIXTURE_VERSION)]), fixtureSpec())).rejects.toMatchObject({ code: 'EXTENSION_NOT_LOADED' });
    await expect(validateLoadedExtension(fakeCtx([sw(FIXTURE_EXPECTED_ID, '9.9.9')]), fixtureSpec())).rejects.toMatchObject({ code: 'EXTENSION_VERSION_MISMATCH' });
    await expect(validateLoadedExtension(fakeCtx([]), fixtureSpec({ serviceWorkerTimeoutMs: 50 }))).rejects.toMatchObject({ code: 'EXTENSION_NOT_LOADED' });
  });
  // A stopped (idle-terminated) service worker can stay in context.serviceWorkers(); its evaluate never settles.
  const stale = (host: string) =>
    ({ url: () => `chrome-extension://${host}/background.js`, evaluate: () => new Promise(() => undefined) }) as unknown as Worker;
  it('a worker that never answers fails closed within the bound instead of hanging', async () => {
    const t0 = Date.now();
    await expect(validateLoadedExtension(fakeCtx([stale(FIXTURE_EXPECTED_ID)]), fixtureSpec({ serviceWorkerTimeoutMs: 100 }))).rejects.toMatchObject({ code: 'EXTENSION_NOT_LOADED' });
    expect(Date.now() - t0).toBeLessThan(5000);
  });
  it('with a wake hook it wakes once and validates the fresh worker', async () => {
    const workers: unknown[] = [stale(FIXTURE_EXPECTED_ID)];
    let wakes = 0;
    const wake = async () => {
      wakes += 1;
      workers.splice(0, workers.length, sw(FIXTURE_EXPECTED_ID, FIXTURE_VERSION));
    };
    const w = await validateLoadedExtension(fakeCtx(workers), fixtureSpec({ serviceWorkerTimeoutMs: 100 }), { wake });
    expect(await w.evaluate(() => undefined)).toBe(FIXTURE_VERSION);
    expect(wakes).toBe(1);
  });
  it('with a wake hook that does not help it still fails closed after one wake', async () => {
    let wakes = 0;
    await expect(
      validateLoadedExtension(fakeCtx([stale(FIXTURE_EXPECTED_ID)]), fixtureSpec({ serviceWorkerTimeoutMs: 100 }), { wake: async () => { wakes += 1; } }),
    ).rejects.toMatchObject({ code: 'EXTENSION_NOT_LOADED' });
    expect(wakes).toBe(1);
  });
});

describe('extension spec helpers', () => {
  it('launch args name exactly the pinned directory', () => {
    expect(extensionLaunchArgs(fixtureSpec())).toEqual([`--disable-extensions-except=${FIXTURE_DIR}`, `--load-extension=${FIXTURE_DIR}`]);
  });
  it('the fixture key derives the expected id', async () => {
    const { readFile } = await import('node:fs/promises');
    const m = JSON.parse(await readFile(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8')) as { key: string };
    expect(computeExtensionId(m.key)).toBe(FIXTURE_EXPECTED_ID);
  });
  it('the committed fixture tree matches its pinned hash (checked on a copy with explicit modes)', async () => {
    const t = tightFixtureCopy();
    try {
      expect(await computeTreeSha256(t.dir)).toBe(FIXTURE_TREE_SHA256);
      await expect(verifyExtensionTree(fixtureSpec({ dir: t.dir }))).resolves.toBeUndefined();
    } finally {
      t.remove();
    }
  });
  it('the manifest has no forbidden permissions or strings', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const raw = await readFile(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8');
    for (const bad of ['nativeMessaging', 'debugger', 'externally_connectable', '<all_urls>', 'cookies', 'webRequest', 'update_url']) {
      expect(raw).not.toContain(bad);
    }
    for (const f of await readdir(FIXTURE_DIR)) {
      const text = (await readFile(path.join(FIXTURE_DIR, f), 'utf8')).toLowerCase();
      for (const s of ['facebook', 'fb.com', 'messenger.com']) expect(text).not.toContain(s);
    }
  });
});

describe('F11 extension tree checks on temp dirs', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  const mk = async (manifest: unknown = { manifest_version: 3, name: 'x', version: '1' }) => {
    const d = await mkdtemp(path.join(tmpdir(), 'dreidas-ext-'));
    dirs.push(d);
    await writeFile(path.join(d, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest), { mode: 0o644 });
    await writeFile(path.join(d, 'a.js'), 'x', { mode: 0o644 });
    return d;
  };
  const spec = async (d: string) => fixtureSpec({ dir: d, treeSha256: await computeTreeSha256(d) });

  it('accepts an intact tree and rejects a one-byte change', async () => {
    const d = await mk();
    const s = await spec(d);
    await expect(verifyExtensionTree(s)).resolves.toBeUndefined();
    await writeFile(path.join(d, 'a.js'), 'y');
    await expect(verifyExtensionTree(s)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('covers hidden files and added files', async () => {
    const d = await mk();
    const s = await spec(d);
    await writeFile(path.join(d, '.hidden'), 'h', { mode: 0o644 });
    await expect(verifyExtensionTree(s)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('is stable across directory creation order and covers nested files', async () => {
    const d = await mk();
    await mkdir(path.join(d, 'sub'), { mode: 0o755 });
    await writeFile(path.join(d, 'sub', 'b.js'), 'b', { mode: 0o644 });
    const h1 = await computeTreeSha256(d);
    expect(await computeTreeSha256(d)).toBe(h1);
    await writeFile(path.join(d, 'sub', 'b.js'), 'c');
    expect(await computeTreeSha256(d)).not.toBe(h1);
  });
  it('rejects a missing, malformed or non-MV3 manifest, and a missing directory', async () => {
    const v2 = await mk({ manifest_version: 2 });
    await expect(verifyExtensionTree(await spec(v2))).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
    const bad = await mk('{not json');
    await expect(verifyExtensionTree(await spec(bad))).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
    const none = await mk();
    const s = await spec(none);
    await rm(path.join(none, 'manifest.json'));
    await expect(verifyExtensionTree(s)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
    await expect(verifyExtensionTree(fixtureSpec({ dir: path.join(none, 'nope') }))).rejects.toBeInstanceOf(ExtensionError);
  });
  it('rejects a symlink inside the tree (NOT RUN where the OS refuses symlinks)', async (ctxt) => {
    const d = await mk();
    const s = await spec(d);
    try {
      await symlink(path.join(d, 'a.js'), path.join(d, 'link.js'));
    } catch (err) {
      console.log(`NOT RUN: symlink creation refused on this OS (${(err as NodeJS.ErrnoException).code})`);
      ctxt.skip();
      return;
    }
    await expect(verifyExtensionTree(s)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('rejects an extension root that is a symlink (NOT RUN where refused)', async (ctxt) => {
    const d = await mk();
    const link = path.join(await mkdtemp(path.join(tmpdir(), 'dreidas-ext-link-')), 'root');
    dirs.push(path.dirname(link));
    try {
      await symlink(d, link, 'dir');
    } catch (err) {
      console.log(`NOT RUN: directory symlink refused on this OS (${(err as NodeJS.ErrnoException).code})`);
      ctxt.skip();
      return;
    }
    await expect(verifyExtensionTree({ ...(await spec(d)), dir: link })).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('rejects a group/other-writable entry on POSIX (NOT RUN on Windows)', async (ctxt) => {
    if (process.platform === 'win32') {
      console.log('NOT RUN: POSIX file modes carry no meaning on Windows');
      ctxt.skip();
      return;
    }
    const d = await mk();
    const s = await spec(d);
    await chmod(path.join(d, 'a.js'), 0o666);
    await expect(verifyExtensionTree(s)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('W2d regression: under umask 0002 a file written without a mode is group-writable and rejected (NOT RUN on Windows)', async (ctxt) => {
    if (process.platform === 'win32') {
      console.log('NOT RUN: POSIX file modes carry no meaning on Windows');
      ctxt.skip();
      return;
    }
    const d = await mk();
    const s = await spec(d);
    await writeFile(path.join(d, 'loose.js'), 'z');
    // Proves this file really runs under the G10 umask, so the explicit modes above are what keep the other trees valid.
    expect((await stat(path.join(d, 'loose.js'))).mode & 0o022).toBe(0o020);
    await expect(verifyExtensionTree(s)).rejects.toThrow(/writable by group or others: loose\.js/);
  });
});

// Headed evidence (spec ADR-10): a real headed Chromium on a real Xvfb with the kernel profile guard. Prints
// `HEADED TESTS: NOT RUN (...)` where that is impossible (W); a failed launch fails every test here.
headedDescribe('headed extension evidence (real Xvfb, kernel guard, synthetic extension)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }
  let locks: ProvisionedLockRoot;
  let root: string;
  let runtimeDir: string;
  let profiles: string;
  let display: RecordingDisplay;
  let identities: BrowserIdentityReport[];
  let sup: BrowserSupervisor;
  let server: http.Server;
  let port: number;
  // The committed fixture, copied with explicit modes (a umask-0002 checkout is group-writable; see tightFixtureCopy).
  let fixture: { dir: string; remove: () => void } | undefined;
  const ext = () => fixtureSpec({ dir: fixture!.dir });
  const ACC = 'acc_ext';
  const supervisor = (): BrowserSupervisor =>
    new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display,
      extension: ext(),
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
      monitorMs: 200,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
      onIdentity: (r) => void identities.push(r),
    });

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-ext-'));
    runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    display = new RecordingDisplay({ runtimeDir });
    await display.reconcileOrphans();
    identities = [];
    server = http.createServer((_q, r) => r.end('<!doctype html><title>fx</title><body>fixture page</body>'));
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    port = (server.address() as { port: number }).port;
    fixture = tightFixtureCopy();
    sup = supervisor();
  }, 60_000);
  afterAll(async () => {
    await sup?.closeAll().catch(() => undefined);
    await new Promise((r) => server?.close(() => r(undefined)));
    await display?.reconcileOrphans().catch(() => undefined);
    locks?.remove();
    fixture?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('launch proof: pinned headed chrome on the lease display, extension id = host = expected, version matches', async () => {
    const ctx = await sup.context(ACC);
    const lease = display.seen.at(-1)!;
    const report = identities.at(-1)!;
    expect(report.browser_pid, 'the browser must have launched').toBeTruthy();
    await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
    const worker = await validateLoadedExtension(ctx, ext());
    expect(extensionHost(worker.url())).toBe(FIXTURE_EXPECTED_ID);
    const bridge = await createExtensionBridge(ctx, ext());
    const v = await bridge.request(createInspectionScope(), 'version', {});
    expect(v.body).toEqual({ version: FIXTURE_VERSION });
    expect(bridge.id).toBe(FIXTURE_EXPECTED_ID);
  }, 90_000);

  it('F12: ServiceWorker.stopAllWorkers, then the next read recovers with a changed boot id', async () => {
    const ctx = await sup.context(ACC);
    const bridge = await createExtensionBridge(ctx, ext());
    const insp = createInspectionScope();
    const before = (await bridge.request(insp, 'read_state', {})).body as { boot_id: string };
    const page = await ctx.newPage();
    try {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      await new Promise((r) => setTimeout(r, 700));
      const after = (await bridge.request(insp, 'read_state', {}, 2000)).body as { boot_id: string };
      expect(typeof before.boot_id).toBe('string');
      expect(after.boot_id).not.toBe(before.boot_id);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('U10: the content script is injected on http://127.0.0.1 and not on http://localhost', async () => {
    const ctx = await sup.context(ACC);
    const page = await ctx.newPage();
    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() => document.documentElement.getAttribute('data-dreidas-fixture') === '1', undefined, { timeout: 5000 });
      await page.goto(`http://localhost:${port}/`, { timeout: 10_000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
      expect(await page.evaluate(() => document.documentElement.getAttribute('data-dreidas-fixture'))).toBeNull();
    } finally {
      await page.close();
    }
  }, 60_000);

  it('persistence: closing and relaunching the same profile gives the same extension id and version', async () => {
    const first = (await validateLoadedExtension(await sup.context(ACC), ext())).url();
    await sup.close(ACC);
    sup = supervisor();
    const ctx = await sup.context(ACC);
    const worker = await validateLoadedExtension(ctx, ext());
    expect(extensionHost(worker.url())).toBe(extensionHost(first));
    expect(extensionHost(worker.url())).toBe(FIXTURE_EXPECTED_ID);
    const bridge = await createExtensionBridge(ctx, ext());
    expect((await bridge.request(createInspectionScope(), 'version', {})).body).toEqual({ version: FIXTURE_VERSION });
  }, 120_000);
});
