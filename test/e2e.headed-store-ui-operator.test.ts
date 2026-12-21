import { X509Certificate, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import type { Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, type AccountTarget, type JobEnvelope, type ListingPackage } from '../src/shared/protocol.js';
import { adapterResolver } from '../src/worker/adapters/registry.js';
import { createStoreUiFacebookAdapter } from '../src/worker/adapters/store_ui_facebook.js';
import { descriptionSha256 } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import type { ExtensionSpec } from '../src/worker/extension/spec.js';
import { Journal } from '../src/worker/journal.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { MARKET_LISTER_STORE_TEST_ID, keyedStoreCopy } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import {
  DEALER_HOST,
  DEALER_ORIGIN,
  DEALER_VDP_PATH,
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  FIXTURE_VEHICLE,
  LICENSE_FIXTURE_KEY,
  LICENSE_HOST,
  PICTURE_HOST,
  fakeLaunchArgsWithStore,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { X11Input, diffBox, toPng } from './helpers/x11-input.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified. OPERATOR (owner decision D35, task store-ui-operator).
 *
 * The G10 operator end to end: the worker's own executor (runJob) with the production adapter resolver in 'store-ui'
 * mode, over the worker's BrowserSupervisor (real Xvfb, kernel profile guard), drives the ORIGINAL Store build of the
 * Market Lister extension (1.3.0, vendored, keyed for a stable test id) through its graphical interface against the fake
 * Facebook: open the side panel, check the licence, grant the dealer site through Chrome's own dialog (an X11 click),
 * Send to Market Lister on the fixture dealer page, Fill on Facebook, compare the form with the approved package,
 * Publish on the FAKE create page (D35: development tests on the fake may publish), identify the new listing and see
 * the extension mark its queue row posted.
 *
 * Unlike the probe, the launch carries NO --enable-unsafe-extension-debugging: the adapter must open the panel the way
 * production does. Every pre-publish failure must leave no create tab and no publish; the one Publish that happens is
 * the success case, and a second job for the same listing must find it (no second publish).
 *
 * TEST LAUNCH ONLY: chromium.launchPersistentContext is wrapped to append the fake host mapping (--no-proxy-server, the
 * host resolver rules that send www.facebook.com, the licence host and the fixture dealer host to the fake and every
 * other name to NOTFOUND) and the fake's certificate pin. Every other launch method is refused. The production Supabase
 * host (98's build point 1) is mapped to the fake, and an answer from anywhere but the fake fails the test.
 * NOT RUN here (owner gate): the G10, live Facebook.
 */
headedDescribe('headed Store-UI operator (runJob, store-ui adapter, real Xvfb, kernel guard; fake-facebook fixture only; live Facebook unverified)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }

  const ACC = 'acc_storeop';
  /** A second account whose browser is up at the same time, never given a job (98's build point 2). */
  const ACC_B = 'acc_storeopb';
  const EXT = MARKET_LISTER_STORE_TEST_ID;
  const PANEL_URL = `chrome-extension://${EXT}/src/panel/index.html`;
  const OUT = process.env['STORE_OP_OUT'] ?? '';
  const SITE_PATTERN = `${DEALER_ORIGIN}/*`;
  // No VIN or stock number: the Store drops a describe answer that names either and fills its template instead (queue.ts setDescription @0d14a5c).
  const DESCRIPTION = 'One owner, clean history, serviced at the dealership. Fixture text from the fake describe endpoint.';

  let spec: ExtensionSpec;
  let root = '';
  let fake: FakeFacebook;
  let locks: ProvisionedLockRoot;
  let sup: BrowserSupervisor | undefined;
  let display: RecordingDisplay | undefined;
  let context: BrowserContext;
  let journal: Journal | undefined;
  let x11: X11Input | undefined;
  let savedAttachEnv: string | undefined;
  let savedDataDir: string | undefined;
  let deps: ExecutorDeps;
  let jobNo = 0;
  let shotNo = 0;
  const identities: BrowserIdentityReport[] = [];
  const foreign: string[] = [];
  const misrouted: string[] = [];
  const launchArgs: string[] = [];
  const logLines: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  const leases = new Map<string, JobEnvelope['lease']>();
  const cloudKey = generateEd25519();
  const config = defaultConfig(cloudKey);

  const logger: Logger = {
    log: (level, msg, fields) => void logLines.push(JSON.stringify([level, msg, fields ?? null])),
    child: () => logger,
  };

  const account: AccountTarget = { account_id: ACC, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: FAKE_FB_USER.vanity };
  const pkg = (over: Partial<ListingPackage> = {}): ListingPackage =>
    ({
      listing_id: 'lst_op1',
      vehicle_id: 'veh_op1',
      vehicle_version: 1,
      vin: FIXTURE_VEHICLE.vin,
      stock_number: FIXTURE_VEHICLE.stockNumber,
      year: FIXTURE_VEHICLE.year,
      make: FIXTURE_VEHICLE.make,
      model: FIXTURE_VEHICLE.model,
      trim: 'EX',
      mileage: FIXTURE_VEHICLE.odometer,
      price_usd: FIXTURE_VEHICLE.askingPrice,
      title: '2021 Honda Accord EX',
      description: DESCRIPTION,
      photos: [],
      source_url: `${DEALER_ORIGIN}${DEALER_VDP_PATH}`,
      expected_description_sha256: descriptionSha256(DESCRIPTION),
      ...over,
    }) as ListingPackage;

  function createEnvelope(listing: ListingPackage): JobEnvelope {
    const jobId = `job_op_${++jobNo}`;
    const payload = { account, listing };
    const hash = sha256Hex(canonicalJson(payload));
    const fields = { job_id: jobId, attempt_no: 1, device_id: 'dev_a', account_id: ACC, operation_id: `op_${jobId}`, payload_hash: hash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
    const lease = signLease(config, fields);
    leases.set(jobId, lease);
    return { envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind: 'CREATE_LISTING', tenant_id: 'ten_a', dealership_id: 'dlr_a', device_id: 'dev_a', account_id: ACC, attempt_no: 1, payload, payload_hash: hash, lease } as JobEnvelope;
  }
  const run = (env: JobEnvelope) => runJob(deps, env, performance.now());

  function scrub(s: string): string {
    return s.split(LICENSE_FIXTURE_KEY).join('[KEY]').split(FAKE_FB_USER.password).join('[PW]').replace(/eyJ[A-Za-z0-9_.-]*/g, '[JWT]');
  }
  async function shot(name: string): Promise<void> {
    if (!OUT || !x11) return;
    try {
      writeFileSync(path.join(OUT, `${String(++shotNo).padStart(2, '0')}-${name}.png`), toPng(await x11.capture()));
    } catch {
      // A failed screenshot never hides the test's own failure.
    }
  }
  /** Runs one job; on an unexpected throw saves a screenshot and the scrubbed worker log. */
  async function runCase(name: string, env: JobEnvelope): Promise<Awaited<ReturnType<typeof runJob>>> {
    const out = await run(env);
    if (OUT) writeFileSync(path.join(OUT, `${name}.json`), scrub(JSON.stringify({ out, log: logLines.slice(-40) }, null, 2)));
    await shot(name);
    return out;
  }
  const panelPage = (): Page | undefined => context.pages().find((p) => !p.isClosed() && p.url().startsWith(PANEL_URL));
  const createTabs = (): Page[] => context.pages().filter((p) => !p.isClosed() && p.url().includes('/marketplace/create'));
  const actionError = (out: { result?: unknown }): string => String((out.result as { action_error?: unknown } | undefined)?.action_error ?? '');
  /** A precheck refusal (before beginSend): the executor's `${name}: ${message}` of the PreconditionError. */
  const precheckError = (out: { result?: unknown }): string => String((out.result as { error?: unknown } | undefined)?.error ?? '');
  /** A definite failure after MAYBE_SENT and before the Publish click: final NOT_SENT with the operator's code. */
  const expectDefiniteNotSent = (out: { outcome: string; reason?: unknown; result?: unknown }, jobId: string, code: string | RegExp) => {
    expect(out.outcome, `${actionError(out)} ${String(out.reason)}`).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    const r = out.result as { code?: unknown; after_maybe_sent?: unknown } | undefined;
    expect(r?.after_maybe_sent).toBe(true);
    if (typeof code === 'string') expect(r?.code).toBe(code);
    else expect(String(r?.code ?? '')).toMatch(code);
    expect(journal!.get(jobId, 1)?.maybe_sent_at ?? null).not.toBeNull();
  };
  /** A refusal by preflightCreateUi: final NOT_SENT before beginSend, nothing journalled as maybe sent. */
  const expectPrecheckNotSent = (out: { outcome: string; reason?: unknown; result?: unknown }, jobId: string, code: string) => {
    expect(out.outcome, `${precheckError(out)} ${actionError(out)} ${String(out.reason)}`).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(precheckError(out)).toContain(code);
    expect(journal!.get(jobId, 1)?.maybe_sent_at ?? null).toBeNull();
  };
  async function expectNothingLeftOpen(publishesBefore: number): Promise<void> {
    await expect.poll(() => createTabs().length, { timeout: 15_000 }).toBe(0);
    expect(fake.market.publishes.length).toBe(publishesBefore);
  }
  /** Host grants beyond what the manifest declares, read in the panel (98's pin condition 3). */
  async function extraGrants(p: Page | undefined = panelPage()): Promise<string[]> {
    if (!p) throw new Error('the Store side panel is not open');
    return (await p.evaluate(
      `(async () => { const m = chrome.runtime.getManifest(); const declared = new Set([...(m.host_permissions || []), ...(m.content_scripts || []).flatMap((c) => c.matches || [])]); return ((await chrome.permissions.getAll()).origins || []).filter((o) => !declared.has(o)).sort(); })()`,
    )) as string[];
  }

  function guardContext(c: BrowserContext): void {
    // A request to another host name gets no answer (host resolver rules); only an ANSWER from a host other than the fake counts as a leak.
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (!['chrome-extension:', 'data:', 'about:', 'blob:'].includes(u.protocol) && u.origin !== 'https://www.facebook.com' && u.hostname !== '127.0.0.1' && u.hostname !== LICENSE_HOST && u.hostname !== DEALER_HOST && u.hostname !== PICTURE_HOST) foreign.push(u.origin);
    });
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      void r.serverAddr().then((addr) => {
        if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
      }).catch(() => undefined);
    });
  }

  async function signIn(page: Page): Promise<void> {
    const before = fake.logins;
    await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded' });
    await page.locator('#email').fill(FAKE_FB_USER.email);
    await page.locator('#pass').fill(FAKE_FB_USER.password);
    await page.locator('#loginbutton').click();
    // vi.waitFor, not expect.poll: this runs from beforeAll, where expect.poll throws ("must be called inside a test").
    await vi.waitFor(
      () => {
        if (!(fake.logins > before && fake.signedIn)) throw new Error('fake Facebook sign-in not observed');
      },
      { timeout: 30_000, interval: 100 },
    );
    await page.waitForLoadState('domcontentloaded');
  }

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    if (OUT) mkdirSync(OUT, { recursive: true });
    savedAttachEnv = process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    // What src/worker/main.ts sets for facebookVia 'store-ui' before the first launch.
    process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-store-op-'));
    // task str-7: a form-check refusal writes its evidence under <data dir>/evidence, as the worker service does.
    savedDataDir = process.env['META_LISTER_DATA_DIR'];
    process.env['META_LISTER_DATA_DIR'] = root;
    spec = keyedStoreCopy(root);
    const runtimeDir = path.join(root, 'run');
    const profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    for (const acc of [ACC, ACC_B]) {
      const dir = path.join(profiles, acc);
      mkdirSync(dir, { mode: 0o700 });
      locks.provision(dir);
    }
    fake = await startFakeFacebook({ licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
    fake.describe.text = DESCRIPTION;
    const spki = createHash('sha256').update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

    // TEST LAUNCH ONLY: the supervisor's options plus the fake host mapping; never a launch without --no-proxy-server.
    const original = chromium.launchPersistentContext.bind(chromium);
    spies.push(
      vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
        const args = [...(options.args ?? []), ...fakeLaunchArgsWithStore(fake), `--ignore-certificate-errors-spki-list=${spki}`];
        launchArgs.push(...args);
        const c = await original(userDataDir, { ...options, args, ...FAKE_CONTEXT_OPTIONS });
        guardContext(c);
        return c;
      }) as never),
      vi.spyOn(chromium, 'launch').mockImplementation((async (_o?: LaunchOptions) => { throw new Error('test: only launchPersistentContext is allowed'); }) as never),
      vi.spyOn(chromium, 'launchServer').mockImplementation((async () => { throw new Error('test: launchServer is refused'); }) as never),
      vi.spyOn(chromium, 'connectOverCDP').mockImplementation((async () => { throw new Error('test: connectOverCDP is refused'); }) as never),
    );

    display = new RecordingDisplay({ runtimeDir });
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
    await display.reconcileOrphans();

    context = await sup.context(ACC);
    const report = identities.at(-1)!;
    const lease = display.seen.at(-1)!;
    expect(report.mode).toBe('headed');
    expect(report.headless).toBe(false);
    expect(report.display).toBe(lease.display);
    await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
    const prefix = `chrome-extension://${EXT}/`;
    if (!context.serviceWorkers().some((w) => w.url().startsWith(prefix))) await context.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(prefix), timeout: 20_000 });
    if (OUT) x11 = await X11Input.connect(lease.display, lease.xauthorityPath);
    await signIn(await sup.page(ACC));

    journal = new Journal(path.join(root, 'journal.db'));
    deps = {
      identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem },
      journal,
      client: {
        async events() { return { accepted: 1 }; },
        async inbox() { return { ingested: 0 }; },
        async beginSend(job: string) { return { lease: leases.get(job)! }; },
      },
      browsers: sup,
      photos: { get: async () => Buffer.alloc(0) },
      logger,
      evidenceDir: path.join(root, 'ev'),
      leaseMarginMs: 5000,
      adapterFor: adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: ACC, storeUiExtensionId: EXT, storeUiDealerOrigins: [DEALER_ORIGIN], storeUiBgScenePin: 'curb' }),
    } as unknown as ExecutorDeps;
  }, 150_000);

  afterAll(async () => {
    if (OUT) writeFileSync(path.join(OUT, 'worker-log.json'), scrub(JSON.stringify(logLines.slice(-400), null, 2)));
    x11?.close();
    await sup?.closeAll().catch(() => undefined);
    await display?.reconcileOrphans().catch(() => undefined);
    for (const s of spies) s.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
    if (savedDataDir === undefined) delete process.env['META_LISTER_DATA_DIR'];
    else process.env['META_LISTER_DATA_DIR'] = savedDataDir;
    journal?.close();
    await fake?.close().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('1. a source page outside the allowed dealer sites fails before anything is sent', async () => {
    const before = fake.market.publishes.length;
    const env = createEnvelope(pkg({ source_url: 'https://outside.example/used/x.htm' }));
    const out = await runCase('01-outside-source', env);
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(journal!.get(env.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    await expectNothingLeftOpen(before);
  }, 60_000);

  it('2. opens the side panel without extension debugging, and refuses before beginSend while the access key is not saved', async () => {
    const before = fake.market.publishes.length;
    const env = createEnvelope(pkg());
    const out = await runCase('02-no-key', env);
    expectPrecheckNotSent(out, env.job_id, 'STORE_LICENSE_NOT_ACTIVE');
    expect(panelPage(), 'the precheck opened the Store side panel and left it open').toBeDefined();
    await expectNothingLeftOpen(before);
  }, 120_000);

  it('3. the access key is saved in the panel (fake licence; the key travels in the body, never the URL)', async () => {
    const p = panelPage()!;
    await p.locator('input[data-field="accessKey"]').fill(LICENSE_FIXTURE_KEY);
    await p.locator('[data-action="save-key"]').click();
    await p.locator(`[data-action="enable-site"][data-origin="${DEALER_ORIGIN}"]`).waitFor({ state: 'visible', timeout: 20_000 });
    expect(fake.license.keyInBody).toBe(true);
    expect(fake.license.keyInUrl).toBe(false);
    // The Store ships with the photo picker on and the Street background (settings.ts: pickPhotos default true, bgScene
    // default curb). The operator never changes a rep's settings: its precheck refuses (STORE_PHOTO_PICKER_ON, or
    // STORE_BG_SCENE_MISMATCH against the package's sealed scene) as a final NOT_SENT before beginSend. A package with no
    // background scene needs both off, as the pilot rep sets them once here.
    const pick = p.locator('input[type=checkbox][data-setting="pickPhotos"]');
    const bg = p.locator('select[data-setting="bgScene"]');
    await pick.uncheck();
    await bg.selectOption('off');
    await vi.waitFor(async () => {
      const s = (await p.evaluate('chrome.storage.local.get("settings")')) as { settings?: { pickPhotos?: boolean; bgScene?: string } };
      expect(s.settings).toMatchObject({ pickPhotos: false, bgScene: 'off' });
    }, { timeout: 10_000 });
  }, 60_000);

  it('4. refuses before beginSend while the photo picker is on, then grants the dealer site through Chrome\'s dialog on its own display only', async () => {
    // 98's build point 2: a second account's browser is up at the same time, on its own Xvfb display from the provider,
    // with ITS OWN permission prompt for the same site left open. The operator's X11 click must land on the job's display
    // and window only: account B's prompt stays unanswered and B gets no grant.
    // A display is never guessed: each browser's display is the one the provider leased to it (a clean runner may lease
    // :0 legitimately; the point is that it came from the provider and differs per account).
    const leaseA = display!.seen[0]!;
    expect(identities[0]!.display).toBe(leaseA.display);
    const ctxB = await sup!.context(ACC_B);
    let xb: Awaited<ReturnType<typeof X11Input.connect>> | undefined;
    try {
      const reportB = identities.at(-1)!;
      const leaseB = display!.seen.at(-1)!;
      expect(leaseB.display).not.toBe(leaseA.display);
      expect(reportB.display).toBe(leaseB.display);
      expect(reportB.browser_pid).not.toBe(identities[0]!.browser_pid);
      await launchProof({ pid: reportB.browser_pid, lease: leaseB, verify: () => leaseB.verify() as Promise<{ ok: true }> });
      const prefix = `chrome-extension://${EXT}/`;
      if (!ctxB.serviceWorkers().some((w) => w.url().startsWith(prefix))) await ctxB.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(prefix), timeout: 20_000 });
      const pb = await ctxB.newPage();
      await pb.goto(PANEL_URL);
      await pb.locator('input[data-field="accessKey"]').fill(LICENSE_FIXTURE_KEY);
      await pb.locator('[data-action="save-key"]').click();
      const enableB = pb.locator(`[data-action="enable-site"][data-origin="${DEALER_ORIGIN}"]`);
      await enableB.waitFor({ state: 'visible', timeout: 20_000 });
      xb = await X11Input.connect(leaseB.display, leaseB.xauthorityPath);
      const quietB = await xb.capture();
      await enableB.click();
      await expect.poll(async () => diffBox(quietB, await xb!.capture()) !== null, { timeout: 10_000, message: "account B's own permission prompt is on B's display" }).toBe(true);

      const before = fake.market.publishes.length;
      const pick = panelPage()!.locator('input[type=checkbox][data-setting="pickPhotos"]');
      await pick.check();
      const envPick = createEnvelope(pkg());
      expectPrecheckNotSent(await runCase('04-picker-on', envPick), envPick.job_id, 'STORE_PHOTO_PICKER_ON');
      await expectNothingLeftOpen(before);
      expect(await extraGrants(), 'the precheck clicks nothing: no grant yet').toEqual([]);
      await pick.uncheck();
      // The site grant happens in the act only (after beginSend). A job that reaches it while B's prompt is open, and then
      // stops before the Publish click: the filled description is not the approved one. A colleague already posted this
      // vehicle too, which since owner decision D59 (2026-12-03) does not stop the job: it gets past the Store's warning to
      // the form check.
      fake.registry.recordFillMode = 'collision-posted';
      try {
        const envGrant = createEnvelope(pkg({ expected_description_sha256: descriptionSha256('not the text the store fills') }));
        expectDefiniteNotSent(await runCase('04-grant-then-form-check', envGrant), envGrant.job_id, /^STORE_FORM_MISMATCH:[^\n]*description/i);
      } finally {
        fake.registry.recordFillMode = 'clear';
      }
      await expectNothingLeftOpen(before);
      expect(await extraGrants()).toEqual([SITE_PATTERN]);
      expect(await extraGrants(pb), "account B's prompt was not answered by the operator's click").toEqual([]);
    } finally {
      xb?.close();
      await sup!.close(ACC_B);
    }
  }, 240_000);

  // Owner decision D59 (2026-12-03, "the box shouldnt stop at the check before you publish"): the Store's colleague
  // warning and its registry not answering no longer stop a job (src/worker/adapters/store_ui_facebook.ts,
  // classifyFillBanner). Tests 5 and 6 prove the job passes the warning and that every later check still applies: each
  // stops at the form check before Publish, so nothing is published here (test 8 is the one publish of this vehicle).
  it('5. a colleague already posted this vehicle (site already granted): the warning does not stop the job, the form check still does (D59)', async () => {
    const before = fake.market.publishes.length;
    fake.registry.recordFillMode = 'collision-posted';
    try {
      const env = createEnvelope(pkg({ expected_description_sha256: descriptionSha256('not the text the store fills') }));
      expectDefiniteNotSent(await runCase('05-colleague-listed', env), env.job_id, /^STORE_FORM_MISMATCH:[^\n]*description/i);
      expect(await extraGrants()).toEqual([SITE_PATTERN]);
      await expectNothingLeftOpen(before);
    } finally {
      fake.registry.recordFillMode = 'clear';
    }
  }, 180_000);

  it('6. the colleague check cannot run (98\'s build point 3): that does not stop the job either, the form check still does (D59)', async () => {
    const before = fake.market.publishes.length;
    fake.registry.recordFillMode = 'fail';
    try {
      const env = createEnvelope(pkg({ expected_description_sha256: descriptionSha256('not the text the store fills') }));
      expectDefiniteNotSent(await runCase('06-registry-unchecked', env), env.job_id, /^STORE_FORM_MISMATCH:[^\n]*description/i);
      await expectNothingLeftOpen(before);
    } finally {
      fake.registry.recordFillMode = 'clear';
    }
  }, 180_000);

  it('7. does not publish when the filled description is not the approved one', async () => {
    const before = fake.market.publishes.length;
    const env = createEnvelope(pkg({ expected_description_sha256: descriptionSha256('not the text the store fills') }));
    const evidence = path.join(root, 'evidence');
    const earlier = new Set(existsSync(evidence) ? readdirSync(evidence) : []);
    const out = await runCase('07-form-mismatch', env);
    expectDefiniteNotSent(out, env.job_id, /^STORE_FORM_MISMATCH:[^\n]*description/i);
    await expectNothingLeftOpen(before);
    // task str-7: the refusal recorded what the check read (report.json and the form screenshot), named in its detail.
    const made = readdirSync(evidence).filter((n) => n.startsWith('form-mismatch-') && !earlier.has(n));
    expect(made).toHaveLength(1);
    expect((out.result as { detail?: unknown } | undefined)?.detail).toBe(made[0]);
    const folder = path.join(evidence, made[0]!);
    expect(readdirSync(folder).sort()).toEqual(['create-form.png', 'report.json']);
    const report = JSON.parse(readFileSync(path.join(folder, 'report.json'), 'utf8')) as { refusal: string; fields: { field: string; found?: boolean }[] };
    expect(report.refusal).toMatch(/^STORE_FORM_MISMATCH:[^\n]*Description/);
    expect(report.fields.find((f) => f.field === 'Description')).toMatchObject({ found: true });
  }, 180_000);

  /** Sets the panel's background scene the way a rep does, and waits until the Store has stored it. */
  async function setPanelBgScene(scene: string): Promise<void> {
    const p = panelPage();
    if (!p) throw new Error('the Store side panel is not open');
    await p.locator('select[data-setting="bgScene"]').selectOption(scene);
    await vi.waitFor(async () => {
      const s = (await p.evaluate('chrome.storage.local.get("settings")')) as { settings?: { pickPhotos?: boolean; bgScene?: string } };
      expect(s.settings).toMatchObject({ pickPhotos: false, bgScene: scene });
    }, { timeout: 10_000 });
  }
  const pickerCount = async (): Promise<number> => (await panelPage()?.locator('div.picker').count().catch(() => 0)) ?? 0;
  /** Back to the state the other cases expect: no picker, scene off, the fake's edit-photo and dealer photos off. */
  async function resetBackgrounds(): Promise<void> {
    const cancel = panelPage()?.locator('div.picker div.picker-footer button[data-action="close-picker"]');
    if (cancel && (await cancel.count().catch(() => 0)) === 1) await cancel.click({ timeout: 5_000 }).catch(() => undefined);
    await setPanelBgScene('off');
    fake.editPhoto.mode = 'off';
    fake.dealerPhotos = 0;
  }
  function clearEdits(): void {
    fake.editPhoto.made.clear();
    fake.editPhoto.scenes.length = 0;
    Object.assign(fake.editPhoto.calls, { probe: 0, cached: 0, generate: 0 });
    fake.pictureHits.length = 0;
  }

  it('7b. edits exactly the sealed photos with the pinned scene on the fake edit-photo, checks the fill report, and stops at the form check', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    fake.editPhoto.mode = 'ok';
    fake.dealerPhotos = 3;
    try {
      await setPanelBgScene('curb');
      // A description sha that cannot match: the job gets through the picker, Generate, fill-picked and the fill report's
      // backgrounds sentence, then stops at the form diff before Publish (definite NOT_SENT, nothing published).
      const env = createEnvelope(pkg({ bg_scene: 'curb', bg_photo_indexes: [1, 3], expected_description_sha256: descriptionSha256('not the text the store fills') }));
      expectDefiniteNotSent(await runCase('07b-backgrounds', env), env.job_id, /^STORE_FORM_MISMATCH:[^\n]*description/i);
      expect(fake.editPhoto.calls.probe).toBeGreaterThanOrEqual(1);
      expect(fake.editPhoto.calls.generate).toBeGreaterThanOrEqual(2);
      expect(fake.editPhoto.made.size).toBe(2);
      expect(new Set(fake.editPhoto.scenes)).toEqual(new Set(['curb']));
      expect(fake.pictureHits.length).toBeGreaterThan(0);
      await expectNothingLeftOpen(before);
    } finally {
      await resetBackgrounds();
    }
  }, 420_000);

  it('7c. a failed background edit is a definite NOT_SENT before the form fill, and the picker is closed for the next job', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    fake.editPhoto.mode = 'provider';
    fake.dealerPhotos = 3;
    try {
      await setPanelBgScene('curb');
      const env = createEnvelope(pkg({ bg_scene: 'curb', bg_photo_indexes: [2] }));
      expectDefiniteNotSent(await runCase('07c-edit-failed', env), env.job_id, /^STORE_PICKER_EDIT_(FAILED|KEPT)$/);
      expect(fake.editPhoto.calls.generate).toBeGreaterThanOrEqual(1);
      await expect.poll(pickerCount, { timeout: 10_000 }).toBe(0);
      await expectNothingLeftOpen(before);
    } finally {
      await resetBackgrounds();
    }
  }, 420_000);

  it('7d. refuses before beginSend when the panel has a scene and the package has none', async () => {
    try {
      await setPanelBgScene('curb');
      const env = createEnvelope(pkg());
      expectPrecheckNotSent(await runCase('07d-scene-unsealed', env), env.job_id, 'STORE_BG_SCENE_MISMATCH');
      expect(await pickerCount()).toBe(0);
    } finally {
      await resetBackgrounds();
    }
  }, 120_000);

  it('7e. refuses before beginSend when the sealed scene is not the worker pin', async () => {
    try {
      await setPanelBgScene('driveway');
      const env = createEnvelope(pkg({ bg_scene: 'driveway', bg_photo_indexes: [1] }));
      expectPrecheckNotSent(await runCase('07e-scene-not-pinned', env), env.job_id, 'STORE_BG_SCENE_NOT_PINNED');
      expect(await pickerCount()).toBe(0);
    } finally {
      await resetBackgrounds();
    }
  }, 120_000);

  const previewOperator = () => createStoreUiFacebookAdapter({ pilotAccountId: ACC, extensionId: EXT, dealerOrigins: [DEALER_ORIGIN], bgScenePin: 'curb' });

  it('7f. the background preview makes exactly the sealed edits, reports the row and the picker, and opens no Facebook tab', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    fake.editPhoto.mode = 'ok';
    fake.dealerPhotos = 3;
    try {
      await setPanelBgScene('curb');
      const r = await previewOperator().previewBackgrounds(
        { page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) },
        sup!.screenFor(ACC),
        pkg({ bg_scene: 'curb', bg_photo_indexes: [1, 3] }),
      );
      expect(r.scene).toBe('curb');
      expect(r.sealed_indexes).toEqual([1, 3]);
      expect(r.edited).toBe(2);
      expect(fake.editPhoto.made.size).toBe(2);
      expect(new Set(fake.editPhoto.scenes)).toEqual(new Set(['curb']));
      expect(r.tiles.filter((t) => t.scene).map((t) => t.num)).toEqual([1, 3]);
      expect(r.picker_png?.length ?? 0).toBeGreaterThan(0);
      expect(r.description.sha256).toBe(descriptionSha256(DESCRIPTION));
      expect(r.price.usd).toBe(FIXTURE_VEHICLE.askingPrice);
      expect(r.photos).toEqual({ uploads: 3, cap: 20 });
      expect(fake.market.publishes.length).toBe(before);
      await expect.poll(pickerCount, { timeout: 10_000 }).toBe(0);
      await expectNothingLeftOpen(before);
    } finally {
      await resetBackgrounds();
    }
  }, 420_000);

  it('7f2. a photo the package leaves out is unticked in the picker, the others are used, and the next package ticks it again', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    fake.editPhoto.mode = 'ok';
    fake.dealerPhotos = 3;
    try {
      await setPanelBgScene('curb');
      const ctx = { page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) };
      const r = await previewOperator().previewBackgrounds(ctx, sup!.screenFor(ACC), pkg({ bg_scene: 'curb', bg_photo_indexes: [1], omit_photo_indexes: [2] }));
      expect(r.sealed_indexes).toEqual([1]);
      expect(r.edited).toBe(1);
      expect(r.photos).toEqual({ uploads: 2, cap: 20 });
      await expect.poll(pickerCount, { timeout: 10_000 }).toBe(0);
      // The Store keeps the tick per car: a package that leaves nothing out puts the photo back.
      const again = await previewOperator().previewBackgrounds(ctx, sup!.screenFor(ACC), pkg({ bg_scene: 'curb', bg_photo_indexes: [1] }));
      expect(again.photos).toEqual({ uploads: 3, cap: 20 });
      expect(fake.market.publishes.length).toBe(before);
      await expect.poll(pickerCount, { timeout: 10_000 }).toBe(0);
      await expectNothingLeftOpen(before);
    } finally {
      await resetBackgrounds();
    }
  }, 420_000);

  it('7g. the background preview refuses before Generate when the row description is not the sealed one', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    fake.editPhoto.mode = 'ok';
    fake.dealerPhotos = 3;
    try {
      await setPanelBgScene('curb');
      await expect(
        previewOperator().previewBackgrounds(
          { page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) },
          sup!.screenFor(ACC),
          pkg({ bg_scene: 'curb', bg_photo_indexes: [1, 3], expected_description_sha256: descriptionSha256('not the text the store fills') }),
        ),
      ).rejects.toThrow(/STORE_PREVIEW_DESCRIPTION_MISMATCH/);
      expect(fake.editPhoto.calls.generate).toBe(0);
      expect(await pickerCount()).toBe(0);
      await expectNothingLeftOpen(before);
    } finally {
      await resetBackgrounds();
    }
  }, 420_000);

  it('7h. the description preview (task str-3) reads the row text, its sha and the price for a package with no approved hash; no Fill, no Generate, no Facebook tab', async () => {
    const before = fake.market.publishes.length;
    clearEdits();
    const pagesBefore = context.pages().length;
    const r = await previewOperator().previewDescription(
      { page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) },
      sup!.screenFor(ACC),
      pkg({ expected_description_sha256: undefined }),
    );
    expect(r.vin).toBe(FIXTURE_VEHICLE.vin);
    // Task str-11: the fake describe answers at once, so the row shows the written text Fill will type.
    expect(r.kind).toBe('Written for this car');
    expect(r.description?.text.trim()).toBe(DESCRIPTION);
    expect(r.description?.sha256).toBe(descriptionSha256(DESCRIPTION));
    expect(r.description?.length).toBe(DESCRIPTION.length);
    expect(r.price.usd).toBe(FIXTURE_VEHICLE.askingPrice);
    expect(fake.editPhoto.calls.generate).toBe(0);
    expect(await pickerCount()).toBe(0);
    expect(context.pages().length).toBe(pagesBefore);
    await expectNothingLeftOpen(before);
  }, 240_000);

  it('8. publishes the approved job on the FAKE, identifies the listing and keeps "colleagues not told" as an attention note', async () => {
    const before = fake.market.publishes.length;
    fake.registry.markPostedMode = 'fail';
    try {
      // D79: the approved price includes the documentary fee; the Store reads this used car's price without it, so the
      // operator types the approved one into the Store's row and the form check sees it.
      const out = await runCase('08-publish', createEnvelope(pkg({ price_usd: FIXTURE_VEHICLE.askingPrice + 225 })));
      expect(out.outcome, actionError(out)).toBe('VERIFIED');
      const result = out.result as { external_listing_id?: string; attention?: string[] };
      expect(result.external_listing_id).toMatch(/^\d{15}$/);
      expect(result.attention ?? []).toContain('STORE_COLLEAGUES_NOT_TOLD');
      expect(fake.market.publishes.length).toBe(before + 1);
      // The Store keeps a vehicle's description once it has it (tests 5-7 already filled this one), so this only proves the text came from the fake.
      expect(fake.describe.calls).toBeGreaterThan(0);
      await expect.poll(() => createTabs().length, { timeout: 15_000 }).toBe(0);
    } finally {
      fake.registry.markPostedMode = 'ok';
    }
  }, 240_000);

  it('9. a new job for the same vehicle finds the listing, cannot prove it is this car, fails closed and does not publish again', async () => {
    // The Store's read-back shows no VIN or stock number and its description never names them, so the worker cannot
    // prove the match and stops before Publish (FAILED_NOT_SENT). The cloud's job and business-operation dedupe is the
    // primary guard against a second job for the same car; this is the worker's backstop.
    const before = fake.market.publishes.length;
    const out = await runCase('09-same-vehicle', createEnvelope(pkg({ price_usd: FIXTURE_VEHICLE.askingPrice + 225 })));
    const precheck = String((out.result as { error?: unknown } | undefined)?.error ?? '');
    expect(out.outcome, `${precheck} ${actionError(out)} ${String(out.reason)}`).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(precheck).toMatch(/nothing observed shows it is this vehicle|already exists with different/);
    expect(fake.market.publishes.length).toBe(before);
  }, 120_000);

  it('10. nothing left the fake, no secret reached the worker log, and the launch had no extension debugging', () => {
    expect(fake.outsideHits).toEqual([]);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
    const log = logLines.join('\n');
    expect(log.includes(LICENSE_FIXTURE_KEY)).toBe(false);
    expect(log.includes(FAKE_FB_USER.password)).toBe(false);
    expect(launchArgs).toContain('--no-proxy-server');
    const rules = launchArgs.find((a) => a.startsWith('--host-resolver-rules='));
    expect(rules).toContain(`MAP ${LICENSE_HOST} 127.0.0.1:${fake.port}`);
    expect(rules).toContain('MAP * ~NOTFOUND');
    expect(launchArgs).not.toContain('--enable-unsafe-extension-debugging');
  });

  // Task str-4, last so no case depends on the grant it removes. The fixture's only optional grant is the dealer site
  // (test 4); revokeExtraGrants removes it the same way it removes the bridge build's leftover https://www.facebook.com/*,
  // and the operator would ask for it again through the allow dialog (ensureSiteGrant, unchanged).
  it('11. revokeExtraGrants removes the undeclared optional grant (the dealer site), reports it, and opens no page', async () => {
    const before = fake.market.publishes.length;
    expect(await extraGrants()).toEqual([SITE_PATTERN]);
    const pagesBefore = context.pages().length;
    const r = await previewOperator().revokeExtraGrants({ page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) });
    expect(r).toEqual({ removed: [SITE_PATTERN], remaining: [] });
    expect(await extraGrants()).toEqual([]);
    expect(context.pages().length).toBe(pagesBefore);
    expect(context.pages().some((p) => !p.isClosed() && p.url().startsWith(DEALER_ORIGIN))).toBe(false);
    // A second run finds nothing to remove.
    expect(await previewOperator().revokeExtraGrants({ page: await sup!.page(ACC), account, photoBytes: async () => Buffer.alloc(0) })).toEqual({ removed: [], remaining: [] });
    await expectNothingLeftOpen(before);
  }, 120_000);
});
