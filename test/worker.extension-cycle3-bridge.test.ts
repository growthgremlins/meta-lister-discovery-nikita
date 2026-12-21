import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { BrowserContext, Worker } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import type { AccountTarget, ListingPackage } from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { createExtensionTestmarketAdapter } from '../src/worker/adapters/extension_testmarket.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import { SessionLostError, type AdapterContext } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { acquireExtensionWorker, ActionOutcomeUnknownError, createExtensionBridge, wakeExtensionWorker, type ExtensionBridge } from '../src/worker/extension/bridge.js';
import { createExtensionBridgeProvider, ExtensionNotReadyError } from '../src/worker/extension/provider.js';
import { computeExtensionId, computeTreeSha256, verifyExtensionTree } from '../src/worker/extension/spec.js';
import { createAttemptScope, createInspectionScope } from '../src/worker/operator/scopes.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { fixtureSignIn } from './helpers/enroll.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import {
  bridgeFixtureSpec,
  BRIDGE_FIXTURE_DIR,
  BRIDGE_FIXTURE_EXPECTED_ID,
  BRIDGE_FIXTURE_TREE_SHA256,
} from './fixtures/extensions/cycle3-bridge-constants.js';

// Runs everywhere (Windows included): pinned facts about the committed cycle3-bridge fixture, mirroring the cycle2
// checks in worker.extension-bridge.test.ts. A change to the fixture must update the constants deliberately.
describe('cycle3-bridge fixture pinned facts (no browser)', () => {
  const manifest = async () =>
    JSON.parse(await readFile(path.join(BRIDGE_FIXTURE_DIR, 'manifest.json'), 'utf8')) as {
      key: string;
      permissions: string[];
      host_permissions: string[];
      optional_permissions?: unknown;
      optional_host_permissions?: unknown;
      content_scripts?: unknown;
    };
  it('the committed tree matches its pinned hash and passes the tree checks', async () => {
    expect(await computeTreeSha256(BRIDGE_FIXTURE_DIR)).toBe(BRIDGE_FIXTURE_TREE_SHA256);
    await expect(verifyExtensionTree(bridgeFixtureSpec())).resolves.toBeUndefined();
  });
  it('the manifest key derives the pinned id', async () => {
    expect(computeExtensionId((await manifest()).key)).toBe(BRIDGE_FIXTURE_EXPECTED_ID);
  });
  it('the permissions are exactly the expected set and none is forbidden', async () => {
    const m = await manifest();
    expect([...m.permissions].sort()).toEqual(['scripting', 'storage', 'tabs']);
    expect(m.host_permissions).toEqual(['http://127.0.0.1/*']);
    const raw = await readFile(path.join(BRIDGE_FIXTURE_DIR, 'manifest.json'), 'utf8');
    for (const bad of ['nativeMessaging', 'debugger', 'externally_connectable', '<all_urls>', 'cookies', 'webRequest', 'update_url']) {
      expect(raw).not.toContain(bad);
    }
    expect(m.optional_permissions).toBeUndefined();
    expect(m.optional_host_permissions).toBeUndefined();
    expect(m.content_scripts).toBeUndefined();
  });
  it('no fixture file mentions a real marketplace host', async () => {
    const entries = (await readdir(BRIDGE_FIXTURE_DIR, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      const f = path.join(e.parentPath, e.name);
      const text = (await readFile(f)).toString('latin1').toLowerCase(); // latin1: every byte maps, so a binary file cannot slip through
      for (const s of ['facebook', 'fb.com', 'messenger.com']) expect(text, `${f} mentions ${s}`).not.toContain(s);
    }
  });
});

// Module-level so it runs on every platform. The worker is acquired first (acquireExtensionWorker has its own
// timeouts, up to about 10 s); only then does the timer start, and only the evaluate is raced. Every promise made here
// has a handler on every path (the timer promise via the race, the evaluate also via a no-op catch so a late rejection
// after the timeout is not unhandled), and the timer is cleared on every path.
async function boundedAfterAcquire<W, R>(
  acquire: () => Promise<W>,
  run: (w: W) => Promise<R>,
  ms: number,
  makeTimeoutError: () => Error,
): Promise<R> {
  const worker = await acquire();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(makeTimeoutError()), ms);
  });
  const running = Promise.resolve().then(() => run(worker));
  running.catch(() => undefined);
  try {
    return await Promise.race([running, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

class EvalTimeoutError extends Error {
  override name = 'EvalTimeoutError';
}

describe('boundedAfterAcquire (no browser)', () => {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const timeoutError = () => new EvalTimeoutError('evaluate timed out');
  /** Runs the body and returns the unhandled rejections seen, after a short real wait for them to surface. */
  const unhandledDuring = async (body: () => Promise<void>, settleMs: number): Promise<unknown[]> => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => void seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await body();
      await sleep(settleMs);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    return seen;
  };

  it('a slow acquire (longer than the bound) followed by a fast run resolves with no unhandled rejection', async () => {
    let result: string | undefined;
    const seen = await unhandledDuring(async () => {
      result = await boundedAfterAcquire(
        async () => {
          await sleep(150);
          return 'w';
        },
        async (w) => `ran:${w}`,
        50,
        timeoutError,
      );
    }, 200);
    expect(result).toBe('ran:w');
    expect(seen).toEqual([]);
  });

  it('a run that never settles rejects with the timeout error type', async () => {
    const err = await boundedAfterAcquire(async () => 'w', () => new Promise<never>(() => undefined), 50, timeoutError).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EvalTimeoutError);
    expect((err as Error).name).toBe('EvalTimeoutError');
  });

  it('a run that rejects late, after the timeout, leaves no unhandled rejection', async () => {
    let err: unknown;
    const seen = await unhandledDuring(async () => {
      err = await boundedAfterAcquire(
        async () => 'w',
        () => new Promise<never>((_, rej) => setTimeout(() => rej(new Error('late failure')), 150)),
        50,
        timeoutError,
      ).then(
        () => null,
        (e: unknown) => e,
      );
    }, 250);
    expect(err).toBeInstanceOf(EvalTimeoutError);
    expect(seen).toEqual([]);
  });
});

// Headed evidence (spec ADR-10): the P4 adapter drives our own TestMarket through a real extension (synthetic
// cycle3-bridge fixture) in real headed Chromium on Xvfb. TestMarket only; no real host, no key material.
headedDescribe('headed cycle3 bridge (real Xvfb, kernel guard, synthetic bridge extension, TestMarket)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }
  const ACC = 'acc_c3b';
  let locks: ProvisionedLockRoot;
  let root: string;
  let profiles: string;
  let display: RecordingDisplay;
  let identities: BrowserIdentityReport[];
  let sup: BrowserSupervisor;
  let tm: TestmarketServer;
  let bridge: ExtensionBridge;
  let context: BrowserContext;
  const adapter = createExtensionTestmarketAdapter({ pollIntervalMs: 100, deadlineMs: 20_000 });
  const account = (): AccountTarget => ({ account_id: ACC, platform: 'testmarket', platform_base_url: tm.url, expected_handle: 'c3.seller' });
  const pkg = (o: Partial<ListingPackage> = {}): ListingPackage => ({
    listing_id: 'lst_c3', vehicle_id: 'veh_c3', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'C3001',
    year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', mileage: 42115, price_usd: 23995, title: '2021 Toyota Camry SE',
    description: 'One owner.', photos: [], ...o,
  });
  const ctx = async (b: ExtensionBridge, jobId: string): Promise<AdapterContext> => ({
    page: await sup.page(ACC),
    account: account(),
    photoBytes: async () => Buffer.alloc(0),
    extension: { bridge: b, scope: createAttemptScope(jobId, 1) },
  });
  const owned = (vin: string) => {
    const user = tm.store.findUserByUsername('c3.seller')!;
    return tm.store.listingsOwnedBy(user.userId).filter((l) => l.vin === vin);
  };

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-c3b-'));
    const runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    display = new RecordingDisplay({ runtimeDir });
    await display.reconcileOrphans();
    identities = [];
    tm = await createTestmarketServer({ controlToken: 'c3-bridge-control' });
    tm.store.createUser({ username: 'c3.seller', password: 'pw-c3-seller' });
    sup = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display,
      extension: bridgeFixtureSpec(),
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
      monitorMs: 200,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
      onIdentity: (r) => void identities.push(r),
    });
    context = await sup.context(ACC);
    const report = identities.at(-1)!;
    expect(report.browser_pid, 'the browser must have launched').toBeTruthy();
    await launchProof({ pid: report.browser_pid, lease: display.seen.at(-1)!, verify: () => display.seen.at(-1)!.verify() as Promise<{ ok: true }> });
    await fixtureSignIn(await sup.page(ACC), tm.url, 'c3.seller', 'pw-c3-seller'); // leaves a 127.0.0.1 tab open
    bridge = await createExtensionBridge(context, bridgeFixtureSpec());
  }, 120_000);
  afterAll(async () => {
    await sup?.closeAll().catch(() => undefined);
    await tm?.close().catch(() => undefined);
    await display?.reconcileOrphans().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('the bridge fixture loads with the expected id and answers version and key.status', async () => {
    expect(bridge.id).toBe(BRIDGE_FIXTURE_EXPECTED_ID);
    const v = await bridge.request(createInspectionScope(), 'version', {});
    expect(v.body).toMatchObject({ version: '0.0.4' });
    expect((await bridge.request(createInspectionScope(), 'key.status', {})).body).toEqual({ state: 'absent' });
  }, 60_000);

  // Test-only knob: the fixture reads a state word from chrome.storage.local (never a key; it holds none).
  // A stopped worker can stay listed while evaluate hangs, or drop out of the list (bridge.ts), so the worker comes from
  // acquireExtensionWorker (finds it, or wakes it once if missing) and every evaluate is bounded. On a timeout the worker
  // is woken the way the bridge does (wakeExtensionWorker) and the call is retried once, then a clear error.
  const EVAL_MS = 5_000;
  type StorageLocal = {
    set(v: object): Promise<void>;
    remove(k: string): Promise<void>;
    get(k: string): Promise<Record<string, unknown>>;
  };
  // Real functions evaluated in the service worker: no helpers, no closures over test scope.
  const writeKnob = (v: unknown): Promise<void> => {
    const local = (globalThis as unknown as { chrome: { storage: { local: StorageLocal } } }).chrome.storage.local;
    return v === null ? local.remove('fixtureKeyState') : local.set({ fixtureKeyState: v });
  };
  const readKnob = async (): Promise<unknown> => {
    const local = (globalThis as unknown as { chrome: { storage: { local: StorageLocal } } }).chrome.storage.local;
    return (await local.get('fixtureKeyState')).fixtureKeyState;
  };
  const evalBounded = <R>(run: (w: Worker) => Promise<R>): Promise<R> =>
    boundedAfterAcquire(
      () => acquireExtensionWorker(context, bridgeFixtureSpec()),
      run,
      EVAL_MS,
      () => new EvalTimeoutError(`fixture service worker evaluate timed out after ${EVAL_MS} ms`),
    );
  const evalWithWake = async <R>(run: (w: Worker) => Promise<R>): Promise<R> => {
    try {
      return await evalBounded(run);
    } catch (first) {
      if (!(first instanceof EvalTimeoutError)) throw first;
      await wakeExtensionWorker(context, bridgeFixtureSpec());
      try {
        return await evalBounded(run);
      } catch (second) {
        throw new Error(`fixture key state could not be reached even after waking the worker: ${String(second)}`);
      }
    }
  };
  const setFixtureValue = (value: unknown): Promise<void> => evalWithWake((w) => w.evaluate(writeKnob, value));
  /** Reads fixtureKeyState back from chrome.storage.local (undefined when nothing is stored). */
  const readFixtureValue = (): Promise<unknown> => evalWithWake((w) => w.evaluate(readKnob));
  /**
   * Sets the knob, verifies by read-back that the stored value is the one written (so a no-op write cannot let a test
   * pass vacuously), runs the body, always clears it. A cleanup failure never masks the body's own error: the original
   * is what is thrown, the cleanup failure is attached as its cause (if it has none) and noted on stderr. The knob
   * value is never logged.
   */
  const withFixtureKeyState = async (value: unknown, body: () => Promise<void>): Promise<void> => {
    let failed = false;
    let original: unknown;
    try {
      await setFixtureValue(value);
      // isDeepStrictEqual + a fixed message: vitest's expected/received diff would print the knob value.
      const same = isDeepStrictEqual(await readFixtureValue(), value === null ? undefined : value);
      expect(same, 'the knob write must be visible in chrome.storage.local').toBe(true);
      await body();
    } catch (e) {
      failed = true;
      original = e;
      throw e;
    } finally {
      try {
        await setFixtureValue(null);
      } catch (cleanup) {
        if (!failed) throw cleanup;
        console.error('cycle3-bridge test: clearing fixtureKeyState failed after the test body failed');
        try {
          if (original instanceof Error && original.cause === undefined) original.cause = cleanup;
        } catch {
          /* keep the original (e.g. a frozen error) */
        }
      }
    }
  };

  it('provider end to end: a valid key state returns a bridge that answers reads', async () => {
    await withFixtureKeyState('valid', async () => {
      const provider = createExtensionBridgeProvider({ contextFor: async () => context, spec: bridgeFixtureSpec() });
      const got = await provider(ACC);
      expect(got.id).toBe(BRIDGE_FIXTURE_EXPECTED_ID);
      expect((await got.request(createInspectionScope(), 'ping', {})).body).toEqual({ pong: true });
      expect((await got.request(createInspectionScope(), 'key.status', {})).body).toEqual({ state: 'valid' });
    });
  }, 60_000);

  it('key.status refuses a stored string that is not on its list and never echoes it', async () => {
    await withFixtureKeyState('ABCD-1234-EFGH', async () => {
      const reply = await bridge.request(createInspectionScope(), 'key.status', {});
      expect(reply.body).toEqual({ state: 'absent' });
      expect(JSON.stringify(reply)).not.toContain('ABCD-1234-EFGH');
    });
  }, 60_000);

  it('key.status refuses a stored object that is not on its list and never echoes it', async () => {
    await withFixtureKeyState({ token: 'ABCD-1234-EFGH' }, async () => {
      const reply = await bridge.request(createInspectionScope(), 'key.status', {});
      expect(reply.body).toEqual({ state: 'absent' });
      expect(JSON.stringify(reply)).not.toContain('ABCD-1234-EFGH');
    });
  }, 60_000);

  it('provider end to end: a revoked key state is final KEY_REVOKED', async () => {
    await withFixtureKeyState('revoked', async () => {
      const provider = createExtensionBridgeProvider({ contextFor: async () => context, spec: bridgeFixtureSpec() });
      const err = await provider(ACC).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(ExtensionNotReadyError);
      expect([(err as ExtensionNotReadyError).code, (err as ExtensionNotReadyError).final]).toEqual(['KEY_REVOKED', true]);
    });
  }, 60_000);

  it('create through the adapter publishes on TestMarket and the page read verifies it', async () => {
    const c = await ctx(bridge, 'job-c3-create');
    await adapter.createListing(c, pkg());
    const found = await adapter.findListing(c, pkg());
    expect(found?.fields.vin).toBe(pkg().vin);
    expect(owned(pkg().vin)).toHaveLength(1);
  }, 90_000);

  it('the same attempt_id sent again never creates a second listing', async () => {
    // Fresh AttemptScope (the once-only scope is consumed), identical job_id and attempt_no, hence identical attempt_id.
    const c = await ctx(bridge, 'job-c3-create');
    await adapter.createListing(c, pkg());
    expect(owned(pkg().vin)).toHaveLength(1);
  }, 90_000);

  it('a forced publish_unconfirmed ends UNKNOWN and is not retried', async () => {
    const forcing = new Proxy(bridge, {
      get: (target, prop) =>
        prop === 'act'
          ? (scope: never, kind: never, body: Record<string, unknown>) => target.act(scope, kind, { ...body, force: 'publish_unconfirmed' })
          : Reflect.get(target, prop),
    }) as ExtensionBridge;
    const other = pkg({ vin: '2T1BURHE0JC034461', stock_number: 'C3002' });
    const c = await ctx(forcing, 'job-c3-unconfirmed');
    await expect(adapter.createListing(c, other)).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    // The fixture submitted but never confirmed; the adapter reports UNKNOWN and does not act again.
    expect(owned(other.vin).length).toBeLessThanOrEqual(1);
  }, 90_000);

  it('inbox.read through the adapter returns what the page read returns, and a forced state is a SessionLostError', async () => {
    const c = await ctx(bridge, 'job-c3-inbox');
    const seeded = pkg({ vin: '3FAHP0HA6AR123456', stock_number: 'C3003' });
    await adapter.createListing(c, seeded);
    const listing = owned(seeded.vin)[0]!;
    const first = tm.store.addBuyerMessage({ listingId: listing.listingId, buyerName: 'Jane Buyer', body: 'Is it still available?' });
    tm.store.addMessage(first.threadId, 'SELLER', 'Yes, come by today.');
    const viaExt = createExtensionTestmarketAdapter({ inboxVia: 'extension' });
    const readCtx: AdapterContext = { ...(await ctx(bridge, 'job-c3-inbox-read')), extensionRead: { bridge } };
    delete readCtx.extension;
    const fromPage = await testmarketAdapter.readInbox(readCtx);
    expect(fromPage.length).toBeGreaterThanOrEqual(1);
    expect(await viaExt.readInbox(readCtx)).toEqual(fromPage);

    // Evaluated in the service worker: self-contained, no closures.
    const writeInboxKnob = (v: unknown): Promise<void> => {
      const local = (globalThis as unknown as { chrome: { storage: { local: StorageLocal } } }).chrome.storage.local;
      return v === null ? local.remove('fixtureInboxState') : local.set({ fixtureInboxState: v });
    };
    try {
      await evalWithWake((w) => w.evaluate(writeInboxKnob, 'challenged'));
      const err = await viaExt.readInbox(readCtx).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(SessionLostError);
      expect((err as SessionLostError).state).toBe('CHALLENGED');
    } finally {
      await evalWithWake((w) => w.evaluate(writeInboxKnob, null));
    }
    expect(await viaExt.readInbox(readCtx)).toEqual(fromPage);
  }, 120_000);
});
