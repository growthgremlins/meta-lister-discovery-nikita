import { X509Certificate, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime } from '../src/cloud/assistant/runtime/index.js';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { GHL_PILOT_LEADS_SETTING } from '../src/cloud/ghl/pilot-leads.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { startCloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { scheduleInboxSyncs } from '../src/cloud/services/inbox-schedule.js';
import { REPLY_SETTLED_BY_READ_AUDIT_ACTION, requestReconcile } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { PILOT_MODEL_REPLY_SETTING } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { createLogger, type Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { DEFAULT_INBOX_READ_TIMING } from '../src/worker/adapters/facebook_inbox_read.js';
import { DEFAULT_REPLY_TIMING } from '../src/worker/adapters/facebook_inbox_reply.js';
import { DEFAULT_RETIRE_TIMING } from '../src/worker/adapters/facebook_retire.js';
import { chatMemoryFile, fileChatMemory } from '../src/worker/adapters/facebook_chat_memory.js';
import { createStoreUiFacebookAdapter } from '../src/worker/adapters/store_ui_facebook.js';
import type { AccountScreen } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import type { DeviceIdentity } from '../src/worker/identity.js';
import { Journal } from '../src/worker/journal.js';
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
import { addTestVehicle } from './helpers/cloud.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { ALPHA, openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';
import { startFakeModel, systemOf, type FakeModel } from './tools/fake-model.js';

/**
 * LABEL: SIMULATED rehearsal (task e2e-5c). Fake Facebook, fake model, fake GHL; testmarket-grade evidence only.
 * Live Facebook, the live model API and live GHL are NOT RUN; every Facebook selector, path and phrase the page modules
 * use is UNVERIFIED against live Facebook. This is never a LIVE result.
 *
 * The conversation half of the autonomous Facebook pilot (docs/ops/AUTONOMOUS_PILOT_ACCEPTANCE.md, gates P5 and P9),
 * through the cloud's own wiring end to end: the real cloud HTTP server (startCloudServer), a device paired over HTTP,
 * the worker's own WorkerRunner (heartbeat, claim, begin-send, report, journal) with the Store-UI Facebook adapter, the
 * cloud's scheduled inbox sync (D37, scheduleInboxSyncs), the pil-5a pilot model reply (META_LISTER_REPLY_PROVIDER=model
 * with META_LISTER_PILOT_MODEL_REPLY=enabled and an ACTIVE assistant configuration, the model behind
 * META_LISTER_MODEL_BASE_URL), and the ghl-14 pilot-lead wall (META_LISTER_GHL_PILOT_LEADS=enabled). The account is a
 * Facebook pilot account on the UNATTENDED policy (pil-4d). Nothing here sets realCustomerWrites.
 *
 * The rehearsal starts from a listing published through the cloud ledger: the planner's CREATE_LISTING is claimed,
 * begun and reported VERIFIED over the device HTTP API (SIMULATED publish: the Store-UI create needs a real screen and
 * the vendored extension, which the headed Store-UI tests cover; here the listing exists on the fake's selling list).
 *
 * Steps, each counted at the fakes (exactly one external effect per business operation):
 *   1. a buyer message is read by the scheduled inbox sync; the model reply asking for contact is sent once and
 *      VERIFIED by the adapter's read-back;
 *   2. the worker stops mid-reply (browser gone between the send and its read-back, then the worker restarts with its
 *      journal reopened from disk): UNKNOWN, settled only by a read, never sent twice: the next scheduled inbox read
 *      shows the reply after the buyer message and settles it as sent (#374, RECONCILED_PRESENT_BY_READ), so no staff
 *      check is needed and none can be asked for;
 *   3. the cloud goes down between the send and its report: the worker keeps the report and retries the REPORT (never
 *      the send) until the cloud is back; the reply is VERIFIED and sent once;
 *   4. the account is paused while the model drafts: the draft is not queued (ACCOUNT_NOT_READY), nothing is sent, the
 *      scheduler leaves the paused account alone;
 *   5. the buyer gives a phone number and agrees to an offered slot. Today's code refuses every GHL write for a Facebook
 *      lead (D31, the conversation principal with realCustomerWrites off): the contact sync and the booking are
 *      refused and audited, the lead is paused (BOOKING_REAL_TRAFFIC_DISABLED), no confirmation reply is sent, and the
 *      fake GHL sees no write. That refusal is asserted exactly as the code produces it.
 *
 * Two harnesses (the pattern of test/e2e.store-ui-inbox.test.ts):
 *   HEADED (the acceptance harness, Linux CI with Xvfb and passwordless sudo): the PR #135 Store-UI harness, the worker's
 *   BrowserSupervisor on real Xvfb with the kernel profile guard and the vendored Store 1.3.0 build loaded,
 *   chromium.launchPersistentContext wrapped to add the fake host mapping and certificate pin, every other launch method
 *   refused. NOT YET RUN at the time of writing (needs Linux, Xvfb, sudo).
 *   HEADLESS TWIN (runs anywhere, including Windows): the same steps on a plain headless persistent context routed to the
 *   fake (mapFakeFacebook), with a stand-in screen (inbox and reply act through the page, never type on a screen).
 *   Portable evidence only, NOT the acceptance run.
 */

const ACC_DISPLAY = 'Pilot conversation seller';
// Synthetic person and password: fixture text, never a real account.
const USER: FakeUser = { email: 'pilot.conv.seller@example.test', password: 'fixture-pw-conv-81', vanity: 'pilot.conv.seller', id: '100000000000081' };
const ITEM = '330000000000001';
const THREAD = '430000000000001';
const BUYER = 'Jordan Fixture';
const BUYER_PHONE = '214-555-0142';
const BUYER_PHONE_E164 = '+12145550142';
const TITLE = '2021 Toyota Camry SE';
const CHI = 'America/Chicago';
const INSTRUCTIONS = 'Be friendly and short. Ask for a phone number. Offer a visit. E2E-5C-ACTIVE-INSTRUCTIONS.';
// Interval 0: every call of the scheduler is one tick on which the account is due (the rules other than time still apply).
const TICK = { intervalMs: 0, jitterMs: 0, maxPerTick: 5 };

const REPLY_1 = 'Hi there, yes the 2021 Toyota Camry SE is still here. What is the best phone number to reach you?';
const REPLY_2 = 'Happy to help with that. What is the best phone number to reach you?';
const REPLY_3 = 'Thanks for asking. What is the best phone number to reach you?';
const REPLY_4 = 'Thanks, we will get back to you. What is the best phone number to reach you?';

const modelAnswer = (reply: string, extra: Record<string, unknown> = {}) => JSON.stringify({ reply, intent: 'vehicle_availability', confidence: 0.9, ...extra });

function marketFor(): FakeAccountMarket {
  return newAccountMarket({
    threads: [{ urlId: THREAD, itemId: ITEM, buyer: BUYER, title: TITLE, messages: [{ who: BUYER, text: 'Is the Camry still available?', when: '8:31 PM' }] }],
    listings: [{ id: ITEM, title: TITLE, make: 'Toyota', model: 'Camry', price: 24500, mileage: 21000, description: 'One owner. Fixture listing.', sold: false }],
  });
}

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

/** One harness: the worker's browsers for this account and the guards of the harness. */
interface BrowserRig {
  fake: FakeFacebook;
  root: string;
  /** A new set of worker browsers, as a (re)started worker builds them; `authorize` is the runner's isAuthorized. */
  browsers(authorize: (accountId: string) => boolean): Promise<WorkerBrowsers>;
  /** Signs the salesperson in on the fake, in the account's own profile (staff onboarding, before the runner). */
  signIn(browsers: WorkerBrowsers, accountId: string): Promise<void>;
  /** Kills the account's browser as a worker crash would (the current browsers object). */
  crash(browsers: WorkerBrowsers, accountId: string): Promise<void>;
  hygiene(): void;
  close(): Promise<void>;
}

interface Rehearsal {
  h: CrmHarness;
  model: FakeModel;
  modelKey: string;
  admin: StaffPrincipal;
  rig: BrowserRig;
  accountId: string;
  dealershipId: string;
  ghlMark: number;
  slots: { display: string; start: string }[];
  cloudLog: string[];
  workerLog: string[];
  market(): FakeAccountMarket;
  runner(): WorkerRunner;
  /** The browsers the running worker was built with. */
  browsers(): WorkerBrowsers;
  restartWorker(): Promise<void>;
  stopCloud(): Promise<void>;
  startCloud(): Promise<void>;
  close(): Promise<void>;
}

const SAVED_ENV = ['META_LISTER_REPLY_PROVIDER', 'META_LISTER_MODEL_API', 'META_LISTER_MODEL_CREDENTIAL_DIR', 'META_LISTER_MODEL_BASE_URL', PILOT_MODEL_REPLY_SETTING, GHL_PILOT_LEADS_SETTING] as const;

/** The cloud, the device, the pilot account, the published listing and the running worker. */
async function openRehearsal(makeRig: () => Promise<BrowserRig>): Promise<Rehearsal> {
  const saved = new Map(SAVED_ENV.map((k) => [k, process.env[k]] as const));
  const h = await openCrmHarness();
  const model = await startFakeModel();
  const rig = await makeRig();
  const credentialDir = mkdtempSync(path.join(tmpdir(), 'dreidas-e2e5c-model-'));
  const modelKey = `fake-model-key-${randomBytes(12).toString('hex')}`;
  writeFileSync(path.join(credentialDir, 'model.key'), `${modelKey}\n`);
  // The cloud's own settings, as main.ts reads them from the environment.
  process.env['META_LISTER_REPLY_PROVIDER'] = 'model';
  process.env['META_LISTER_MODEL_API'] = 'anthropic';
  process.env['META_LISTER_MODEL_CREDENTIAL_DIR'] = credentialDir;
  process.env['META_LISTER_MODEL_BASE_URL'] = model.baseUrl;
  process.env[PILOT_MODEL_REPLY_SETTING] = 'enabled';
  process.env[GHL_PILOT_LEADS_SETTING] = 'enabled';
  const { cloud, admin, tenantId } = h.t;
  // ghl-14: the GHL runtime reads META_LISTER_GHL_PILOT_LEADS once at start; the harness's runtime was built before the
  // variable was set, so the same value is put where the start would have put it.
  cloud.ghl!.pilotLeads = true;
  attachConversationRuntime(cloud, null); // built from the environment above on first use (registry.ts)

  const content: ConfigContent = {
    instructions: INSTRUCTIONS,
    settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
    exampleSets: [],
    replays: [],
  };
  const draft = await createConfigDraft(cloud, admin, { dealershipId: null, content });
  await activateConfigVersion(cloud, admin, draft.version_id, { reviewNote: 'e2e-5c SIMULATED rehearsal: fixture instructions' });

  const dealership = await createDealership(cloud, tenantId, `E2E-5C dealership ${randomBytes(3).toString('hex')}`, CHI);
  const dealershipId = String(dealership['dealership_id']);
  const owner = principalForUser(await createStaffUser(cloud, { tenantId, email: `e2e5c-owner-${randomBytes(3).toString('hex')}@example.test`, role: 'tenant_admin', password: 'fixture-pw-owner-e2e5c' }));
  await setListingPolicy(cloud, admin, dealershipId, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  // A bookable GHL location link on the fake GHL (sandbox): calendar, timezone, booking rules.
  const link = await h.link({ dealershipId }, { loc: ALPHA });
  const cal = 'calE2e5c001';
  const salesUser = 'usrE2e5c001';
  // #362: a real-buyer (pilot) lead books only on its account's salesperson route, so the calendar has the salesperson
  // as a team member and the location knows the user (what verify checks on live GHL).
  h.fake.addUser(ALPHA, { id: salesUser, name: 'E2E-5C Salesperson' });
  h.fake.addCalendar(ALPHA, { id: cal, name: 'E2E-5C calendar', teamMembers: [{ userId: salesUser }] });
  await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
    link.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);

  const cloudLog: string[] = [];
  const logger = createLogger({ svc: 'cloud-e2e5c' }, (line) => void cloudLog.push(line));
  let server = await startCloudServer({ cloud, host: '127.0.0.1', reaperIntervalMs: 0, logger });
  const port = Number(new URL(server.url).port);

  // The box: paired over HTTP with a one-time code, as the installer does.
  const { code } = await createPairingCode(cloud, admin, { dealershipId, deviceName: 'e2e-5c box' });
  const identity: DeviceIdentity = await CloudClient.pair(server.url, code, { deviceName: 'e2e-5c box', agentVersion: '0.1.0' });
  const account = await createAccount(cloud, admin, { deviceId: identity.device_id, displayName: ACC_DISPLAY, platform: 'facebook_marketplace', externalHandle: USER.vanity });
  const accountId = String(account['account_id']);
  await setAccountReady(cloud, admin, accountId);
  // #458 (owner, 2026-12-12): automatic replies only in AUTO; this rehearsal is about the automatic conversation.
  await cloud.db.query("UPDATE accounts SET reply_mode = 'AUTO' WHERE account_id = $1", [accountId]);

  // pil-4a/4d: the listed pilot account on the UNATTENDED policy (platform admin acceptance reference), its vehicle planned.
  await setFacebookPostingList(cloud, [accountId]); // D47: its Facebook posting switch is on
  // #362: its salesperson route (calendar, GHL user); without it a pilot lead is refused NOT_CONFIGURED and gets no slots.
  await setSalespersonRoute(cloud, admin, link.link_id, accountId, { salesperson_name: 'E2E-5C Salesperson', calendar_id: cal, ghl_user_id: salesUser });
  cloud.config.pilotUnattended = true;
  await setPilotPolicy(cloud, owner, accountId, { allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'], daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }], active_hours: '00:00-24:00', replies_per_hour: 10 });
  await setPilotUnattended(cloud, admin, accountId, { on: true, acceptanceRef: 'e2e-5c SIMULATED rehearsal' }, new Date());
  const vehicle = await addTestVehicle(h.t, dealershipId);
  await assignPilotVehicle(cloud, owner, { accountId, vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(cloud, dealershipId, new Date())).queued).toHaveLength(1);

  // The listing published through the cloud ledger (SIMULATED publish, see the file header): heartbeat, claim, begin-send,
  // report VERIFIED with the fake's item id, over the device HTTP API with the box's own signed requests.
  const client = new CloudClient(identity);
  await client.heartbeat({ agent_version: '0.1.0', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });
  const created = (await client.claim([accountId])).job;
  expect(created?.kind).toBe('CREATE_LISTING');
  await client.beginSend(created!.job_id, created!.attempt_no);
  await client.complete(created!.job_id, { attempt_no: created!.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: ITEM, external_url: `https://www.facebook.com/marketplace/item/${ITEM}` } });
  const listing = await h.db.one<{ status: string; external_listing_id: string }>('SELECT status, external_listing_id FROM listings WHERE account_id = $1', [accountId]);
  expect(listing).toEqual({ status: 'LIVE', external_listing_id: ITEM });

  rig.fake.accounts.set(USER.id, marketFor());

  // The worker: its own runner, journal and Store-UI adapter for the pilot list of one account.
  const adapter = createStoreUiFacebookAdapter({
    pilotAccountIds: [accountId],
    extensionId: MARKET_LISTER_STORE_TEST_ID,
    dealerOrigins: [DEALER_ORIGIN],
    // A shorter read-back than production so the restart step ends in seconds; the order of steps is unchanged.
    timing: { inbox: DEFAULT_INBOX_READ_TIMING, reply: { ...DEFAULT_REPLY_TIMING, readBackMs: 8_000 }, retire: DEFAULT_RETIRE_TIMING },
    // #374: the chat memory on disk as on the box, in this rehearsal's own folder (not data/worker in the checkout).
    chatMemory: (id) => fileChatMemory(chatMemoryFile(rig.root, id)),
  });
  const workerLog: string[] = [];
  const journalPath = path.join(rig.root, 'journal.db');
  const evidenceDir = path.join(rig.root, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  let current: WorkerRunner | undefined;
  // Before the runner's first heartbeat only this account may open a browser (staff sign-in); after it, the runner decides.
  const authorize = (id: string) => (current ? current.isAuthorized(id) : id === accountId);
  let browsers = await rig.browsers(authorize);
  await rig.signIn(browsers, accountId);
  let journal: Journal | undefined;
  const startWorker = async () => {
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
        if (!r.isAuthorized(accountId)) throw new Error('the runner has not seen the account READY yet');
      },
      { timeout: 30_000, interval: 100 },
    );
  };
  await startWorker();

  const reh: Rehearsal = {
    h,
    model,
    modelKey,
    admin,
    rig,
    accountId,
    dealershipId,
    ghlMark: h.fake.requests.length,
    slots: [],
    cloudLog,
    workerLog,
    market: () => rig.fake.accounts.get(USER.id)!,
    runner: () => current!,
    browsers: () => browsers,
    async restartWorker() {
      await current!.stop(10_000);
      browsers = await rig.browsers(authorize);
      await startWorker();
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
      attachConversationRuntime(cloud, null);
      await setFacebookPostingList(cloud, []).catch(() => undefined);
      cloud.config.pilotUnattended = false;
      await model.close().catch(() => undefined);
      await h.close().catch(() => undefined);
      rmSync(credentialDir, { recursive: true, force: true });
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
  return reh;
}

type JobRow = { job_id: string; kind: string; state: string; result: Record<string, unknown> | null; failure_reason: string | null; payload: Record<string, unknown> };

/** The steps, shared by both harnesses. `reh()` is read inside each test (beforeAll fills it). */
function conversationSteps(reh: () => Rehearsal): void {
  const db = () => reh().h.db;
  const jobs = (kind: string) =>
    db().query<JobRow>('SELECT job_id, kind, state, result, failure_reason, payload FROM jobs WHERE account_id = $1 AND kind = $2 ORDER BY created_at, job_id', [reh().accountId, kind]);
  const audits = (action: string) =>
    db().query<{ action: string; actor_id: string | null; target: string | null; data: Record<string, unknown> }>(
      'SELECT action, actor_id, target, data FROM audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY at, audit_id',
      [reh().h.t.tenantId, action],
    );
  const lead = async () => (await db().one<{ lead_id: string; status: string; external_thread_id: string }>('SELECT lead_id, status, external_thread_id FROM leads WHERE account_id = $1', [reh().accountId]))!;
  const scheduleOne = async () => {
    const tick = await scheduleInboxSyncs(reh().h.t.cloud, TICK);
    expect(tick, JSON.stringify(tick)).toMatchObject({ scheduled: 1, failed: 0 });
  };
  const lastSync = async () => (await jobs('SYNC_INBOX')).at(-1)!;
  const waitSyncDone = async () => expect.poll(async () => (await lastSync()).state, { timeout: 60_000, interval: 100 }).toBe('VERIFIED');
  const buyerSays = (text: string) => reh().market().threads[0]!.messages.push({ who: BUYER, text, when: 'Just now' });
  const sendsOf = (text: string) => reh().market().sends.filter((s) => s.text === text);

  it('1. the scheduled inbox sync reads the buyer message; the model reply asking for contact is sent once, VERIFIED by read-back', async () => {
    const r = reh();
    r.model.handle(() => modelAnswer(REPLY_1));
    await scheduleOne();
    await expect.poll(async () => (await jobs('SEND_REPLY')).map((j) => j.state).join(','), { timeout: 90_000, interval: 100 }).toBe('VERIFIED');
    expect((await lastSync()).state).toBe('VERIFIED');
    // Exactly one send at the fake Facebook, with the model's text, on this thread.
    expect(r.market().sends).toEqual([{ urlId: THREAD, text: REPLY_1 }]);
    const [reply] = await jobs('SEND_REPLY');
    expect(reply!.payload['text']).toBe(REPLY_1);
    const l = await lead();
    expect(l.status).not.toBe('NEEDS_REVIEW');
    expect(l.external_thread_id).toContain(THREAD);
    const queued = await audits('PILOT_MODEL_REPLY_QUEUED');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ actor_id: 'inbox-auto-reply', target: l.lead_id, data: { account_id: r.accountId, job_id: reply!.job_id } });
    // One model call; the prompt carried the ACTIVE instructions and the free slots read from the fake GHL (a read).
    expect(r.model.requests).toHaveLength(1);
    const system = systemOf(r.model.requests[0]!);
    expect(system).toContain('E2E-5C-ACTIVE-INSTRUCTIONS');
    r.slots = [...system.matchAll(/- (.+) \(bookSlotStart: (.+)\)/g)].map((m) => ({ display: m[1]!, start: m[2]! }));
    expect(r.slots.length).toBeGreaterThan(0);
    expect(r.h.fake.requests.slice(r.ghlMark).filter((q) => q.method !== 'GET')).toEqual([]);
  }, 180_000);

  it('2. a worker restart mid-reply ends UNKNOWN; only a read settles it (VERIFY_OPERATION) and the reply is never sent twice', async () => {
    const r = reh();
    const market = r.market();
    const before = market.sends.length;
    r.model.handle(() => modelAnswer(REPLY_2));
    buyerSays('Does it come with two keys?');
    market.sendMode = 'hold';
    let replyJob: JobRow | undefined;
    try {
      await scheduleOne();
      // The fake has the message; the page has not shown it yet. Now the worker's browser dies.
      await expect.poll(() => market.sends.length, { timeout: 90_000, interval: 100 }).toBe(before + 1);
      await r.rig.crash(r.browsers(), r.accountId);
      await expect.poll(async () => (await jobs('SEND_REPLY')).at(-1)!.state, { timeout: 90_000, interval: 100 }).toBe('UNKNOWN');
      replyJob = (await jobs('SEND_REPLY')).at(-1)!;
    } finally {
      market.releaseHeld();
      market.sendMode = 'deliver';
    }
    expect(replyJob.payload['text']).toBe(REPLY_2);
    expect(['NO_CONFIRMATION_AFTER_SEND', 'NOT_VERIFIED_AFTER_SEND', 'VERIFICATION_FAILED_AFTER_SEND', 'WORKER_ERROR_AFTER_POSSIBLE_SEND']).toContain(replyJob.failure_reason);

    // The worker restarts: a new runner, its journal reopened from the same file, new browsers.
    await r.restartWorker();
    // A later sync of the same thread neither drafts nor queues anything for a message whose reply is UNKNOWN.
    const modelCalls = r.model.requests.length;
    await scheduleOne();
    await waitSyncDone();
    expect(r.model.requests.length).toBe(modelCalls);
    expect((await jobs('SEND_REPLY')).length).toBe(2);

    // Settled only by a read (#374): that sync showed the reply after the buyer message, so the cloud settled it as sent
    // (RECONCILED_PRESENT_BY_READ) without a staff check; a check asked for now is refused, the job is no longer UNKNOWN.
    const settled = (await jobs('SEND_REPLY')).find((j) => j.job_id === replyJob!.job_id)!;
    expect(settled.state).toBe('VERIFIED');
    expect(settled.result).toMatchObject({ reconciled_by: 'inbox_read' });
    expect((await audits(REPLY_SETTLED_BY_READ_AUDIT_ACTION)).filter((a) => a.target === replyJob!.job_id)).toHaveLength(1);
    await expect(requestReconcile(r.h.t.cloud, r.admin, replyJob.job_id)).rejects.toThrow('JOB_NOT_UNKNOWN');
    expect(await jobs('VERIFY_OPERATION')).toEqual([]);
    // One send of this reply at the fake Facebook, and nothing else.
    expect(sendsOf(REPLY_2)).toHaveLength(1);
    expect(market.sends.length).toBe(before + 1);
  }, 240_000);

  it('3. a cloud outage between the send and its report: the worker retries the report, never the send; VERIFIED once', async () => {
    const r = reh();
    const market = r.market();
    const before = market.sends.length;
    const logFrom = r.workerLog.length;
    r.model.handle(() => modelAnswer(REPLY_3));
    buyerSays('What colour is the interior?');
    market.sendMode = 'hold';
    let outage = false;
    try {
      await scheduleOne();
      await expect.poll(() => market.sends.length, { timeout: 90_000, interval: 100 }).toBe(before + 1);
      // The reply is on the fake; the cloud now goes away before the worker can report it.
      await r.stopCloud();
      outage = true;
    } finally {
      market.releaseHeld();
      market.sendMode = 'deliver';
    }
    expect(outage).toBe(true);
    // The worker read its reply back, could not report it, and keeps it (journal) to report later.
    await expect
      .poll(() => r.workerLog.slice(logFrom).some((l) => l.includes('completion report failed; will retry')), { timeout: 60_000, interval: 100 })
      .toBe(true);
    const during = (await jobs('SEND_REPLY')).at(-1)!;
    expect(during.payload['text']).toBe(REPLY_3);
    expect(['CLAIMED', 'SENDING']).toContain(during.state);
    await r.startCloud();
    await expect.poll(async () => (await jobs('SEND_REPLY')).at(-1)!.state, { timeout: 60_000, interval: 100 }).toBe('VERIFIED');
    expect((await jobs('SEND_REPLY')).at(-1)!.job_id).toBe(during.job_id);
    expect(sendsOf(REPLY_3)).toHaveLength(1);
    expect(market.sends.length).toBe(before + 1);
  }, 240_000);

  it('4. an account paused while the model drafts: the draft is not queued, nothing is sent, the scheduler leaves the account alone', async () => {
    const r = reh();
    const market = r.market();
    const before = market.sends.length;
    const replies = (await jobs('SEND_REPLY')).length;
    const modelCalls = r.model.requests.length;
    r.model.handle(() => ({ text: modelAnswer(REPLY_4), delayMs: 3_000 }));
    buyerSays('Is the price negotiable?');
    await scheduleOne();
    await expect.poll(() => r.model.requests.length, { timeout: 60_000, interval: 50 }).toBe(modelCalls + 1);
    // M10: a session problem (here: staff) pauses the account while the model is still answering.
    await pauseAccount(r.h.db, r.accountId, 'e2e-5c rehearsal pause');
    await waitSyncDone();
    const notSent = await audits('PILOT_MODEL_REPLY_NOT_SENT');
    expect(notSent.at(-1)).toMatchObject({ actor_id: 'inbox-auto-reply', data: { account_id: r.accountId, reason: 'ACCOUNT_NOT_READY' } });
    expect((await jobs('SEND_REPLY')).length).toBe(replies);
    expect(sendsOf(REPLY_4)).toEqual([]);
    expect(market.sends.length).toBe(before);
    expect(await scheduleInboxSyncs(r.h.t.cloud, TICK)).toMatchObject({ due: 0, scheduled: 0 });

    // Staff make the account READY again; the worker sees it at its next heartbeat. Nothing queued meanwhile goes out.
    await setAccountReady(r.h.t.cloud, r.admin, r.accountId);
    await vi.waitFor(
      () => {
        if (!r.runner().isAuthorized(r.accountId)) throw new Error('the runner has not seen the account READY again');
      },
      { timeout: 30_000, interval: 100 },
    );
    expect(market.sends.length).toBe(before);
  }, 180_000);

  it('5. the buyer gives a phone number and agrees to an offered slot: D31 refuses every GHL write; the lead is paused, no reply, no GHL write', async () => {
    const r = reh();
    const market = r.market();
    const before = market.sends.length;
    const replies = (await jobs('SEND_REPLY')).length;
    const l = await lead();
    expect(r.slots.length).toBeGreaterThan(0);
    const slot = r.slots[Math.min(2, r.slots.length - 1)]!;
    const confirmation = `Great, you're booked for ${slot.display}.`;
    r.model.handle(() => modelAnswer(confirmation, { intent: 'appointment_request', bookSlotStart: slot.start }));
    buyerSays(`Text me at ${BUYER_PHONE}. Yes, ${slot.display} works.`);
    await scheduleOne();
    await waitSyncDone();

    // The refusal exactly as today's code produces it (principal.ts realTrafficRefusal, conversation.ts):
    // the contact sync is refused and audited, the agreed slot is checked (a read) and the booking refused and audited.
    const refused = (await audits('ASSISTANT_REAL_TRAFFIC_REFUSED')).filter((a) => a.target === l.lead_id);
    expect(refused.map((a) => a.data)).toEqual([
      { call: 'requestContactSync', platform: 'facebook_marketplace' },
      { call: 'book', platform: 'facebook_marketplace' },
    ]);
    const captured = (await audits('ASSISTANT_CONTACT_CAPTURED')).filter((a) => a.target === l.lead_id);
    expect(captured).toHaveLength(1);
    // #361: a phone given with the agreement books in that turn, so the capture carries the thread's display name too.
    expect(captured[0]!.data).toMatchObject({ fields: ['phone', 'name'], outcome: 'REAL_TRAFFIC_DISABLED' });
    // The lead is paused for staff with the booking's refusal code; the pilot reply is recorded as not sent.
    expect((await lead()).status).toBe('NEEDS_REVIEW');
    const paused = (await audits('ASSISTANT_CONVERSATION_PAUSED')).filter((a) => a.target === l.lead_id);
    expect(paused.at(-1)!.data).toMatchObject({ reason: 'BOOKING_REAL_TRAFFIC_DISABLED' });
    expect((await audits('PILOT_MODEL_REPLY_NOT_SENT')).at(-1)).toMatchObject({ target: l.lead_id, data: { account_id: r.accountId, reason: 'BOOKING_REAL_TRAFFIC_DISABLED' } });
    expect(await audits('ASSISTANT_BOOKING_UNCONFIRMED')).toEqual([]);
    // No confirmation reply: no SEND_REPLY job, nothing sent at the fake Facebook.
    expect((await jobs('SEND_REPLY')).length).toBe(replies);
    expect(sendsOf(confirmation)).toEqual([]);
    expect(market.sends.length).toBe(before);
    // Zero GHL writes at the fake GHL since the rehearsal started (only reads: free slots), and no GHL rows for the lead.
    expect(r.h.fake.requests.slice(r.ghlMark).filter((q) => q.method !== 'GET')).toEqual([]);
    const q = async (sql: string) => Number((await db().one<{ n: number }>(sql, [l.lead_id]))!.n);
    expect({
      sync: await q('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1'),
      ops: await q('SELECT count(*)::int AS n FROM ghl_operations WHERE subject_ref = $1'),
      appts: await q('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1'),
    }).toEqual({ sync: 0, ops: 0, appts: 0 });
    // A paused lead gets nothing more from a later sync.
    const modelCalls = r.model.requests.length;
    await scheduleOne();
    await waitSyncDone();
    expect(r.model.requests.length).toBe(modelCalls);
    expect(market.sends.length).toBe(before);

    // e2e-5b ADDS THE BOOKING HALF HERE, after the D31 owner decision on AI-path GHL writes for Facebook pilot leads:
    // the contact and opportunity written to GHL once, the appointment booked once at the fake GHL, the stage moved, the
    // confirmation reply sent once and VERIFIED, each counted at the fakes. Until that decision this step asserts the
    // refusal above; no test is skipped for it.
  }, 180_000);

  it('6. hygiene: answers only from the fakes, no GHL call inside a transaction, no secret or buyer phone in the logs', () => {
    const r = reh();
    r.rig.hygiene();
    expect(r.h.txCalls).toEqual([]);
    const logs = [...r.workerLog, ...r.cloudLog].join('\n');
    for (const secret of [USER.password, LICENSE_FIXTURE_KEY, r.modelKey, BUYER_PHONE, BUYER_PHONE_E164, BUYER_PHONE.replace(/-/g, '')]) {
      expect(logs.includes(secret), 'a secret or the buyer phone is in a log').toBe(false);
    }
  });
}

/**
 * HEADED: the acceptance harness (Linux CI, Xvfb, passwordless sudo). The worker's own BrowserSupervisor on real Xvfb
 * with the kernel profile guard and the vendored Store 1.3.0 build, the PR #135 launch wrapper. NOT YET RUN.
 */
headedDescribe('headed autonomous pilot conversation rehearsal (cloud + WorkerRunner + Store-UI adapter, real Xvfb, kernel guard; SIMULATED, fake Facebook, fake model, fake GHL)', () => {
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
      const root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-e2e5c-'));
      const spec = keyedStoreCopy(root);
      const runtimeDir = path.join(root, 'run');
      const profiles = path.join(root, 'profiles');
      mkdirSync(runtimeDir, { mode: 0o700 });
      mkdirSync(profiles);
      const f = await startFakeFacebook({ users: [USER], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
      const spki = createHash('sha256').update(new X509Certificate(f.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
      const foreign: string[] = [];
      const misrouted: string[] = [];
      const launchArgs: string[] = [];
      const identities: BrowserIdentityReport[] = [];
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
      // TEST LAUNCH ONLY: the supervisor's options plus the fake host mapping; never a launch without --no-proxy-server.
      const original = chromium.launchPersistentContext.bind(chromium);
      spies.push(
        vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
          const args = [...(options.args ?? []), ...fakeLaunchArgsWithStore(f), `--ignore-certificate-errors-spki-list=${spki}`];
          launchArgs.push(...args);
          const c = await original(userDataDir, { ...options, args, ...FAKE_CONTEXT_OPTIONS });
          guardContext(c);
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
      return {
        fake: f,
        root,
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
        async signIn(b, accountId) {
          if (!provisioned.has(accountId)) {
            const dir = path.join(profiles, accountId);
            mkdirSync(dir, { mode: 0o700 });
            locks.provision(dir);
            provisioned.add(accountId);
          }
          const s = b as unknown as BrowserSupervisor;
          await s.context(accountId);
          const report = identities.at(-1)!;
          const lease = display.seen.at(-1)!;
          expect(report.mode).toBe('headed');
          expect(report.headless).toBe(false);
          await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
          await signIn(f, await s.page(accountId), USER);
        },
        async crash(b, accountId) {
          await (b as unknown as BrowserSupervisor).close(accountId);
        },
        hygiene() {
          expect(f.outsideHits).toEqual([]);
          expect(foreign).toEqual([]);
          expect(misrouted).toEqual([]);
          expect(launchArgs).toContain('--no-proxy-server');
          expect(launchArgs.some((a) => a.startsWith('--host-resolver-rules='))).toBe(true);
          // Every launch was the account's own headed browser on its own display.
          expect(identities.every((i) => i.mode === 'headed' && i.headless === false)).toBe(true);
          expect(new Set(display.seen.map((l) => l.accountId ?? '')).size).toBeLessThanOrEqual(1);
        },
        async close() {
          for (const s of sups) await s.closeAll().catch(() => undefined);
          await display.reconcileOrphans().catch(() => undefined);
          await f.close().catch(() => undefined);
          locks.remove();
          rmSync(root, { recursive: true, force: true });
        },
      };
    });
  }, 240_000);

  afterAll(async () => {
    await reh?.close();
    for (const sp of spies) sp.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
  }, 120_000);

  conversationSteps(() => reh!);
}, undefined);

/**
 * HEADLESS TWIN: the same steps without Xvfb, the kernel guard or the Store extension (the inbox and reply paths use
 * none of them), on a plain headless persistent context routed to the fake. Portable evidence only; the headed run
 * above is the acceptance harness. The stand-in screen is never typed on: inbox and reply act through the page.
 */
describe('headless twin: autonomous pilot conversation rehearsal (cloud + WorkerRunner + Store-UI adapter; SIMULATED, fake Facebook, fake model, fake GHL)', () => {
  let reh: Rehearsal | undefined;

  beforeAll(async () => {
    reh = await openRehearsal(async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'dreidas-e2e5c-twin-'));
      const profiles = path.join(root, 'profiles');
      mkdirSync(profiles);
      const f = await startFakeFacebook({ users: [USER], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
      const leaks: string[] = [];
      const all: Map<string, { context: BrowserContext; mapping: FakeFacebookMapping }>[] = [];
      return {
        fake: f,
        root,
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
        async signIn(b, accountId) {
          await signIn(f, await b.page(accountId), USER);
        },
        async crash(b, accountId) {
          await b.close(accountId);
        },
        hygiene() {
          expect(f.outsideHits).toEqual([]);
          for (const contexts of all) for (const c of contexts.values()) leaks.push(...c.mapping.leaks);
          expect(leaks).toEqual([]);
        },
        async close() {
          for (const contexts of all) for (const c of contexts.values()) await c.context.close().catch(() => undefined);
          await f.close().catch(() => undefined);
          rmSync(root, { recursive: true, force: true });
        },
      };
    });
  }, 180_000);

  afterAll(async () => {
    await reh?.close();
  }, 120_000);

  conversationSteps(() => reh!);
});
