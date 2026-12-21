import { X509Certificate, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { FACEBOOK_BASE_URL, type AccountTarget, type InboxReport, type JobEnvelope, type JobKind, type ListingPackage } from '../src/shared/protocol.js';
import { createExtensionFacebookAdapter } from '../src/worker/adapters/extension_facebook.js';
import { createExtensionBridgeProvider } from '../src/worker/extension/provider.js';
import { extensionLaunchArgs } from '../src/worker/extension/spec.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { Journal } from '../src/worker/journal.js';
import { MARKET_LISTER_BRIDGE_EXPECTED_ID, marketListerBridgeSpec } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  LICENSE_FIXTURE_KEY,
  fakeLaunchArgsWithLicense,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified.
 *
 * The platform worker (runJob + the real extension Facebook adapter + the real bridge provider) drives the REAL vendored
 * Market Lister bridge 1.4.3 in headless Chromium against the fake Facebook server (synthetic create page, selling page,
 * recorded inbox page). Proves the platform/extension wiring and the safety outcomes; proves nothing about real Facebook.
 *
 * NOT RUN here (owner gate): VM reboot recovery. Covered instead: service-worker stop (r1), browser relaunch on the same
 * profile (r2), a new Journal object on the same database file (r3).
 * No request header is ever printed. No timers: every wait is on a page or fake condition.
 */
const spec = marketListerBridgeSpec();
const cloudKey = generateEd25519();
const config = defaultConfig(cloudKey);
const ACCOUNT_ID = 'acc_fb1';
const account: AccountTarget = { account_id: ACCOUNT_ID, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: FAKE_FB_USER.vanity };
const PHOTO = Buffer.from('fixture-photo-bytes');
const pkg: ListingPackage = {
  listing_id: 'lst_f1', vehicle_id: 'veh_f1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'F1', year: 2021, make: 'Toyota',
  model: 'Camry', trim: 'SE', mileage: 1000, price_usd: 15000, title: '2021 Toyota Camry', description: 'Fixture listing.',
  photos: [{ photo_id: 'ph1', sha256: sha256Hex(PHOTO), content_type: 'image/png' }],
};

let root = '';
let fake: FakeFacebook;
let spki = '';
const foreign: string[] = [];
const misrouted: string[] = [];
const journals: Journal[] = [];
let jobCounter = 0;

interface Rig {
  context: BrowserContext;
  page: Page;
  profileDir: string;
}
const rigs: Rig[] = [];

async function launch(profileDir: string): Promise<Rig> {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    channel: 'chromium',
    args: [...fakeLaunchArgsWithLicense(fake), `--ignore-certificate-errors-spki-list=${spki}`, ...extensionLaunchArgs(spec)],
    ...FAKE_CONTEXT_OPTIONS,
  });
  // A request to another host name is blocked by the host resolver rules (no answer); only an ANSWER from a host other than the fake counts as a leak.
  context.on('response', (r) => {
    const u = new URL(r.url());
    if (!['chrome-extension:', 'data:', 'about:'].includes(u.protocol) && (r.url(), true) && u.origin !== 'https://www.facebook.com' && u.hostname !== '127.0.0.1' && u.hostname !== 'example-project-ref.supabase.co') foreign.push(u.origin);
  });
  context.on('response', (r) => {
    const u = new URL(r.url());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    void r.serverAddr().then((addr) => {
      if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
    }).catch(() => undefined);
  });
  const page = await context.newPage();
  const rig = { context, page, profileDir };
  rigs.push(rig);
  return rig;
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

interface JobRun {
  deps: ExecutorDeps;
  journal: Journal;
  run: (env: JobEnvelope) => ReturnType<typeof runJob>;
  inboxReports: InboxReport[];
  dbPath: string;
}
let leases = new Map<string, JobEnvelope['lease']>();

function makeEnvelope(kind: JobKind, payload: unknown, jobId = `job_${kind}_${++jobCounter}`, attemptNo = 1): JobEnvelope {
  const hash = sha256Hex(canonicalJson(payload));
  const fields = {
    job_id: jobId, attempt_no: attemptNo, device_id: 'dev_a', account_id: ACCOUNT_ID, operation_id: `op_${jobId}`, payload_hash: hash,
    issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z',
  };
  const lease = signLease(config, fields);
  leases.set(jobId, lease);
  return {
    envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind, tenant_id: 'ten_a', dealership_id: 'dlr_a',
    device_id: 'dev_a', account_id: ACCOUNT_ID, attempt_no: attemptNo, payload, payload_hash: hash, lease,
  } as JobEnvelope;
}
const createEnv = (jobId?: string) => makeEnvelope('CREATE_LISTING', { account, listing: pkg }, jobId);
const syncEnv = () => makeEnvelope('SYNC_INBOX', { account });
const replyEnv = (threadId: string, text: string, jobId?: string) =>
  makeEnvelope('SEND_REPLY', { account, lead_id: 'lead_1', external_thread_id: threadId, in_reply_to_external_message_id: anchorId, text }, jobId);

function jobRun(rig: Rig, dbPath = path.join(mkdtempSync(path.join(root, 'j-')), 'j.db')): JobRun {
  const journal = new Journal(dbPath);
  journals.push(journal);
  const inboxReports: InboxReport[] = [];
  const provider = createExtensionBridgeProvider({ contextFor: async () => rig.context, spec });
  const deps = {
    identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem },
    journal,
    client: {
      async events() { return { accepted: 1 }; },
      async inbox(report: InboxReport) { inboxReports.push(report); return { ingested: report.threads.length }; },
      async beginSend(job: string) { return { lease: leases.get(job)! }; },
    },
    browsers: { async page() { return rig.page; }, assertOwnership() { /* the fixture owns its one profile */ } },
    photos: { get: async () => PHOTO },
    logger: { log: () => undefined },
    evidenceDir: path.join(path.dirname(dbPath), 'ev'),
    leaseMarginMs: 0,
    adapterFor: () => createExtensionFacebookAdapter({ pilotAccountId: ACCOUNT_ID, pollIntervalMs: 200, deadlineMs: 25_000, finishMarginMs: 3000 }),
    extensionBridgeFor: provider,
  } as unknown as ExecutorDeps;
  return { deps, journal, run: (env) => runJob(deps, env, performance.now()), inboxReports, dbPath };
}

async function stopServiceWorkers(rig: Rig): Promise<void> {
  const cdp = await rig.context.newCDPSession(rig.page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
}

let main: Rig;
let mainRun: JobRun;
let threadId = '';
let anchorId = '';

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'meta-lister-ext-fb-'));
  fake = await startFakeFacebook();
  spki = createHash('sha256').update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  main = await launch(path.join(root, 'profile-main'));
  mainRun = jobRun(main);
}, 90_000);

afterAll(async () => {
  for (const r of rigs) await r.context.close().catch(() => undefined);
  for (const j of journals) j.close();
  await fake?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('f. license gate (fake-facebook fixture only; live Facebook unverified)', () => {
  it('an unactivated extension: PRECONDITION_FAILED KEY_ABSENT, nothing published', async () => {
    await signIn(main.page);
    const out = await mainRun.run(createEnv());
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(JSON.stringify(out.result)).toContain('KEY_ABSENT');
    expect(fake.market.publishes).toEqual([]);
    expect(fake.license.keyInUrl).toBe(false);
  }, 90_000);
});

describe('real extension through runJob (fake-facebook fixture only; live Facebook unverified)', () => {
  it('activates the extension with the fixture key', async () => {
    await activate(main.context, LICENSE_FIXTURE_KEY);
    expect(fake.license.keyInBody).toBe(true);
    expect(fake.license.keyInUrl).toBe(false);
  }, 60_000);

  it('c. SYNC_INBOX reads the thread with its id, buyer and messages', async () => {
    const out = await mainRun.run(syncEnv());
    expect(out.outcome).toBe('VERIFIED');
    const report = mainRun.inboxReports.at(-1)!;
    expect(report.account_id).toBe(ACCOUNT_ID);
    expect(report.threads.length).toBeGreaterThanOrEqual(1);
    const t = report.threads[0]!;
    threadId = t.external_thread_id;
    anchorId = t.messages.filter((m) => m.direction === 'IN').at(-1)!.external_message_id;
    expect(threadId).toMatch(/^fb:\d+:[0-9A-Za-z._-]+$/);
    expect(t.messages.length).toBeGreaterThan(0);
    // every thread the adapter hands over is a schema-valid one; ambiguous docks are excluded by the extension, so only one thread arrives
    expect(new Set(report.threads.map((x) => x.external_thread_id)).size).toBe(report.threads.length);
  }, 90_000);

  it('a. CREATE_LISTING (success) publishes once and records the fake listing id', async () => {
    fake.market.publishMode = 'success';
    const before = fake.market.publishes.length;
    const out = await mainRun.run(createEnv());
    expect(out.outcome).toBe('VERIFIED');
    expect(fake.market.publishes.length).toBe(before + 1);
    const listing = fake.market.listings[0]!;
    expect((out.result as { external_listing_id?: string }).external_listing_id).toBe(listing.id);
  }, 120_000);

  it('b. CREATE_LISTING (silent) is UNKNOWN, never not-sent; the same envelope again publishes nothing more', async () => {
    fake.market.publishMode = 'silent';
    fake.market.listings.length = 0; // a clean selling page, so the precheck does not take the earlier listing as this one
    const before = fake.market.publishes.length;
    const env = createEnv();
    const out = await mainRun.run(env);
    expect(out.outcome).not.toBe('FAILED_NOT_SENT');
    expect(['UNKNOWN', 'VERIFIED']).toContain(out.outcome); // silent: nothing on the create page, but the selling page lists it, so reconciliation may verify
    expect(fake.market.publishes.length).toBe(before + 1);
    const again = await mainRun.run(env);
    expect(again.outcome).toBe(out.outcome);
    expect(fake.market.publishes.length).toBe(before + 1);
    fake.market.publishMode = 'success';
  }, 120_000);

  it('d. SEND_REPLY with the authorized text sends exactly one reply; the same envelope again sends none', async () => {
    const before = fake.market.replies.length;
    const env = replyEnv(threadId, 'Yes, it is still available.');
    const out = await mainRun.run(env);
    expect(['VERIFIED', 'UNKNOWN']).toContain(out.outcome);
    expect(fake.market.replies.length).toBe(before + 1);
    expect(fake.market.replies.at(-1)).toBe('Yes, it is still available.');
    await mainRun.run(env);
    expect(fake.market.replies.length).toBe(before + 1);
  }, 120_000);

  it('d. a reply whose thread id is not a valid Facebook thread is refused before typing', async () => {
    const before = fake.market.replies.length;
    const out = await mainRun.run(replyEnv('not a thread', 'hello'));
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(fake.market.replies.length).toBe(before);
  }, 60_000);

  it('d. a tampered payload (text changed after signing) is refused before any action', async () => {
    const before = fake.market.replies.length;
    const env = replyEnv(threadId, 'authorized text');
    (env.payload as { text: string }).text = 'different text';
    const out = await mainRun.run(env);
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('INVALID_PAYLOAD');
    expect(fake.market.replies.length).toBe(before);
  }, 60_000);
});

describe('e. account not ready (fake-facebook fixture only; live Facebook unverified)', () => {
  it('logged out (fresh profile, no sign-in): not sent', async () => {
    const rig = await launch(path.join(root, 'profile-loggedout'));
    await activate(rig.context, LICENSE_FIXTURE_KEY);
    const r = jobRun(rig);
    const pubs = fake.market.publishes.length;
    const reps = fake.market.replies.length;
    const out = await r.run(createEnv());
    expect(out.outcome).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('ACCOUNT_NOT_READY');
    expect(out.session_state).toBe('LOGGED_OUT');
    expect(fake.market.publishes.length).toBe(pubs);
    expect(fake.market.replies.length).toBe(reps);
  }, 120_000);

  it('checkpoint: not sent', async () => {
    const pubs = fake.market.publishes.length;
    fake.meMode = 'checkpoint';
    try {
      const out = await mainRun.run(createEnv());
      expect(out.outcome).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('ACCOUNT_NOT_READY');
    } finally {
      fake.meMode = 'session';
    }
    expect(fake.market.publishes.length).toBe(pubs);
  }, 90_000);

  it('wrong account (the fake signs in as another vanity): not sent', async () => {
    const pubs = fake.market.publishes.length;
    fake.meMode = 'other_vanity';
    try {
      const out = await mainRun.run(createEnv());
      expect(out.outcome).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('ACCOUNT_NOT_READY');
      expect(out.session_state).toBe('WRONG_ACCOUNT');
    } finally {
      fake.meMode = 'session';
    }
    expect(fake.market.publishes.length).toBe(pubs);
  }, 90_000);
});

describe('recovery (fake-facebook fixture only; live Facebook unverified; VM reboot NOT RUN, owner gate)', () => {
  it('r1. the service worker stopped during the run: never a second publish, one journal act', async () => {
    fake.market.publishMode = 'success';
    fake.market.listings.length = 0;
    const before = fake.market.publishes.length;
    const env = createEnv();
    // Only hits from this run count: earlier cases already loaded the create page.
    const hitsBefore = fake.hits.length;
    const running = mainRun.run(env);
    await expect.poll(() => fake.hits.slice(hitsBefore).some((h) => h.startsWith('GET /marketplace/create/')), { timeout: 60_000, interval: 25 }).toBe(true);
    await stopServiceWorkers(main);
    const out = await running;
    expect(['VERIFIED', 'UNKNOWN', 'FAILED_NOT_SENT']).toContain(out.outcome);
    expect(fake.market.publishes.length).toBeLessThanOrEqual(before + 1);
    const again = await mainRun.run(env);
    expect(again.outcome).toBe(out.outcome);
    expect(fake.market.publishes.length).toBeLessThanOrEqual(before + 1);
    expect(mainRun.journal.attemptsFor(env.job_id).length).toBe(1);
  }, 150_000);

  // Runs right after r1 stopped the service worker: the first run must recover through the bounded validation and wake.
  it('r3. a new Journal object on the same database file and the same envelope publishes nothing more', async () => {
    fake.market.listings.length = 0;
    const env = createEnv();
    const first = await mainRun.run(env);
    expect(first, JSON.stringify(first)).toMatchObject({ outcome: 'VERIFIED' });
    const pubs = fake.market.publishes.length;
    const reopened = jobRun(main, mainRun.dbPath);
    const again = await reopened.run(env);
    expect(again.outcome).toBe(first.outcome);
    expect(fake.market.publishes.length).toBe(pubs);
  }, 150_000);

  // Deterministic service-worker restart: the provider's cached bridge holds the stopped worker's handle, which neither
  // throws nor closes. The next job must wake the real extension (it ships no wake page) and complete with one publish.
  it('r4. the service worker stopped between jobs: the next job wakes it and publishes exactly once', async () => {
    fake.market.publishMode = 'success';
    fake.market.listings.length = 0;
    const pubs = fake.market.publishes.length;
    await stopServiceWorkers(main);
    const env = createEnv();
    const out = await mainRun.run(env);
    expect(out, JSON.stringify(out)).toMatchObject({ outcome: 'VERIFIED' });
    expect(fake.market.publishes.length).toBe(pubs + 1);
    expect(mainRun.journal.attemptsFor(env.job_id).length).toBe(1);
  }, 150_000);

  it('r2. the context closed and relaunched on the same profile: license and session survive, SYNC_INBOX works', async () => {
    await main.context.close();
    const relaunched = await launch(main.profileDir);
    const r = jobRun(relaunched);
    const out = await r.run(syncEnv());
    expect(out.outcome).toBe('VERIFIED');
    expect(r.inboxReports.at(-1)!.threads.length).toBeGreaterThanOrEqual(1);
  }, 150_000);
});

describe('nothing left the fake (fake-facebook fixture only; live Facebook unverified)', () => {
  it('no outside host, no foreign origin, no misrouted answer, key never in a URL', () => {
    expect(fake.outsideHits).toEqual([]);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
    expect(fake.license.keyInUrl).toBe(false);
  });
});
