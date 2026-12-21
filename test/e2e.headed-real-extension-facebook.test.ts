import { X509Certificate, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import { FACEBOOK_BASE_URL, type AccountTarget, type InboxReport, type JobEnvelope, type JobKind, type ListingPackage } from '../src/shared/protocol.js';
import { adapterResolver } from '../src/worker/adapters/registry.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { createExtensionBridgeProvider } from '../src/worker/extension/provider.js';
import { Journal } from '../src/worker/journal.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import type { ExtensionSpec } from '../src/worker/extension/spec.js';
import { MARKET_LISTER_BRIDGE_EXPECTED_ID, marketListerBridgeSpec, tightBridgeCopy } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  LICENSE_FIXTURE_KEY,
  fakeLaunchArgsWithLicense,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified.
 *
 * The combined headed run: the REAL vendored Market Lister bridge 1.4.3 in the worker's own BrowserSupervisor headed
 * runtime (real Xvfb display, kernel profile guard on a provisioned lock root, the tree check before launch and the
 * loaded-extension check after it), driven by runJob with the production adapter resolver
 * (adapterResolver({ facebookVia: 'extension' }), production poll and deadline defaults) and the production bridge
 * provider, against the fake Facebook server. e2e.real-extension-facebook.test.ts covers the same adapter headless and
 * outside the supervisor; this file adds the headed runtime and a worker restart on the same profile.
 *
 * TEST LAUNCH ONLY: chromium.launchPersistentContext is wrapped to append the fake host mapping (--no-proxy-server, the
 * host resolver rules that send www.facebook.com and the license host to the fake and everything else to NOTFOUND) and
 * the fake's certificate pin. The supervisor's own launch options are kept unchanged. Every other launch method is
 * refused.
 *
 * NOT RUN here (owner gate): VM reboot recovery, the G10 worker, live Facebook. The "worker stop" below is a graceful
 * BrowserSupervisor.closeAll during a job, not a SIGKILL of the worker process.
 * No request header, cookie, key or password is printed. Every wait is on a page or fake condition.
 */
headedDescribe('headed real extension 1.4.3 (worker BrowserSupervisor, real Xvfb, kernel guard; fake-facebook fixture only; live Facebook unverified)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }

  // Set in beforeAll from a 0755/0644 copy: the supervisor's tree check refuses a group-writable checkout (G10 W2h).
  let spec: ExtensionSpec;
  const cloudKey = generateEd25519();
  const config = defaultConfig(cloudKey);
  const ACC = 'acc_fbh';
  const account: AccountTarget = { account_id: ACC, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: FAKE_FB_USER.vanity };
  const PHOTO = Buffer.from('fixture-photo-bytes');
  const pkg: ListingPackage = {
    listing_id: 'lst_fh1', vehicle_id: 'veh_fh1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'FH1', year: 2021, make: 'Toyota',
    model: 'Camry', trim: 'SE', mileage: 1000, price_usd: 15000, title: '2021 Toyota Camry', description: 'Fixture listing.',
    photos: [{ photo_id: 'ph1', sha256: sha256Hex(PHOTO), content_type: 'image/png' }],
  };

  let root = '';
  let runtimeDir = '';
  let profiles = '';
  let dbPath = '';
  let fake: FakeFacebook;
  let spki = '';
  let locks: ProvisionedLockRoot;
  let sup: BrowserSupervisor;
  let display: RecordingDisplay;
  const displays: RecordingDisplay[] = [];
  const supervisors: BrowserSupervisor[] = [];
  const openJournals = new Set<Journal>();
  const identities: BrowserIdentityReport[] = [];
  const foreign: string[] = [];
  const misrouted: string[] = [];
  const logLines: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  let jobCounter = 0;
  let threadId = '';
  let anchorId = '';
  let firstCreate: JobEnvelope;
  let crashCreate: JobEnvelope;

  const logger: Logger = {
    log: (level, msg, fields) => void logLines.push(JSON.stringify([level, msg, fields ?? null])),
    child: () => logger,
  };

  const leases = new Map<string, JobEnvelope['lease']>();
  function makeEnvelope(kind: JobKind, payload: unknown, jobId = `job_${kind}_${++jobCounter}`): JobEnvelope {
    const hash = sha256Hex(canonicalJson(payload));
    const fields = {
      job_id: jobId, attempt_no: 1, device_id: 'dev_a', account_id: ACC, operation_id: `op_${jobId}`, payload_hash: hash,
      issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z',
    };
    const lease = signLease(config, fields);
    leases.set(jobId, lease);
    return {
      envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind, tenant_id: 'ten_a', dealership_id: 'dlr_a',
      device_id: 'dev_a', account_id: ACC, attempt_no: 1, payload, payload_hash: hash, lease,
    } as JobEnvelope;
  }
  const createEnv = () => makeEnvelope('CREATE_LISTING', { account, listing: pkg });
  const syncEnv = () => makeEnvelope('SYNC_INBOX', { account });
  const replyEnv = (text: string) =>
    makeEnvelope('SEND_REPLY', { account, lead_id: 'lead_1', external_thread_id: threadId, in_reply_to_external_message_id: anchorId, text });

  /** One worker process's executor: production resolver and bridge provider over the given supervisor and journal. */
  interface WorkerRun {
    journal: Journal;
    inboxReports: InboxReport[];
    run: (env: JobEnvelope) => ReturnType<typeof runJob>;
  }
  function workerRun(s: BrowserSupervisor): WorkerRun {
    const journal = new Journal(dbPath);
    openJournals.add(journal);
    const inboxReports: InboxReport[] = [];
    const deps = {
      identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem },
      journal,
      client: {
        async events() { return { accepted: 1 }; },
        async inbox(report: InboxReport) { inboxReports.push(report); return { ingested: report.threads.length }; },
        async beginSend(job: string) { return { lease: leases.get(job)! }; },
      },
      browsers: s,
      photos: { get: async () => PHOTO },
      logger,
      evidenceDir: path.join(root, 'ev'),
      leaseMarginMs: 5000,
      adapterFor: adapterResolver({ facebookVia: 'extension', pilotFacebookAccountId: ACC }),
      extensionBridgeFor: createExtensionBridgeProvider({ contextFor: (a) => s.context(a), spec, bridgeOptions: { logger }, logger }),
    } as unknown as ExecutorDeps;
    return { journal, inboxReports, run: (env) => runJob(deps, env, performance.now()) };
  }
  function closeJournal(j: Journal): void {
    if (openJournals.delete(j)) j.close();
  }

  function newSupervisor(): BrowserSupervisor {
    display = new RecordingDisplay({ runtimeDir });
    displays.push(display);
    const s = new BrowserSupervisor(profiles, {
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
    supervisors.push(s);
    return s;
  }

  /** Launches through the supervisor and proves it: pinned chrome, not headless, this lease's Xvfb, the pinned extension loaded. */
  async function launchAndProve(s: BrowserSupervisor): Promise<BrowserContext> {
    const before = identities.length;
    const context = await s.context(ACC);
    expect(identities.length, 'the supervisor reports one identity per launch').toBe(before + 1);
    const report = identities.at(-1)!;
    const lease = display.seen.at(-1)!;
    expect(report.mode).toBe('headed');
    expect(report.headless).toBe(false);
    expect(report.display).toBe(lease.display);
    await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
    const prefix = `chrome-extension://${MARKET_LISTER_BRIDGE_EXPECTED_ID}/`;
    if (!context.serviceWorkers().some((w) => w.url().startsWith(prefix))) await context.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(prefix), timeout: 20_000 });
    return context;
  }

  async function activate(context: BrowserContext, key: string): Promise<void> {
    const page = await context.newPage();
    try {
      await page.goto(`chrome-extension://${MARKET_LISTER_BRIDGE_EXPECTED_ID}/src/bridge/activate.html`);
      await page.locator('#key').fill(key);
      const submit = page.locator('#activate-form button[type=submit], #activate-form button').first();
      await submit.waitFor({ state: 'visible' });
      await page.waitForFunction(() => !(document.querySelector('#activate-form button') as HTMLButtonElement | null)?.disabled);
      await submit.click();
      await page.waitForFunction(() => {
        const text = document.getElementById('verdict')?.textContent ?? '';
        return text !== '' && text !== 'Checking...';
      }, undefined, { timeout: 30_000 });
    } finally {
      await page.close();
    }
  }

  /** Sign in like a person on the fake's login page. */
  async function signIn(page: Page): Promise<void> {
    const before = fake.logins;
    await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded' });
    await page.locator('#email').fill(FAKE_FB_USER.email);
    await page.locator('#pass').fill(FAKE_FB_USER.password);
    await page.locator('#loginbutton').click();
    await expect.poll(() => fake.logins > before && fake.signedIn, { timeout: 30_000, interval: 100 }).toBe(true);
    await page.waitForLoadState('domcontentloaded');
  }

  function guardContext(context: BrowserContext): void {
    // A request to another host name gets no answer (host resolver rules); only an ANSWER from a host other than the fake counts as a leak.
    context.on('response', (r) => {
      const u = new URL(r.url());
      if (!['chrome-extension:', 'data:', 'about:'].includes(u.protocol) && u.origin !== 'https://www.facebook.com' && u.hostname !== '127.0.0.1' && u.hostname !== 'example-project-ref.supabase.co') foreign.push(u.origin);
    });
    context.on('response', (r) => {
      const u = new URL(r.url());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      void r.serverAddr().then((addr) => {
        if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
      }).catch(() => undefined);
    });
  }

  let run: WorkerRun;

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-realext-'));
    spec = marketListerBridgeSpec({ dir: tightBridgeCopy(root) });
    runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    mkdirSync(path.join(root, 'j'));
    dbPath = path.join(root, 'j', 'journal.db');
    fake = await startFakeFacebook();
    spki = createHash('sha256').update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

    // TEST LAUNCH ONLY: the supervisor's options plus the fake host mapping; never a launch without --no-proxy-server.
    const original = chromium.launchPersistentContext.bind(chromium);
    spies.push(
      vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
        const context = await original(userDataDir, {
          ...options,
          args: [...(options.args ?? []), ...fakeLaunchArgsWithLicense(fake), `--ignore-certificate-errors-spki-list=${spki}`],
          ...FAKE_CONTEXT_OPTIONS,
        });
        guardContext(context);
        return context;
      }) as never),
      vi.spyOn(chromium, 'launch').mockImplementation((async (_o?: LaunchOptions) => { throw new Error('test: only launchPersistentContext is allowed'); }) as never),
      vi.spyOn(chromium, 'launchServer').mockImplementation((async () => { throw new Error('test: launchServer is refused'); }) as never),
      vi.spyOn(chromium, 'connectOverCDP').mockImplementation((async () => { throw new Error('test: connectOverCDP is refused'); }) as never),
    );

    sup = newSupervisor();
    await display.reconcileOrphans();
    await launchAndProve(sup);
    run = workerRun(sup);
  }, 150_000);

  afterAll(async () => {
    for (const s of supervisors) await s.closeAll().catch(() => undefined);
    for (const j of [...openJournals]) closeJournal(j);
    for (const d of displays) await d.reconcileOrphans().catch(() => undefined);
    for (const s of spies) s.mockRestore();
    await fake?.close().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('license gate: signed in but not activated, CREATE_LISTING is not sent (KEY_ABSENT) and nothing is published', async () => {
    await signIn(await sup.page(ACC));
    const out = await run.run(createEnv());
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(JSON.stringify(out.result)).toContain('KEY_ABSENT');
    expect(fake.market.publishes).toEqual([]);
  }, 180_000);

  it('activates the extension with the fixture key (key in the request body, never in a URL)', async () => {
    await activate(await sup.context(ACC), LICENSE_FIXTURE_KEY);
    expect(fake.license.keyInBody).toBe(true);
    expect(fake.license.keyInUrl).toBe(false);
  }, 90_000);

  it('SYNC_INBOX through the headed runtime reads the recorded thread', async () => {
    const out = await run.run(syncEnv());
    expect(out, JSON.stringify(out)).toMatchObject({ outcome: 'VERIFIED' });
    const report = run.inboxReports.at(-1)!;
    expect(report.account_id).toBe(ACC);
    const t = report.threads[0]!;
    threadId = t.external_thread_id;
    anchorId = t.messages.filter((m) => m.direction === 'IN').at(-1)!.external_message_id;
    expect(threadId).toMatch(/^fb:\d+:[0-9A-Za-z._-]+$/);
  }, 180_000);

  it('CREATE_LISTING publishes exactly once with the fake listing id; the same envelope again publishes nothing more', async () => {
    fake.market.publishMode = 'success';
    fake.market.listings.length = 0;
    const before = fake.market.publishes.length;
    firstCreate = createEnv();
    const out = await run.run(firstCreate);
    expect(out, JSON.stringify(out)).toMatchObject({ outcome: 'VERIFIED' });
    expect(fake.market.publishes.length).toBe(before + 1);
    expect((out.result as { external_listing_id?: string }).external_listing_id).toBe(fake.market.listings[0]!.id);
    const again = await run.run(firstCreate);
    expect(again.outcome).toBe('VERIFIED');
    expect(fake.market.publishes.length).toBe(before + 1);
    expect(run.journal.attemptsFor(firstCreate.job_id).length).toBe(1);
  }, 300_000);

  it('SEND_REPLY sends the authorized text exactly once; the same envelope again sends none', async () => {
    const before = fake.market.replies.length;
    const env = replyEnv('Yes, it is still available.');
    const out = await run.run(env);
    expect(['VERIFIED', 'UNKNOWN']).toContain(out.outcome);
    expect(fake.market.replies.length).toBe(before + 1);
    expect(fake.market.replies.at(-1)).toBe('Yes, it is still available.');
    await run.run(env);
    expect(fake.market.replies.length).toBe(before + 1);
    expect(run.journal.attemptsFor(env.job_id).length).toBe(1);
  }, 300_000);

  it('the browser closed by a worker stop right after the publish: the job is never reported not-sent', async () => {
    fake.market.publishMode = 'success';
    fake.market.listings.length = 0;
    const before = fake.market.publishes.length;
    crashCreate = createEnv();
    const running = run.run(crashCreate);
    await expect.poll(() => fake.market.publishes.length > before, { timeout: 150_000, interval: 10 }).toBe(true);
    await sup.closeAll();
    const out = await running;
    expect(['UNKNOWN', 'VERIFIED'], JSON.stringify(out)).toContain(out.outcome);
    expect(fake.market.publishes.length).toBe(before + 1);
    expect(run.journal.attemptsFor(crashCreate.job_id).length).toBe(1);
  }, 300_000);

  it('worker restart (new supervisor, display, journal object and bridge provider on the same profile): no second publish for either create, license and session survive', async () => {
    closeJournal(run.journal);
    const pubs = fake.market.publishes.length;
    const reps = fake.market.replies.length;
    sup = newSupervisor();
    await display.reconcileOrphans();
    await launchAndProve(sup);
    run = workerRun(sup);
    const crashAgain = await run.run(crashCreate);
    expect(['UNKNOWN', 'VERIFIED']).toContain(crashAgain.outcome);
    const firstAgain = await run.run(firstCreate);
    expect(firstAgain.outcome).toBe('VERIFIED');
    expect(fake.market.publishes.length).toBe(pubs);
    expect(run.journal.attemptsFor(crashCreate.job_id).length).toBe(1);
    expect(run.journal.attemptsFor(firstCreate.job_id).length).toBe(1);
    const sync = await run.run(syncEnv());
    expect(sync, JSON.stringify(sync)).toMatchObject({ outcome: 'VERIFIED' });
    expect(run.inboxReports.at(-1)!.threads.length).toBeGreaterThanOrEqual(1);
    expect(fake.market.replies.length).toBe(reps);
  }, 300_000);

  it('nothing left the fake and no log line carries the license key or the password', () => {
    expect(fake.outsideHits).toEqual([]);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
    expect(fake.license.keyInUrl).toBe(false);
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      expect(line.includes(LICENSE_FIXTURE_KEY), 'a log line carries the license key').toBe(false);
      expect(line.includes(FAKE_FB_USER.password), 'a log line carries the password').toBe(false);
    }
  });
});
