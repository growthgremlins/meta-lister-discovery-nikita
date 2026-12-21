import { X509Certificate, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { STORE_UI_PIN, checkStoreUiTree, writeKeyedStoreTree } from '../ops/release/release-blocks.js';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import type { Logger } from '../src/shared/log.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { createExtensionBridgeProvider, ExtensionNotReadyError } from '../src/worker/extension/provider.js';
import { verifyProductionExtension } from '../src/worker/extension/production_spec.js';
import type { ExtensionSpec } from '../src/worker/extension/spec.js';
import { createInspectionScope } from '../src/worker/operator/scopes.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { MARKET_LISTER_BRIDGE_EXPECTED_ID, marketListerBridgeSpec, tightBridgeCopy } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import { MARKET_LISTER_STORE_DIR } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import {
  DEALER_HOST,
  DEALER_ORIGIN,
  FAKE_CONTEXT_OPTIONS,
  LICENSE_FIXTURE_KEY,
  LICENSE_HOST,
  fakeLaunchArgsWithStore,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified. CARRY-OVER (98's condition 2 for owner decision D35).
 *
 * The release that switches the G10 from the D34 bridge build to the original Store build (and the rollback that switches
 * it back) changes only the extension folder the worker loads; the browser profile stays. Both builds share the extension
 * id hjioofifbjbeieneiaebbfglmjfahlio, so they share that profile's chrome.storage. This test runs the sequence on ONE
 * profile through the worker's own BrowserSupervisor (real Xvfb, kernel profile guard):
 *   1. bridge 1.4.3: activate with the fixture key, key.status is valid;
 *   2. Store 1.3.0 keyed exactly as the release keys it (writeKeyedStoreTree, checked against STORE_UI_PIN and the
 *      worker's production pre-launch check): the panel opens licensed, with no key typed again;
 *   3. bridge 1.4.3 again (98's rollback): key.status is still valid.
 * Storage keys must survive each switch (values are never logged or written; only key names and booleans are).
 *
 * TEST LAUNCH ONLY: chromium.launchPersistentContext is wrapped to append the fake host mapping (--no-proxy-server, the
 * host resolver rules that send the licence host and the fixture dealer host to the fake and every other name to
 * NOTFOUND) and the fake's certificate pin. Every other launch method is refused. The production Supabase host (98's build
 * point 1) is mapped to the fake, and an answer from anywhere but the fake fails the test.
 * NOT RUN here (owner gate): the G10, live Facebook, the real licence server.
 */
headedDescribe('headed bridge→Store→bridge carry-over on one profile (BrowserSupervisor, real Xvfb, kernel guard; fake-facebook fixture only; live Facebook unverified)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }

  const ACC = 'acc_carryover';
  const EXT = MARKET_LISTER_BRIDGE_EXPECTED_ID;
  const PREFIX = `chrome-extension://${EXT}/`;
  const OUT = process.env['STORE_OP_OUT'] ?? '';

  let root = '';
  let profiles = '';
  let fake: FakeFacebook;
  let locks: ProvisionedLockRoot;
  let display: RecordingDisplay | undefined;
  let sup: BrowserSupervisor | undefined;
  let context: BrowserContext;
  let bridgeSpec: ExtensionSpec;
  let storeSpec: ExtensionSpec;
  let savedAttachEnv: string | undefined;
  const identities: BrowserIdentityReport[] = [];
  const foreign: string[] = [];
  const misrouted: string[] = [];
  const logLines: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  /** Storage key names after each phase; never values. */
  const keysAfter: Record<string, string[]> = {};
  const report: Record<string, unknown> = {};

  const logger: Logger = {
    log: (level, msg, fields) => void logLines.push(JSON.stringify([level, msg, fields ?? null])),
    child: () => logger,
  };
  function scrub(s: string): string {
    return s.split(LICENSE_FIXTURE_KEY).join('[KEY]').replace(/eyJ[A-Za-z0-9_.-]*/g, '[JWT]');
  }
  function writeReport(): void {
    if (OUT) writeFileSync(path.join(OUT, 'carryover.json'), scrub(JSON.stringify({ report, keysAfter, log: logLines.slice(-40) }, null, 2)));
  }

  function guardContext(c: BrowserContext): void {
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (!['chrome-extension:', 'data:', 'about:', 'blob:'].includes(u.protocol) && u.hostname !== '127.0.0.1' && u.hostname !== LICENSE_HOST && u.hostname !== DEALER_HOST) foreign.push(u.origin);
    });
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      void r.serverAddr().then((addr) => {
        if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
      }).catch(() => undefined);
    });
  }

  /** A fresh worker supervisor over the same profile folder, lock root and display provider, loading `spec`. */
  async function launch(spec: ExtensionSpec): Promise<void> {
    sup = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display,
      extension: spec,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
      logger,
      monitorMs: 200,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
      onIdentity: (r) => void identities.push(r),
    });
    context = await sup.context(ACC);
    const id = identities.at(-1)!;
    const lease = display!.seen.at(-1)!;
    expect(id.mode).toBe('headed');
    expect(id.headless).toBe(false);
    expect(id.display).toBe(lease.display);
    await launchProof({ pid: id.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
    if (!context.serviceWorkers().some((w) => w.url().startsWith(PREFIX))) await context.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(PREFIX), timeout: 20_000 });
  }
  async function shutdown(): Promise<void> {
    await sup?.closeAll();
    sup = undefined;
  }
  async function storageKeys(): Promise<string[]> {
    const sw = context.serviceWorkers().find((w) => w.url().startsWith(PREFIX));
    if (!sw) throw new Error('the extension service worker is not running');
    return ((await sw.evaluate('chrome.storage.local.get(null).then((all) => Object.keys(all))')) as string[]).sort();
  }
  async function bridgeKeyState(): Promise<string> {
    const provider = createExtensionBridgeProvider({ contextFor: async () => context, spec: bridgeSpec });
    try {
      const bridge = await provider(ACC);
      return String(((await bridge.request(createInspectionScope(), 'key.status', {})).body as { state?: string } | null)?.state);
    } catch (err) {
      if (err instanceof ExtensionNotReadyError) return `not-ready:${err.code}`;
      throw err;
    }
  }
  async function expectBridgeValid(): Promise<void> {
    await expect.poll(bridgeKeyState, { timeout: 30_000, interval: 500 }).toBe('valid');
  }
  const missing = (from: string[], into: string[]): string[] => from.filter((k) => !into.includes(k));

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    if (OUT) mkdirSync(OUT, { recursive: true });
    savedAttachEnv = process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    // What src/worker/main.ts sets for facebookVia 'store-ui'; harmless for the bridge launches.
    process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-carryover-'));
    const runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);

    bridgeSpec = marketListerBridgeSpec({ dir: tightBridgeCopy(root) });
    const storeDir = path.join(root, 'store-keyed');
    writeKeyedStoreTree(MARKET_LISTER_STORE_DIR, storeDir);
    storeSpec = { dir: storeDir, expectedId: STORE_UI_PIN.id, expectedVersion: STORE_UI_PIN.version, treeSha256: STORE_UI_PIN.tree_sha256 };

    fake = await startFakeFacebook({ licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
    const spki = createHash('sha256').update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    const original = chromium.launchPersistentContext.bind(chromium);
    spies.push(
      vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
        const args = [...(options.args ?? []), ...fakeLaunchArgsWithStore(fake), `--ignore-certificate-errors-spki-list=${spki}`];
        const c = await original(userDataDir, { ...options, args, ...FAKE_CONTEXT_OPTIONS });
        guardContext(c);
        return c;
      }) as never),
      vi.spyOn(chromium, 'launch').mockImplementation((async (_o?: LaunchOptions) => { throw new Error('test: only launchPersistentContext is allowed'); }) as never),
      vi.spyOn(chromium, 'launchServer').mockImplementation((async () => { throw new Error('test: launchServer is refused'); }) as never),
      vi.spyOn(chromium, 'connectOverCDP').mockImplementation((async () => { throw new Error('test: connectOverCDP is refused'); }) as never),
    );
    display = new RecordingDisplay({ runtimeDir });
    await display.reconcileOrphans();
  }, 60_000);

  afterAll(async () => {
    writeReport();
    await sup?.closeAll().catch(() => undefined);
    await display?.reconcileOrphans().catch(() => undefined);
    for (const s of spies) s.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
    await fake?.close();
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('the release keys the Store build exactly as pinned, and the worker\'s production pre-launch check accepts it', async () => {
    expect((await checkStoreUiTree(storeSpec.dir)).problems).toEqual([]);
    await verifyProductionExtension(storeSpec);
    expect(storeSpec.expectedId).toBe(EXT);
  });

  it('phase 1, bridge 1.4.3: the fixture key activates and key.status is valid', async () => {
    await launch(bridgeSpec);
    const page = await context.newPage();
    try {
      await page.goto(`${PREFIX}src/bridge/activate.html`);
      await page.locator('#key').fill(LICENSE_FIXTURE_KEY);
      const submit = page.locator('#activate-form button[type=submit], #activate-form button').first();
      await submit.waitFor({ state: 'visible' });
      // Function predicates, not strings: an extension page's CSP (script-src 'self') refuses string evaluation.
      await page.waitForFunction(() => !(document.querySelector('#activate-form button') as HTMLButtonElement | null)?.disabled);
      await submit.click();
      await page.waitForFunction(() => {
        const text = document.getElementById('verdict')?.textContent ?? '';
        return text !== '' && text !== 'Checking...';
      }, undefined, { timeout: 30_000 });
    } finally {
      await page.close();
    }
    await expectBridgeValid();
    keysAfter['bridge'] = await storageKeys();
    report['license_calls_after_bridge'] = fake.license.calls;
    writeReport();
    expect(keysAfter['bridge']).toContain('license');
    await shutdown();
  }, 120_000);

  it('phase 2, Store 1.3.0 on the same profile: the panel opens licensed with no key typed again', async () => {
    expect(keysAfter['bridge'], 'phase 1 must have run').toBeDefined();
    await launch(storeSpec);
    const page = await context.newPage();
    try {
      await page.goto(`${PREFIX}src/panel/index.html`);
      await page.locator('.license-footer, .key-screen').first().waitFor({ state: 'visible', timeout: 20_000 });
      // A key screen that shows only for a moment while the stored licence is read is not a refusal (the adapter's 2 s rule).
      await expect.poll(async () => (await page.locator('.license-footer').isVisible()) && !(await page.locator('.key-screen').isVisible()), { timeout: 10_000 }).toBe(true);
      report['store_licensed'] = true;
    } catch (err) {
      report['store_licensed'] = false;
      if (OUT) await page.screenshot({ path: path.join(OUT, 'carryover-store-panel.png') }).catch(() => undefined);
      throw err;
    } finally {
      await page.close().catch(() => undefined);
    }
    keysAfter['store'] = await storageKeys();
    report['bridge_keys_the_store_dropped'] = missing(keysAfter['bridge']!, keysAfter['store']);
    writeReport();
    expect(keysAfter['store']).toContain('license');
    expect.soft(report['bridge_keys_the_store_dropped']).toEqual([]);
    await shutdown();
  }, 120_000);

  it('phase 3, rollback to bridge 1.4.3 on the same profile: key.status is still valid and the Store\'s keys stay', async () => {
    expect(keysAfter['store'], 'phase 2 must have run').toBeDefined();
    await launch(bridgeSpec);
    await expectBridgeValid();
    keysAfter['rollback'] = await storageKeys();
    report['store_keys_the_bridge_dropped'] = missing(keysAfter['store']!, keysAfter['rollback']);
    writeReport();
    expect(keysAfter['rollback']).toContain('license');
    expect.soft(report['store_keys_the_bridge_dropped']).toEqual([]);
    await shutdown();
  }, 120_000);

  it('every answer came from the fake: zero requests answered by the production licence host or any other host', () => {
    report['license_calls_total'] = fake.license.calls;
    report['foreign'] = foreign;
    report['misrouted'] = misrouted;
    writeReport();
    expect(fake.license.calls).toBeGreaterThan(0);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
  });
});
