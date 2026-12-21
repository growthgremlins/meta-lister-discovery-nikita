import { X509Certificate, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, resumeDealership } from '../src/cloud/services/controls.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { requestReconcile } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { createVehicle, updateVehicle } from '../src/cloud/services/vehicles.js';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { createLogger, type Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL } from '../src/shared/protocol.js';
import { createStoreUiFacebookAdapter, payloadRetireTarget } from '../src/worker/adapters/store_ui_facebook.js';
import { descriptionSha256, type AccountScreen, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import type { DeviceIdentity } from '../src/worker/identity.js';
import { Journal, type AttemptRecord } from '../src/worker/journal.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { WorkerRunner, type RunnerDeps } from '../src/worker/runner.js';
import { MARKET_LISTER_STORE_TEST_ID, keyedStoreCopy } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { newAccountMarket, type FakeAccountMarket } from './fixtures/facebook-fake/account-market.js';
import {
  DEALER_HOST,
  DEALER_ORIGIN,
  FAKE_CONTEXT_OPTIONS,
  LICENSE_FIXTURE_KEY,
  LICENSE_HOST,
  PICTURE_HOST,
  fakeLaunchArgs,
  fakeLaunchArgsWithStore,
  mapFakeFacebook,
  startFakeFacebook,
  type FakeFacebook,
  type FakeFacebookMapping,
  type FakeUser,
} from './fixtures/facebook-fake/server.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { solidPng } from './helpers/png.js';
import {
  VEHICLES,
  creditListing,
  dealerVdpHtml,
  nameStockNumberOnListing,
  sourceUrlOf,
  storeTextOf,
  titleOf,
  twinStoreUiStandIn,
  vehicleForPath,
  type RehearsalVehicle,
} from './tools/autonomous-pilot-listing-fixtures.js';
import { openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';

/**
 * LABEL: SIMULATED rehearsal (task e2e-5a). Fake Facebook and fake GHL; testmarket-grade evidence only. Live Facebook
 * and live GHL are NOT RUN; every Facebook selector, path and phrase the page modules and the fake use is UNVERIFIED
 * against live Facebook. This is never a LIVE result.
 *
 * The listing half of the autonomous Facebook pilot (docs/ops/AUTONOMOUS_PILOT_ACCEPTANCE.md, gap 3 and gate P9),
 * through the cloud's own wiring: the real cloud HTTP server (startCloudServer), one box paired over HTTP, the worker's
 * own WorkerRunner (heartbeat, claim, begin-send, report, journal) with the Store-UI Facebook adapter, the listing
 * planner (planListings, lst-3 retire), the unattended pilot policy (pil-4a/4d: allowed kinds, daily ramp, active hours,
 * vehicle assignment) and the job ledger. Two Facebook pilot accounts (A and B) on that one box, each its own fake
 * Facebook person with its own selling list. Nothing here sets realCustomerWrites.
 *
 * Steps, each counted at the fakes (exactly one external effect per business operation: one listing per vehicle, at most
 * one retire):
 *   1. two approved vehicles assigned, one per account (a vehicle is never on two accounts); the planner queues one
 *      CREATE_LISTING each; each is VERIFIED by the adapter's read-back on its own account's selling list;
 *   2. the ramp holds the next create: account A is at its pilot ramp for the day, so its next vehicle's plan is HELD
 *      (ACCOUNT_AT_DAILY_LIMIT) and no job exists for it;
 *   3. the cloud goes down between the publish and its report: the worker retries the REPORT, never the create; the
 *      same job ends VERIFIED and the vehicle has one listing;
 *   4. account B is paused, then the dealership-wide stop is on, with B's create already QUEUED: neither lets the job out
 *      (it stays QUEUED, nothing is published, the planner plans nothing during the stop); after the resume it runs once;
 *   5a. a sold vehicle whose listing shows the realistic Store text (no VIN, no stock number): the lst-3 retire is
 *      queued under the pilot policy, but the item page cannot prove it is this vehicle (facebook_retire.ts
 *      itemIdentified), so it is refused before any click (FAILED, PRECONDITION_FAILED, nothing marked sold); the
 *      listing waits RETIRING for staff and the planner never asks again. (Asserted exactly as today's code produces it.)
 *   5b. ASSUMPTION VARIANT, UNVERIFIED (V1's published listing is made to show a `Stock #:` line after its create was
 *      VERIFIED; the Store 1.3.0 build never types one, D35, see storeTextOf): the same lst-3 planner path retires the
 *      sold listing, VERIFIED, marked sold once; a later planner run queues no second retire;
 *   6. the browser dies right after Publish: the create is UNKNOWN; the worker restarts with its journal; only a read
 *      settles it (VERIFY_OPERATION). The Store's description names no VIN or stock number, so the read-back cannot
 *      identify the look-alike: the cloud records RECONCILE_INCONCLUSIVE, the create stays UNKNOWN, and the planner
 *      queues nothing more for that vehicle (WAITING_RECONCILIATION; since D88 the account itself is not held, and
 *      this step still runs last). Never a second listing.
 *   7. hygiene: answers only from the fakes, one listing per published vehicle, no GHL write, no secret in the logs.
 *
 * Two harnesses (the pattern of test/e2e.store-ui-inbox.test.ts and test/e2e.autonomous-pilot-conversation.test.ts):
 *   HEADED (the acceptance harness, Linux CI with Xvfb and passwordless sudo): the PR #135 Store-UI harness, the worker's
 *   BrowserSupervisor on real Xvfb with the kernel profile guard and the vendored Store 1.3.0 build loaded, the real
 *   Store-UI create (side panel, Chrome's dialog, typing on the account's own screen),
 *   chromium.launchPersistentContext wrapped to add the fake host mapping and certificate pin, every other launch method
 *   refused. NOT YET RUN at the time of writing (needs Linux, Xvfb, sudo).
 *   HEADLESS TWIN (runs anywhere, including Windows): the same steps on plain headless persistent contexts routed to the
 *   fake (mapFakeFacebook). The real adapter's screen-driven create is replaced by a SIMULATED stand-in
 *   (twinStoreUiStandIn: it publishes onto the account's selling list as Publish would, then identifies the listing with
 *   the real adapter's read-back); find, verify, reconcile and retire are the real adapter's. Portable evidence only,
 *   NOT the acceptance run.
 */

// Synthetic people and passwords: fixture text, never real accounts.
const USER_A: FakeUser = { email: 'pilot.list.a@example.test', password: 'fixture-pw-list-a-51', vanity: 'pilot.list.a', id: '100000000000051' };
const USER_B: FakeUser = { email: 'pilot.list.b@example.test', password: 'fixture-pw-list-b-52', vanity: 'pilot.list.b', id: '100000000000052' };
const CHI = 'America/Chicago';
const PANEL_URL = `chrome-extension://${MARKET_LISTER_STORE_TEST_ID}/src/panel/index.html`;
/** How long a held job is watched to show it does not move (several worker polls and heartbeats). */
const HOLD_MS = 3_000;

function makeLogger(lines: string[]): Logger {
  const logger: Logger = {
    log: (level, msg, fields) => void lines.push(JSON.stringify([level, msg, fields ?? null])),
    child: () => logger,
  };
  return logger;
}

async function signIn(fake: FakeFacebook, page: Page, user: FakeUser): Promise<void> {
  const before = fake.logins;
  await page.goto(`${FACEBOOK_BASE_URL}/login/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#email').fill(user.email);
  await page.locator('#pass').fill(user.password);
  await page.locator('#loginbutton').click();
  await vi.waitFor(
    () => {
      if (!(fake.logins > before)) throw new Error('fake Facebook sign-in not observed');
    },
    { timeout: 30_000, interval: 100 },
  );
  await page.waitForLoadState('domcontentloaded');
}

/** What the worker's runner and executor use of the browser supervisor. */
type WorkerBrowsers = RunnerDeps['browsers'];

/** One harness: the worker's browsers, the accounts' onboarding and the guards of the harness. */
interface BrowserRig {
  fake: FakeFacebook;
  root: string;
  /** A new set of worker browsers, as a (re)started worker builds them; `authorize` is the runner's isAuthorized. */
  browsers(authorize: (accountId: string) => boolean): Promise<WorkerBrowsers>;
  /** Staff onboarding before the runner: the salesperson signs in in the account's own profile (headed: and sets up the Store). */
  onboard(browsers: WorkerBrowsers, accountId: string, user: FakeUser): Promise<void>;
  /** The adapter the worker runs: the real Store-UI adapter (headed) or the twin's stand-in around it. */
  adapter(base: MarketplaceAdapter): MarketplaceAdapter;
  /** Kills the account's browser as a worker crash would. */
  crash(browsers: WorkerBrowsers, accountId: string): Promise<void>;
  /** The account's own selling list on the fake. */
  marketOf(accountId: string): FakeAccountMarket;
  /** Set by a step: runs once a publish of that account reached the fake (crash or outage injection). */
  onPublish: ((accountId: string) => Promise<void>) | undefined;
  hygiene(): void;
  close(): Promise<void>;
}

interface Rehearsal {
  h: CrmHarness;
  admin: StaffPrincipal;
  owner: StaffPrincipal;
  rig: BrowserRig;
  dealershipId: string;
  accountA: string;
  accountB: string;
  vehicleIds: Map<RehearsalVehicle['key'], string>;
  ghlMark: number;
  cloudLog: string[];
  workerLog: string[];
  runner(): WorkerRunner;
  /** The running worker's own attempt journal for one job (read-only; the box's record of what it did). */
  attempts(jobId: string): AttemptRecord[];
  browsers(): WorkerBrowsers;
  /** Creates the vehicle in the cloud (approved Store description, dealer source page, one photo). */
  addVehicle(key: RehearsalVehicle['key']): Promise<string>;
  stopWorker(): Promise<void>;
  /** Starts a new runner (journal reopened from disk, new browsers) and waits until it sees these accounts READY. */
  startWorker(ready: string[]): Promise<void>;
  stopCloud(): Promise<void>;
  startCloud(): Promise<void>;
  close(): Promise<void>;
}

/** The cloud, one paired box, two pilot accounts on the unattended policy, and the running worker. */
async function openRehearsal(makeRig: () => Promise<BrowserRig>): Promise<Rehearsal> {
  const h = await openCrmHarness();
  const rig = await makeRig();
  const { cloud, admin, tenantId } = h.t;
  const tag = randomBytes(3).toString('hex');

  const dealership = await createDealership(cloud, tenantId, `E2E-5A dealership ${tag}`, CHI);
  const dealershipId = String(dealership['dealership_id']);
  const owner = principalForUser(await createStaffUser(cloud, { tenantId, email: `e2e5a-owner-${tag}@example.test`, role: 'tenant_admin', password: 'fixture-pw-owner-e2e5a' }));
  // The dealership's own caps stay out of the way: the pilot policy's ramp is what is rehearsed.
  await setListingPolicy(cloud, admin, dealershipId, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });

  const cloudLog: string[] = [];
  const logger = createLogger({ svc: 'cloud-e2e5a' }, (line) => void cloudLog.push(line));
  let server = await startCloudServer({ cloud, host: '127.0.0.1', reaperIntervalMs: 0, logger });
  const port = Number(new URL(server.url).port);

  // The box: paired over HTTP with a one-time code, as the installer does. One box, both salesperson accounts.
  const { code } = await createPairingCode(cloud, admin, { dealershipId, deviceName: 'e2e-5a box' });
  const identity: DeviceIdentity = await CloudClient.pair(server.url, code, { deviceName: 'e2e-5a box', agentVersion: '0.1.0' });
  const accountFor = async (user: FakeUser, displayName: string) => {
    const account = await createAccount(cloud, admin, { deviceId: identity.device_id, displayName, platform: 'facebook_marketplace', externalHandle: user.vanity });
    const id = String(account['account_id']);
    await setAccountReady(cloud, admin, id);
    return id;
  };
  const accountA = await accountFor(USER_A, 'Pilot listing seller A');
  const accountB = await accountFor(USER_B, 'Pilot listing seller B');

  // pil-4a/4d and lst-3: both listed pilot accounts on the UNATTENDED policy (platform admin acceptance reference). A's
  // ramp allows one create a day, so its second vehicle waits (step 2); B's allows the four it gets. One retire each.
  await setFacebookPostingList(cloud, [accountA, accountB]); // D47: their Facebook posting switches are on
  cloud.config.pilotUnattended = true;
  const kinds = ['CREATE_LISTING', 'RETIRE_LISTING'];
  await setPilotPolicy(cloud, owner, accountA, { allowed_kinds: kinds, daily_ramp: [{ CREATE_LISTING: 1, RETIRE_LISTING: 1 }], active_hours: '00:00-24:00' });
  await setPilotPolicy(cloud, owner, accountB, { allowed_kinds: kinds, daily_ramp: [{ CREATE_LISTING: 5, RETIRE_LISTING: 1 }], active_hours: '00:00-24:00' });
  for (const acc of [accountA, accountB]) await setPilotUnattended(cloud, admin, acc, { on: true, acceptanceRef: 'e2e-5a SIMULATED rehearsal' }, new Date());

  // Each salesperson's own selling list on the fake (the Store's describe text is set per vehicle by the steps).
  rig.fake.accounts.set(USER_A.id, newAccountMarket({ threads: [], listings: [] }));
  rig.fake.accounts.set(USER_B.id, newAccountMarket({ threads: [], listings: [] }));
  rig.fake.dealerPhotos = 3;

  const base = createStoreUiFacebookAdapter({
    pilotAccountIds: [accountA, accountB],
    extensionId: MARKET_LISTER_STORE_TEST_ID,
    dealerOrigins: [DEALER_ORIGIN],
    // lst-3: the retire target comes from the job's own payload (the vehicle the cloud names), never from a page.
    retireTarget: payloadRetireTarget,
  });
  const adapter = rig.adapter(base);

  const workerLog: string[] = [];
  const journalPath = path.join(rig.root, 'journal.db');
  const evidenceDir = path.join(rig.root, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  let current: WorkerRunner | undefined;
  let journal: Journal | undefined;
  // Before the runner's first heartbeat only these accounts may open a browser (staff sign-in); after it, the runner decides.
  const authorize = (id: string) => (current ? current.isAuthorized(id) : id === accountA || id === accountB);
  let browsers = await rig.browsers(authorize);
  await rig.onboard(browsers, accountA, USER_A);
  await rig.onboard(browsers, accountB, USER_B);

  const startWorker = async (ready: string[]) => {
    journal = new Journal(journalPath);
    current = new WorkerRunner(
      {
        identity,
        journal,
        client: new CloudClient(identity),
        browsers,
        photos: { get: async () => Buffer.alloc(0) } as unknown as RunnerDeps['photos'],
        logger: makeLogger(workerLog),
        evidenceDir,
        leaseMarginMs: 5000,
        adapterFor: () => adapter,
      },
      { pollMs: 100, heartbeatMs: 300, maxConcurrent: 1, agentVersion: '0.1.0' },
    );
    await current.start();
    const r = current;
    await vi.waitFor(
      () => {
        for (const id of ready) if (!r.isAuthorized(id)) throw new Error(`the runner has not seen ${id} READY yet`);
      },
      { timeout: 30_000, interval: 100 },
    );
  };
  await startWorker([accountA, accountB]);

  const vehicleIds = new Map<RehearsalVehicle['key'], string>();
  const photo = solidPng(8, 6, [30, 90, 200]);
  const reh: Rehearsal = {
    h,
    admin,
    owner,
    rig,
    dealershipId,
    accountA,
    accountB,
    vehicleIds,
    ghlMark: h.fake.requests.length,
    cloudLog,
    workerLog,
    runner: () => current!,
    attempts: (jobId) => journal!.attemptsFor(jobId),
    browsers: () => browsers,
    async addVehicle(key) {
      const v = VEHICLES[key];
      const row = await createVehicle(cloud, admin, {
        dealershipId,
        vin: v.vin,
        stockNumber: v.stockNumber,
        year: v.year,
        make: v.make,
        model: v.model,
        trim: v.trim,
        mileage: v.mileage,
        priceCents: v.priceUsd * 100,
        description: 'Dealer-supplied fixture description.',
        photos: [{ contentType: 'image/png', bytes: photo }],
        sourceUrl: sourceUrlOf(v),
        storeDescriptionSha256: descriptionSha256(storeTextOf(v)),
      });
      vehicleIds.set(key, String(row['vehicle_id']));
      return String(row['vehicle_id']);
    },
    async stopWorker() {
      await current!.stop(10_000);
    },
    async startWorker(ready) {
      browsers = await rig.browsers(authorize);
      await startWorker(ready);
    },
    async stopCloud() {
      await server.close();
    },
    async startCloud() {
      server = await startCloudServer({ cloud, host: '127.0.0.1', port, reaperIntervalMs: 0, logger });
    },
    async close() {
      await current?.stop(5_000).catch(() => undefined);
      await server.close().catch(() => undefined);
      await rig.close().catch(() => undefined);
      await setFacebookPostingList(cloud, []).catch(() => undefined);
      cloud.config.pilotUnattended = false;
      await h.close().catch(() => undefined);
    },
  };
  return reh;
}

type JobRow = { job_id: string; kind: string; state: string; account_id: string; result: Record<string, unknown> | null; failure_reason: string | null; payload: Record<string, unknown> };
type PlanRow = { plan_id: string; intent: string; state: string; account_id: string | null; hold_reasons: string[] };

/** The steps, shared by both harnesses. `reh()` is read inside each test (beforeAll fills it). */
function listingSteps(reh: () => Rehearsal): void {
  const db = () => reh().h.db;
  const cloud = () => reh().h.t.cloud;
  const vid = (key: RehearsalVehicle['key']) => reh().vehicleIds.get(key)!;
  /** Jobs of one kind for a vehicle (a create carries payload.listing.vehicle_id; a retire its listing's id). */
  const jobsFor = (key: RehearsalVehicle['key'], kind: string) =>
    db().query<JobRow>(
      `SELECT j.job_id, j.kind, j.state, j.account_id, j.result, j.failure_reason, j.payload FROM jobs j
       WHERE j.kind = $2 AND (j.payload->'listing'->>'vehicle_id' = $1
         OR (j.payload->>'listing_id') IN (SELECT l.listing_id FROM listings l WHERE l.vehicle_id = $1))
       ORDER BY j.created_at, j.job_id`,
      [vid(key), kind],
    );
  const onlyJob = async (key: RehearsalVehicle['key'], kind: string) => {
    const rows = await jobsFor(key, kind);
    expect(rows, `${key} ${kind} jobs`).toHaveLength(1);
    return rows[0]!;
  };
  const waitState = (key: RehearsalVehicle['key'], kind: string, state: string, timeout = 90_000) =>
    expect
      .poll(async () => (await jobsFor(key, kind)).map((j) => (j.state === 'FAILED' ? `FAILED:${j.failure_reason}` : j.state)).join(','), { timeout, interval: 100 })
      .toBe(state);
  const listingsRow = (key: RehearsalVehicle['key']) =>
    db().query<{ listing_id: string; account_id: string; status: string; external_listing_id: string | null }>(
      'SELECT listing_id, account_id, status, external_listing_id FROM listings WHERE vehicle_id = $1',
      [vid(key)],
    );
  const plans = (key: RehearsalVehicle['key']) =>
    db().query<PlanRow>('SELECT plan_id, intent, state, account_id, hold_reasons FROM listing_plans WHERE vehicle_id = $1 ORDER BY created_at, plan_id', [vid(key)]);
  const openPlan = async (key: RehearsalVehicle['key']) => {
    const open = (await plans(key)).filter((p) => ['PROPOSED', 'HELD', 'QUEUED'].includes(p.state));
    expect(open, `${key} open plans`).toHaveLength(1);
    return open[0]!;
  };
  const audits = (action: string) =>
    db().query<{ action: string; target: string | null; data: Record<string, unknown> }>(
      'SELECT action, target, data FROM audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY at, audit_id',
      [reh().h.t.tenantId, action],
    );
  /** The pilot policy's own record of one unattended job (pil-4a): exactly one per job. */
  const unattendedUse = async (jobId: string) => {
    const used = (await audits('PILOT_UNATTENDED_USED')).filter((a) => a.target === jobId);
    expect(used, `PILOT_UNATTENDED_USED for ${jobId}`).toHaveLength(1);
    return used[0]!.data;
  };
  const plan = () => planListings(cloud(), reh().dealershipId, new Date());
  /** One planner pass with this vehicle's Store text on the fake's describe endpoint (headed: the Store writes it). */
  const planFor = (key: RehearsalVehicle['key']) => {
    reh().rig.fake.describe.text = storeTextOf(VEHICLES[key]);
    return plan();
  };
  const assign = (accountId: string, key: RehearsalVehicle['key']) => assignPilotVehicle(cloud(), reh().owner, { accountId, vehicleId: vid(key) });
  /** Listings of this vehicle on the account's own selling list at the fake (the external effect). */
  const onFake = (accountId: string, key: RehearsalVehicle['key']) => reh().rig.marketOf(accountId).listings.filter((l) => l.title === titleOf(VEHICLES[key]));
  /** Listings of this vehicle on every account at the fake. */
  const everywhere = (key: RehearsalVehicle['key']) => [reh().accountA, reh().accountB].flatMap((acc) => onFake(acc, key));
  const allListings = () => [reh().accountA, reh().accountB].reduce((n, acc) => n + reh().rig.marketOf(acc).listings.length, 0);
  /** One create of this vehicle on this account, VERIFIED, matching exactly one listing on that account's own list. */
  const expectOneVerifiedCreate = async (key: RehearsalVehicle['key'], acc: string) => {
    const job = await onlyJob(key, 'CREATE_LISTING');
    expect(job.state).toBe('VERIFIED');
    expect(job.account_id).toBe(acc);
    const mine = onFake(acc, key);
    expect(mine).toHaveLength(1);
    expect(everywhere(key)).toHaveLength(1);
    expect(job.result?.['external_listing_id']).toBe(mine[0]!.id);
    expect(await listingsRow(key)).toEqual([expect.objectContaining({ account_id: acc, status: 'LIVE', external_listing_id: mine[0]!.id })]);
    return job;
  };

  it('1. two approved vehicles, one per account (never on two): each CREATE_LISTING is VERIFIED by read-back on its own account', async () => {
    const r = reh();
    await r.addVehicle('V1');
    await r.addVehicle('V2');
    // One create at a time, so the Store's describe text on the fake is that vehicle's (the headed Store writes it).
    await assign(r.accountA, 'V1');
    expect((await planFor('V1')).queued).toHaveLength(1);
    await waitState('V1', 'CREATE_LISTING', 'VERIFIED');
    await assign(r.accountB, 'V2');
    // A vehicle is never on two accounts: the second assignment is refused and changes nothing.
    await expect(assign(r.accountB, 'V1')).rejects.toMatchObject({ status: 409, code: 'VEHICLE_ALREADY_ASSIGNED' });
    expect((await planFor('V2')).queued).toHaveLength(1);
    await waitState('V2', 'CREATE_LISTING', 'VERIFIED');

    const v1 = await expectOneVerifiedCreate('V1', r.accountA);
    const v2 = await expectOneVerifiedCreate('V2', r.accountB);
    expect(onFake(r.accountB, 'V1')).toEqual([]);
    expect(onFake(r.accountA, 'V2')).toEqual([]);
    // Each create was admitted and counted by the unattended pilot policy, under its own account's ramp.
    expect(await unattendedUse(v1.job_id)).toMatchObject({ account_id: r.accountA, kind: 'CREATE_LISTING', used_today: 1, daily_limit: 1 });
    expect(await unattendedUse(v2.job_id)).toMatchObject({ account_id: r.accountB, kind: 'CREATE_LISTING', used_today: 1, daily_limit: 5 });
    expect(allListings()).toBe(2);
  }, 240_000);

  it('2. the ramp holds the next create: account A is at its pilot ramp, its next vehicle is HELD and gets no job', async () => {
    const r = reh();
    await r.addVehicle('V5');
    await assign(r.accountA, 'V5');
    expect((await planFor('V5')).queued).toEqual([]);
    const held = await openPlan('V5');
    expect(held.state).toBe('HELD');
    expect(held.hold_reasons[0]).toBe('NO_ELIGIBLE_ACCOUNT');
    expect(held.hold_reasons).toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(held.hold_reasons).not.toContain('ACCOUNT_IN_DOUBT');
    expect(await jobsFor('V5', 'CREATE_LISTING')).toEqual([]);
    expect(await listingsRow('V5')).toEqual([]);
    expect(everywhere('V5')).toEqual([]);
    expect(allListings()).toBe(2);
  }, 60_000);

  it('3. a cloud outage between the publish and its report: the worker retries the report, never the create; VERIFIED once', async () => {
    const r = reh();
    const logFrom = r.workerLog.length;
    let outage = false;
    r.rig.onPublish = async (acc) => {
      if (acc !== r.accountB) return;
      r.rig.onPublish = undefined;
      // The listing is on the fake; the cloud now goes away before the worker can report it.
      await r.stopCloud();
      outage = true;
    };
    await r.addVehicle('V4');
    await assign(r.accountB, 'V4');
    expect((await planFor('V4')).queued).toHaveLength(1);
    await expect.poll(() => outage, { timeout: 90_000, interval: 100 }).toBe(true);
    await expect
      .poll(() => r.workerLog.slice(logFrom).some((l) => l.includes('completion report failed; will retry')), { timeout: 90_000, interval: 100 })
      .toBe(true);
    const during = await onlyJob('V4', 'CREATE_LISTING');
    expect(['CLAIMED', 'SENDING']).toContain(during.state);
    expect(onFake(r.accountB, 'V4')).toHaveLength(1);
    await r.startCloud();
    await waitState('V4', 'CREATE_LISTING', 'VERIFIED', 60_000);
    const after = await expectOneVerifiedCreate('V4', r.accountB);
    expect(after.job_id).toBe(during.job_id);
    expect(allListings()).toBe(3);
  }, 240_000);

  it('4. an account pause and then the dealership-wide stop each hold a QUEUED create before it is sent; after the resume it runs once', async () => {
    const r = reh();
    // The box is off while the plan is made, so the create waits QUEUED for the next claim.
    await r.stopWorker();
    await r.addVehicle('V6');
    await assign(r.accountB, 'V6');
    expect((await planFor('V6')).queued).toHaveLength(1);
    const queued = await onlyJob('V6', 'CREATE_LISTING');
    expect(queued.state).toBe('QUEUED');

    // M10: a session problem (here: staff) pauses account B. The worker comes back; B's job is not handed out.
    await pauseAccount(r.h.db, r.accountB, 'e2e-5a rehearsal account pause');
    await r.startWorker([r.accountA]);
    expect(r.runner().isAuthorized(r.accountB)).toBe(false);
    await new Promise((res) => setTimeout(res, HOLD_MS));
    expect((await onlyJob('V6', 'CREATE_LISTING')).state).toBe('QUEUED');
    expect(everywhere('V6')).toEqual([]);

    // The dealership-wide stop, then B READY again: the stop alone still holds the job, and the planner plans nothing.
    await pauseDealership(cloud(), r.admin, r.dealershipId, 'e2e-5a rehearsal dealership stop');
    await setAccountReady(cloud(), r.admin, r.accountB);
    await vi.waitFor(
      () => {
        if (!r.runner().isAuthorized(r.accountB)) throw new Error('the runner has not seen B READY again');
      },
      { timeout: 30_000, interval: 100 },
    );
    await new Promise((res) => setTimeout(res, HOLD_MS));
    expect((await onlyJob('V6', 'CREATE_LISTING')).state).toBe('QUEUED');
    expect(everywhere('V6')).toEqual([]);
    expect((await plan()).queued).toEqual([]);

    // Resumed: the same job runs once.
    await resumeDealership(cloud(), r.admin, r.dealershipId, 'e2e-5a rehearsal resume');
    await waitState('V6', 'CREATE_LISTING', 'VERIFIED');
    const done = await expectOneVerifiedCreate('V6', r.accountB);
    expect(done.job_id).toBe(queued.job_id);
    expect(allListings()).toBe(4);
  }, 240_000);

  it('5a. a sold vehicle whose listing shows the realistic Store text (no VIN, no stock): the lst-3 retire is refused before any click, never asked again', async () => {
    const r = reh();
    const listing = onFake(r.accountB, 'V2')[0]!;
    const market = r.rig.marketOf(r.accountB);
    const confirmsBefore = market.confirmPosts;
    await updateVehicle(cloud(), r.admin, vid('V2'), { status: 'SOLD' });
    expect((await plan()).queued).toHaveLength(1);
    expect((await openPlan('V2')).intent).toBe('RETIRE');
    // The item page cannot prove it is this vehicle (facebook_retire.ts itemIdentified needs the VIN or stock number in
    // what it shows): a definite failure before the first click, final (PRECONDITION_FAILED), nothing changed.
    await waitState('V2', 'RETIRE_LISTING', 'FAILED:PRECONDITION_FAILED');
    const retire = await onlyJob('V2', 'RETIRE_LISTING');
    expect(retire.account_id).toBe(r.accountB);
    expect(await unattendedUse(retire.job_id)).toMatchObject({ account_id: r.accountB, kind: 'RETIRE_LISTING', used_today: 1, daily_limit: 1 });
    // The box's own attempt journal names the refusal: one attempt, not sent, the item page not identified.
    const tried = r.attempts(retire.job_id);
    expect(tried).toHaveLength(1);
    expect(tried[0]).toMatchObject({ state: 'FINAL', outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(JSON.parse(tried[0]!.result ?? '{}')).toMatchObject({ code: 'FACEBOOK_RETIRE_LISTING_NOT_IDENTIFIED' });
    expect(market.markSold).toEqual([]);
    expect(market.confirmPosts).toBe(confirmsBefore);
    expect(listing.sold).toBe(false);
    // Fail closed: the listing waits RETIRING for staff; the planner settles its plan FAILED with the operation
    // (settlePlans) and never asks for the retire again (planner.ts: a FAILED retire operation is final).
    expect(await listingsRow('V2')).toEqual([expect.objectContaining({ account_id: r.accountB, status: 'RETIRING', external_listing_id: listing.id })]);
    expect((await plan()).queued).toEqual([]);
    expect((await plans('V2')).filter((p) => p.intent === 'RETIRE').map((p) => p.state)).toEqual(['FAILED']);
    expect(await jobsFor('V2', 'RETIRE_LISTING')).toHaveLength(1);
    expect(everywhere('V2')).toHaveLength(1);
  }, 180_000);

  it('5b. ASSUMPTION VARIANT (the listing shows a Stock # line): the lst-3 planner path retires the sold listing once, VERIFIED; no second retire', async () => {
    const r = reh();
    const market = r.rig.marketOf(r.accountA);
    // ASSUMPTION VARIANT, INJECTED: V1's listing now names its stock number, which the Store 1.3.0 never types (D35: its
    // setDescription keeps the template for a text naming the VIN or stock number; storeTextOf). Without it the item page
    // cannot identify the vehicle and the retire is refused as in 5a.
    const listing = nameStockNumberOnListing(market, VEHICLES.V1);
    expect(onFake(r.accountA, 'V1')).toEqual([listing]);
    expect(listing.sold).toBe(false);
    const confirmsBefore = market.confirmPosts;
    await updateVehicle(cloud(), r.admin, vid('V1'), { status: 'SOLD' });
    expect((await plan()).queued).toHaveLength(1);
    expect((await openPlan('V1')).intent).toBe('RETIRE');
    await waitState('V1', 'RETIRE_LISTING', 'VERIFIED');
    const retire = await onlyJob('V1', 'RETIRE_LISTING');
    expect(retire.account_id).toBe(r.accountA);
    expect(await unattendedUse(retire.job_id)).toMatchObject({ account_id: r.accountA, kind: 'RETIRE_LISTING', used_today: 1, daily_limit: 1 });
    // Marked sold once, on A's own item page, and the cloud's listing is RETIRED.
    expect(market.markSold).toEqual([listing.id]);
    expect(market.confirmPosts).toBe(confirmsBefore + 1);
    expect(listing.sold).toBe(true);
    expect(await listingsRow('V1')).toEqual([expect.objectContaining({ account_id: r.accountA, status: 'RETIRED', external_listing_id: listing.id })]);
    // No second retire.
    expect((await plan()).queued).toEqual([]);
    expect(await jobsFor('V1', 'RETIRE_LISTING')).toHaveLength(1);
    expect(market.markSold).toHaveLength(1);
  }, 180_000);

  it('6. the browser dies right after Publish: UNKNOWN; only a read settles it, the look-alike stays unidentified, and there is never a second listing', async () => {
    const r = reh();
    let crashed = false;
    r.rig.onPublish = async (acc) => {
      if (acc !== r.accountB) return;
      r.rig.onPublish = undefined;
      await r.rig.crash(r.browsers(), acc);
      crashed = true;
    };
    await r.addVehicle('V3');
    await assign(r.accountB, 'V3');
    expect((await planFor('V3')).queued).toHaveLength(1);
    await waitState('V3', 'CREATE_LISTING', 'UNKNOWN');
    expect(crashed).toBe(true);
    const create = await onlyJob('V3', 'CREATE_LISTING');
    expect(onFake(r.accountB, 'V3')).toHaveLength(1);

    // The worker restarts: a new runner, its journal reopened from the same file, new browsers.
    await r.stopWorker();
    await r.startWorker([r.accountA, r.accountB]);
    // While the create is UNKNOWN the planner sends nothing new for it. (Intermittent in CI run 47486361554, attempt 1:
    // one plan was queued here; the message names its vehicle, account and intent so the next failure says which.)
    const afterRestart = (await plan()).queued;
    const queuedWhat = afterRestart.length
      ? await cloud().db.query(`SELECT plan_id, vehicle_id, account_id, intent, hold_reasons FROM listing_plans WHERE plan_id = ANY($1)`, [afterRestart])
      : [];
    expect(afterRestart, `queued after the restart (V3 is ${vid('V3')}): ${JSON.stringify(queuedWhat)}`).toEqual([]);
    expect(await jobsFor('V3', 'CREATE_LISTING')).toHaveLength(1);

    // Settled only by a read: staff ask for reconciliation; the worker's VERIFY_OPERATION reads B's selling list.
    const verify = await requestReconcile(cloud(), r.admin, create.job_id);
    expect(verify.job['kind']).toBe('VERIFY_OPERATION');
    await expect
      .poll(async () => (await db().one<{ state: string }>('SELECT state FROM jobs WHERE job_id = $1', [verify.job['job_id']]))!.state, { timeout: 90_000, interval: 100 })
      .toBe('VERIFIED');
    // The listing is there, but the Store's description names no VIN or stock number: the read cannot prove it is this
    // vehicle, so the cloud records RECONCILE_INCONCLUSIVE and leaves the create UNKNOWN for staff (today's code).
    const inconclusive = (await audits('RECONCILE_INCONCLUSIVE')).filter((a) => a.target === create.job_id);
    expect(inconclusive).toHaveLength(1);
    expect(inconclusive[0]!.data).toMatchObject({ present: true, matches: false, diffs: ['not_identified'] });
    expect((await audits('RECONCILED_ABSENT_REQUEUED')).filter((a) => a.target === create.job_id)).toEqual([]);
    expect((await onlyJob('V3', 'CREATE_LISTING')).state).toBe('UNKNOWN');
    // V3 waits for its reconciliation (D88: only the item waits, not account B); nothing else is left to plan.
    expect((await plan()).queued).toEqual([]);
    expect(await jobsFor('V3', 'CREATE_LISTING')).toHaveLength(1);
    // One listing of this vehicle at the fake, and nothing else.
    expect(everywhere('V3')).toHaveLength(1);
    expect(allListings()).toBe(5);
  }, 300_000);

  it('7. hygiene: answers only from the fakes, one listing per published vehicle, no GHL write, no secret in the logs', () => {
    const r = reh();
    r.rig.hygiene();
    expect(r.h.txCalls).toEqual([]);
    const count = (key: RehearsalVehicle['key']) => everywhere(key).length;
    expect({ V1: count('V1'), V2: count('V2'), V3: count('V3'), V4: count('V4'), V5: count('V5'), V6: count('V6') }).toEqual({ V1: 1, V2: 1, V3: 1, V4: 1, V5: 0, V6: 1 });
    expect(everywhere('V1')[0]!.sold).toBe(true);
    expect(everywhere('V2')[0]!.sold).toBe(false);
    expect(r.h.fake.requests.slice(r.ghlMark).filter((q) => q.method !== 'GET')).toEqual([]);
    const logs = [...r.workerLog, ...r.cloudLog].join('\n');
    for (const secret of [USER_A.password, USER_B.password, LICENSE_FIXTURE_KEY]) {
      expect(logs.includes(secret), 'a secret is in a log').toBe(false);
    }
  });
}

/**
 * HEADED: the acceptance harness (Linux CI, Xvfb, passwordless sudo). The worker's own BrowserSupervisor on real Xvfb
 * with the kernel profile guard and the vendored Store 1.3.0 build, the PR #135 launch wrapper, the real Store-UI create.
 * NOT YET RUN.
 */
headedDescribe('headed autonomous pilot listing rehearsal (cloud + WorkerRunner + Store-UI adapter, real Xvfb, kernel guard; SIMULATED, fake Facebook, fake GHL)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }
  let reh: Rehearsal | undefined;
  let savedAttachEnv: string | undefined;
  const spies: { mockRestore(): void }[] = [];

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    savedAttachEnv = process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    // What src/worker/main.ts sets for facebookVia 'store-ui' before the first launch.
    process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
    reh = await openRehearsal(async () => {
      const locks = ProvisionedLockRoot.create();
      const root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-e2e5a-'));
      const spec = keyedStoreCopy(root);
      const runtimeDir = path.join(root, 'run');
      const profiles = path.join(root, 'profiles');
      mkdirSync(runtimeDir, { mode: 0o700 });
      mkdirSync(profiles);
      const f = await startFakeFacebook({ users: [USER_A, USER_B], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
      const spki = createHash('sha256').update(new X509Certificate(f.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
      const foreign: string[] = [];
      const misrouted: string[] = [];
      const launchArgs: string[] = [];
      const identities: BrowserIdentityReport[] = [];
      const users = new Map<string, FakeUser>();
      const unattributed: string[] = [];
      const guardContext = (c: BrowserContext): void => {
        c.on('response', (res) => {
          const u = new URL(res.url());
          if (!['chrome-extension:', 'data:', 'about:', 'blob:'].includes(u.protocol) && u.origin !== 'https://www.facebook.com' && u.hostname !== '127.0.0.1' && u.hostname !== LICENSE_HOST && u.hostname !== DEALER_HOST && u.hostname !== PICTURE_HOST) foreign.push(u.origin);
        });
        c.on('response', (res) => {
          const u = new URL(res.url());
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
          void res.serverAddr().then((addr) => {
            if (addr && addr.port !== f.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
          }).catch(() => undefined);
        });
      };
      // The fake's create page publishes onto its shared list (it does not know whose browser asked). The harness credits
      // each accepted publish to the account whose browser sent it, so the read-back finds it on that account's own
      // selling list. Only the fake's answer is observed (never route.fetch: that would leave the browser's host mapping).
      const creditPublishes = (c: BrowserContext, accountId: string): void => {
        c.on('response', (res) => {
          const req = res.request();
          if (req.method() !== 'POST' || !res.url().startsWith(`${FACEBOOK_BASE_URL}/__fake/publish`) || !res.ok()) return;
          const shared = f.market.listings.at(-1);
          const user = users.get(accountId);
          if (!shared || !user) return void unattributed.push(accountId);
          const [year, make, ...model] = shared.title.split(' ');
          creditListing(f.accounts.get(user.id)!, { year: Number(year), make: make ?? '', model: model.join(' '), price_usd: shared.price ?? 0, mileage: shared.mileage ?? 0 }, shared.id);
          const hook = rig.onPublish;
          if (hook) void hook(accountId).catch(() => undefined);
        });
      };
      // The dealer pages of the rehearsal's vehicles, from local strings (route.fulfill); the fake serves only V1's path.
      const routeDealerPages = async (c: BrowserContext): Promise<void> => {
        await c.route(`${DEALER_ORIGIN}/used/**`, async (route) => {
          const v = vehicleForPath(new URL(route.request().url()).pathname);
          if (!v || route.request().method() !== 'GET') return route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found (fixture dealer)</h1>' });
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: dealerVdpHtml(v, f.dealerPhotos) });
        });
      };
      // TEST LAUNCH ONLY: the supervisor's options plus the fake host mapping; never a launch without --no-proxy-server.
      const original = chromium.launchPersistentContext.bind(chromium);
      spies.push(
        vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
          const args = [...(options.args ?? []), ...fakeLaunchArgsWithStore(f), `--ignore-certificate-errors-spki-list=${spki}`];
          launchArgs.push(...args);
          const c = await original(userDataDir, { ...options, args, ...FAKE_CONTEXT_OPTIONS });
          guardContext(c);
          creditPublishes(c, path.basename(userDataDir));
          await routeDealerPages(c);
          return c;
        }) as never),
        vi.spyOn(chromium, 'launch').mockImplementation((async (_o?: LaunchOptions) => {
          throw new Error('test: only launchPersistentContext is allowed');
        }) as never),
        vi.spyOn(chromium, 'launchServer').mockImplementation((async () => {
          throw new Error('test: launchServer is refused');
        }) as never),
        vi.spyOn(chromium, 'connectOverCDP').mockImplementation((async () => {
          throw new Error('test: connectOverCDP is refused');
        }) as never),
      );
      const display = new RecordingDisplay({ runtimeDir });
      await display.reconcileOrphans();
      const sups: BrowserSupervisor[] = [];
      const supLog: string[] = [];
      const provisioned = new Set<string>();
      const rig: BrowserRig = {
        fake: f,
        root,
        onPublish: undefined,
        async browsers(authorize) {
          const s = new BrowserSupervisor(profiles, {
            headless: false,
            mode: 'headed',
            display,
            extension: spec,
            guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
            logger: makeLogger(supLog),
            monitorMs: 200,
            closeTimeoutMs: 15_000,
            killAfterMs: 3_000,
            authorize,
            onIdentity: (rep) => void identities.push(rep),
          });
          sups.push(s);
          return s as unknown as WorkerBrowsers;
        },
        async onboard(b, accountId, user) {
          users.set(accountId, user);
          if (!provisioned.has(accountId)) {
            const dir = path.join(profiles, accountId);
            mkdirSync(dir, { mode: 0o700 });
            locks.provision(dir);
            provisioned.add(accountId);
          }
          const s = b as unknown as BrowserSupervisor;
          const context = await s.context(accountId);
          const report = identities.at(-1)!;
          const lease = display.seen.at(-1)!;
          expect(report.mode).toBe('headed');
          expect(report.headless).toBe(false);
          await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
          await signIn(f, await s.page(accountId), user);
          // The salesperson's one-time Store setup in this account's own browser (fake licence; picker and background off,
          // as a package without a background scene needs). The dealer-site grant happens in the first create's act.
          const p = await context.newPage();
          try {
            await p.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
            await p.locator('input[data-field="accessKey"]').fill(LICENSE_FIXTURE_KEY);
            await p.locator('[data-action="save-key"]').click();
            await p.locator(`[data-action="enable-site"][data-origin="${DEALER_ORIGIN}"]`).waitFor({ state: 'visible', timeout: 20_000 });
            await p.locator('input[type=checkbox][data-setting="pickPhotos"]').uncheck();
            await p.locator('select[data-setting="bgScene"]').selectOption('off');
            await vi.waitFor(async () => {
              const st = (await p.evaluate('chrome.storage.local.get("settings")')) as { settings?: { pickPhotos?: boolean; bgScene?: string } };
              expect(st.settings).toMatchObject({ pickPhotos: false, bgScene: 'off' });
            }, { timeout: 10_000 });
          } finally {
            await p.close({ runBeforeUnload: false }).catch(() => undefined);
          }
        },
        adapter: (base) => base,
        async crash(b, accountId) {
          await (b as unknown as BrowserSupervisor).close(accountId);
        },
        marketOf(accountId) {
          return f.accounts.get(users.get(accountId)!.id)!;
        },
        hygiene() {
          expect(f.outsideHits).toEqual([]);
          expect(foreign).toEqual([]);
          expect(misrouted).toEqual([]);
          expect(unattributed).toEqual([]);
          expect(launchArgs).toContain('--no-proxy-server');
          expect(launchArgs.some((a) => a.startsWith('--host-resolver-rules='))).toBe(true);
          // Every launch was an account's own headed browser on its own display.
          expect(identities.every((i) => i.mode === 'headed' && i.headless === false)).toBe(true);
          expect(new Set(display.seen.map((l) => l.accountId ?? '')).size).toBeLessThanOrEqual(2);
        },
        async close() {
          for (const s of sups) await s.closeAll().catch(() => undefined);
          await display.reconcileOrphans().catch(() => undefined);
          await f.close().catch(() => undefined);
          locks.remove();
          rmSync(root, { recursive: true, force: true });
        },
      };
      return rig;
    });
  }, 300_000);

  afterAll(async () => {
    await reh?.close();
    for (const sp of spies) sp.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
  }, 120_000);

  listingSteps(() => reh!);
}, undefined);

/**
 * HEADLESS TWIN: the same steps without Xvfb, the kernel guard or the Store extension, on plain headless persistent
 * contexts routed to the fake. The screen-driven create is the SIMULATED stand-in (twinStoreUiStandIn); find, verify,
 * reconcile and retire are the real Store-UI adapter's. Portable evidence only; the headed run above is the acceptance
 * harness.
 */
describe('headless twin: autonomous pilot listing rehearsal (cloud + WorkerRunner + Store-UI adapter; SIMULATED, fake Facebook, fake GHL)', () => {
  let reh: Rehearsal | undefined;

  beforeAll(async () => {
    reh = await openRehearsal(async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'dreidas-e2e5a-twin-'));
      const profiles = path.join(root, 'profiles');
      mkdirSync(profiles);
      const f = await startFakeFacebook({ users: [USER_A, USER_B], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
      const leaks: string[] = [];
      const users = new Map<string, FakeUser>();
      const all: Map<string, { context: BrowserContext; mapping: FakeFacebookMapping }>[] = [];
      const marketOf = (accountId: string) => f.accounts.get(users.get(accountId)!.id)!;
      const rig: BrowserRig = {
        fake: f,
        root,
        onPublish: undefined,
        async browsers(authorize) {
          const contexts = new Map<string, { context: BrowserContext; mapping: FakeFacebookMapping }>();
          all.push(contexts);
          const open = async (acc: string): Promise<BrowserContext> => {
            const have = contexts.get(acc);
            if (have) return have.context;
            // As BrowserSupervisor.launch: an account the worker is not authorized for gets no browser.
            if (!authorize(acc)) throw new Error(`NOT_AUTHORIZED ${acc}`);
            const context = await chromium.launchPersistentContext(path.join(profiles, acc), { headless: true, args: fakeLaunchArgs(f), ...FAKE_CONTEXT_OPTIONS });
            contexts.set(acc, { context, mapping: await mapFakeFacebook(context) });
            return context;
          };
          const close = async (acc: string) => {
            const have = contexts.get(acc);
            contexts.delete(acc);
            if (have) {
              leaks.push(...have.mapping.leaks);
              await have.context.close().catch(() => undefined);
            }
          };
          // The runner's and executor's view of the supervisor: page, screen, ownership, state, close. Nothing else is used.
          const b = {
            async page(acc: string): Promise<Page> {
              const c = await open(acc);
              return c.pages()[0] ?? (await c.newPage());
            },
            screenFor(acc: string): AccountScreen {
              if (!contexts.has(acc)) throw new Error(`${acc} has no browser`);
              return { display: `:twin-${acc}`, xauthorityPath: '', width: 1280, height: 800 };
            },
            assertOwnership(acc: string): void {
              if (!contexts.has(acc)) throw new Error(`${acc} has no browser`);
              if (!authorize(acc)) throw new Error(`NOT_AUTHORIZED ${acc}`);
            },
            state: (acc: string) => (contexts.has(acc) ? 'RUNNING' : 'STOPPED'),
            close,
            async closeAll() {
              for (const acc of [...contexts.keys()]) await close(acc);
            },
          };
          return b as unknown as WorkerBrowsers;
        },
        async onboard(b, accountId, user) {
          users.set(accountId, user);
          await signIn(f, await b.page(accountId), user);
        },
        adapter: (base) => twinStoreUiStandIn(base, { marketOf, onPublish: (acc) => rig.onPublish?.(acc) ?? Promise.resolve() }),
        async crash(b, accountId) {
          await b.close(accountId);
        },
        marketOf,
        hygiene() {
          expect(f.outsideHits).toEqual([]);
          for (const contexts of all) for (const c of contexts.values()) leaks.push(...c.mapping.leaks);
          expect(leaks).toEqual([]);
          // The stand-in never used the fake's shared create page.
          expect(f.market.publishes).toEqual([]);
        },
        async close() {
          for (const contexts of all) for (const c of contexts.values()) await c.context.close().catch(() => undefined);
          await f.close().catch(() => undefined);
          rmSync(root, { recursive: true, force: true });
        },
      };
      return rig;
    });
  }, 180_000);

  afterAll(async () => {
    await reh?.close();
  }, 120_000);

  listingSteps(() => reh!);
});
