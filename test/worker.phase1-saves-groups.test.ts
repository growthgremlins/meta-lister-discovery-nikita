import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import type { Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, PHASE1_CAPABILITY, type AccountTarget, type JobEnvelope, type JobKind } from '../src/shared/protocol.js';
import { createExtensionFacebookAdapter } from '../src/worker/adapters/extension_facebook.js';
import {
  DEFAULT_PHASE1_TIMING,
  PHASE1_ALLOWED_CONTROLS,
  PHASE1_IDENTITY_PHRASE,
  pressAllowed,
  vehiclesPath,
  type Phase1Timing,
} from '../src/worker/adapters/facebook_phase1.js';
import { IDENTITY_HOLD_PHRASE, createStoreUiFacebookAdapter } from '../src/worker/adapters/store_ui_facebook.js';
import type { AccountScreen, MarketplaceAdapter } from '../src/worker/adapters/types.js';
import type { ExtensionBridge } from '../src/worker/extension/bridge.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { cloudFlagAdapterResolver, phase1Capable } from '../src/worker/facebook_config.js';
import { Journal } from '../src/worker/journal.js';
import { WorkerRunner } from '../src/worker/runner.js';
import { MARKET_LISTER_STORE_TEST_ID } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { joinedBy, newPhase1, savedBy, type FakePhase1 } from './fixtures/facebook-fake/phase1.js';
import { DEALER_ORIGIN, FAKE_CONTEXT_OPTIONS, fakeLaunchArgs, mapFakeFacebook, startFakeFacebook, type FakeFacebook, type FakeFacebookMapping, type FakeUser } from './fixtures/facebook-fake/server.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified. Task wkr-phase1-saves-groups-operator (D49 Phase 1).
 *
 * The worker side of SAVE_LISTING and JOIN_GROUP end to end: the worker's own executor (runJob) with the store-ui
 * adapter (account A) and the extension adapter (account B), each account in its own persistent profile, signed in as
 * its own person on the fake Facebook (test/fixtures/facebook-fake/phase1.ts). Headless persistent contexts routed to
 * the fake (mapFakeFacebook), with a stand-in screen: these paths only press page controls through Playwright, never
 * type on a screen. Every path, label and phrase is UNVERIFIED against live Facebook. NOT RUN here: the G10, live
 * Facebook.
 */

const ACC_A = 'acc_phase1_a'; // store-ui
const ACC_B = 'acc_phase1_b'; // extension
const ACC_C = 'acc_phase1_c'; // store-ui, not on the pilot list
// Synthetic people and passwords: fixture text, never real accounts.
const USER_A: FakeUser = { email: 'phase1.a@example.test', password: 'fixture-pw-phase1-a-81', vanity: 'phase1.a', id: '100000000000081' };
const USER_B: FakeUser = { email: 'phase1.b@example.test', password: 'fixture-pw-phase1-b-82', vanity: 'phase1.b', id: '100000000000082' };
const USER_C: FakeUser = { email: 'phase1.c@example.test', password: 'fixture-pw-phase1-c-83', vanity: 'phase1.c', id: '100000000000083' };
const USERS: Record<string, FakeUser> = { [ACC_A]: USER_A, [ACC_B]: USER_B, [ACC_C]: USER_C };

const SELLER_X = '100000000000901';
const SELLER_Y = '100000000000902';
/** A's own vehicle, listed in the city: never saved by A. */
const OWN_A = '510000000000001';
/** Another seller's, already saved by A before the tests. */
const PRESAVED_A = '510000000000002';
/** Another seller's, its page cannot tell its state. */
const UNCLEAR = '510000000000003';
const OTHER_1 = '510000000000004';
const OTHER_2 = '510000000000005';
const OTHER_3 = '510000000000006';
const OTHER_4 = '510000000000007';
const OTHER_5 = '510000000000008';
/** In another city: never offered for Austin. */
const ELSEWHERE = '510000000000009';

const SHORT: Phase1Timing = { ...DEFAULT_PHASE1_TIMING, uiMs: 4_000, readBackMs: 4_000, pollMs: 200 };
const TRAPS = ['Message', 'Send', 'Like', 'Comment', 'Share', 'Follow', 'Send offer', 'Submit', 'Cancel request', 'Joined', 'Saved'];

function newFakePhase1(): FakePhase1 {
  const p = newPhase1({
    vehicles: [
      { id: OWN_A, title: '2016 Subaru Outback', price: 14900, sellerId: USER_A.id, city: 'austin' },
      { id: PRESAVED_A, title: '2015 Honda Accord', price: 11900, sellerId: SELLER_X, city: 'austin' },
      { id: UNCLEAR, title: '2014 Ford Focus', price: 6900, sellerId: SELLER_X, city: 'austin', noSaveControl: true },
      { id: OTHER_1, title: '2018 Toyota RAV4', price: 21900, sellerId: SELLER_Y, city: 'austin' },
      { id: OTHER_2, title: '2017 Chevrolet Malibu', price: 12900, sellerId: SELLER_Y, city: 'austin' },
      { id: OTHER_3, title: '2019 Nissan Altima', price: 16900, sellerId: SELLER_X, city: 'austin' },
      { id: OTHER_4, title: '2020 Kia Soul', price: 15900, sellerId: SELLER_Y, city: 'austin' },
      { id: OTHER_5, title: '2013 Jeep Wrangler', price: 19900, sellerId: SELLER_X, city: 'austin' },
      { id: ELSEWHERE, title: '2021 Tesla Model 3', price: 29900, sellerId: SELLER_Y, city: 'dallas' },
    ],
    groups: {
      opengroup: 'open',
      membergroup: 'member',
      approvalgroup: 'approval',
      questionsgroup: 'questions',
      rulesgroup: 'rules',
      gonegroup: 'unavailable',
      checkgroup: 'checkpoint',
      limitgroup: 'restricted',
      cutgroup: 'open',
      extgroup: 'open',
      extcutgroup: 'open',
    },
  });
  savedBy(p, USER_A.id).add(PRESAVED_A);
  return p;
}

interface Outcome {
  outcome: string;
  reason?: string;
  session_state?: string;
  result?: Record<string, unknown>;
}

function makeEnvelopes() {
  const cloudKey = generateEd25519();
  const config = defaultConfig(cloudKey);
  const leases = new Map<string, JobEnvelope['lease']>();
  let n = 0;
  return {
    leases,
    publicKeyPem: cloudKey.publicKeyPem,
    envelope(kind: JobKind, acc: string, payload: unknown, o: { jobId?: string; attempt?: number; facebookPosting?: boolean } = {}): JobEnvelope {
      const jobId = o.jobId ?? `job_p1_${++n}`;
      const attempt = o.attempt ?? 1;
      const hash = sha256Hex(canonicalJson(payload));
      const fields = { job_id: jobId, attempt_no: attempt, device_id: 'dev_a', account_id: acc, operation_id: `op_${jobId}`, payload_hash: hash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
      const lease = signLease(config, fields);
      leases.set(`${jobId}#${attempt}`, lease);
      return {
        envelope_version: 1 as const,
        job_id: jobId,
        operation_id: fields.operation_id,
        kind,
        tenant_id: 'ten_a',
        dealership_id: 'dlr_a',
        device_id: 'dev_a',
        account_id: acc,
        attempt_no: attempt,
        payload,
        payload_hash: hash,
        lease,
        ...(o.facebookPosting === undefined ? {} : { facebook_posting: o.facebookPosting }),
      } as JobEnvelope;
    },
  };
}

const target = (acc: string, platform: 'facebook_marketplace' | 'testmarket' = 'facebook_marketplace'): AccountTarget => ({
  account_id: acc,
  platform,
  platform_base_url: platform === 'testmarket' ? 'http://testmarket.local' : FACEBOOK_BASE_URL,
  expected_handle: USERS[acc]!.vanity,
});
const savePayload = (acc: string, extra: Record<string, unknown> = {}) => ({ account: target(acc), location: 'Austin, TX', category: 'vehicles', n: 1, ...extra });
const joinPayload = (acc: string, key: string) => ({ account: target(acc), group_id: `grp_${key}`, group_url: `https://www.facebook.com/groups/${key}` });
const verifyPayload = (acc: string, e: JobEnvelope) => ({ account: target(acc), target_job_id: e.job_id, target_kind: e.kind, target_payload: e.payload });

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

describe('D49 Phase 1 on the worker: SAVE_LISTING and JOIN_GROUP (runJob, store-ui and extension adapters; fake-facebook fixture only; live Facebook unverified)', () => {
  const env = makeEnvelopes();
  let root = '';
  let fake: FakeFacebook;
  let journal: Journal;
  let deps: ExecutorDeps;
  const logLines: string[] = [];
  const contexts = new Map<string, { context: BrowserContext; mapping: FakeFacebookMapping }>();
  const p1 = () => fake.phase1!;
  const run = (e: JobEnvelope) => runJob(deps, e, performance.now()) as Promise<Outcome>;
  const why = (o: Outcome) => JSON.stringify({ reason: o.reason, session_state: o.session_state, result: o.result });
  const pressesOf = (user: FakeUser) => p1().presses.filter((x) => x.person === user.id);
  const trapPresses = () => p1().presses.filter((x) => TRAPS.includes(x.control));

  const storeUi = createStoreUiFacebookAdapter({ pilotAccountIds: [ACC_A], extensionId: MARKET_LISTER_STORE_TEST_ID, dealerOrigins: [DEALER_ORIGIN], timing: { phase1: SHORT } });
  const extension = createExtensionFacebookAdapter({ pilotAccountIds: [ACC_B], phase1Timing: SHORT });
  const storeUiNoPilot = createStoreUiFacebookAdapter({ pilotAccountIds: [ACC_A], extensionId: MARKET_LISTER_STORE_TEST_ID, dealerOrigins: [DEALER_ORIGIN], timing: { phase1: SHORT } });

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-phase1-'));
    const profiles = path.join(root, 'profiles');
    mkdirSync(profiles);
    fake = await startFakeFacebook({ users: [USER_A, USER_B, USER_C], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
    fake.phase1 = newFakePhase1();
    const open = async (acc: string): Promise<BrowserContext> => {
      const have = contexts.get(acc);
      if (have) return have.context;
      const context = await chromium.launchPersistentContext(path.join(profiles, acc), { headless: true, args: fakeLaunchArgs(fake), ...FAKE_CONTEXT_OPTIONS });
      contexts.set(acc, { context, mapping: await mapFakeFacebook(context) });
      return context;
    };
    const browsers = {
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
      },
    };
    for (const acc of [ACC_A, ACC_B, ACC_C]) await signIn(fake, await browsers.page(acc), USERS[acc]!);
    journal = new Journal(path.join(root, 'journal.db'));
    deps = {
      identity: { device_id: 'dev_a', cloud_signing_public_key_pem: env.publicKeyPem },
      journal,
      client: {
        async events() {
          return { accepted: 1 };
        },
        async inbox() {
          return { new_messages: 0, new_leads: 0, reply_jobs: [] };
        },
        async beginSend(job: string, attempt: number) {
          return { lease: env.leases.get(`${job}#${attempt}`)! };
        },
      },
      browsers,
      photos: { get: async () => Buffer.alloc(0) },
      logger: makeLogger(logLines),
      evidenceDir: path.join(root, 'ev'),
      leaseMarginMs: 5000,
      // The extension adapter needs a bridge for every side-effect kind; Phase 1 never sends it a command.
      extensionBridgeFor: async () => ({}) as ExtensionBridge,
      adapterFor: (platform: string, job?: { account_id: string }) => {
        if (platform !== 'facebook_marketplace') return storeUi; // the guard must refuse before any adapter acts
        if (job?.account_id === ACC_B) return extension;
        if (job?.account_id === ACC_C) return storeUiNoPilot;
        return storeUi;
      },
    } as unknown as ExecutorDeps;
  }, 120_000);

  afterAll(async () => {
    const leaks: string[] = [];
    for (const c of contexts.values()) {
      leaks.push(...c.mapping.leaks);
      await c.context.close().catch(() => undefined);
    }
    journal?.close();
    await fake?.close().catch(() => undefined);
    if (root) rmSync(root, { recursive: true, force: true });
    expect(leaks).toEqual([]);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------------------------
  // SAVE_LISTING
  // ---------------------------------------------------------------------------------------------------------------

  it('1. SAVE_LISTING (store-ui) saves another seller\'s listing: skips its own, the already saved and the unclear one; no trap pressed; the save survives a reload', async () => {
    const e = env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('VERIFIED');
    const id = String(out.result?.['saved_listing_id']);
    expect(id).toMatch(/^\d+$/);
    expect([OWN_A, PRESAVED_A, UNCLEAR, ELSEWHERE]).not.toContain(id);
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).not.toBeNull();
    expect([...savedBy(p1(), USER_A.id)].sort()).toEqual([PRESAVED_A, id].sort());
    expect(p1().savePosts).toBe(1);
    // Exactly one press, Save, on the chosen item's page; nothing else anywhere.
    expect(pressesOf(USER_A)).toEqual([{ person: USER_A.id, control: 'Save', path: `/marketplace/item/${id}/` }]);
    expect(trapPresses()).toEqual([]);
    // The effect is kept by the server: a fresh page shows Saved.
    const page = await (await deps.browsers.page(ACC_A)).context().newPage();
    try {
      await page.goto(`${FACEBOOK_BASE_URL}/marketplace/item/${id}/`, { waitUntil: 'domcontentloaded' });
      expect(await page.locator('[role="main"] [role="button"][aria-label="Saved"]').count()).toBe(1);
    } finally {
      await page.close();
    }
    // The log names ids and codes only, never page text.
    expect(logLines.join('\n')).not.toContain('Fixture Seller');
  });

  it('2. SAVE_LISTING honours the dealership\'s known listing ids (exclude_listing_ids) and never picks one', async () => {
    const saved = savedBy(p1(), USER_A.id);
    const free = [OTHER_1, OTHER_2, OTHER_3, OTHER_4, OTHER_5].filter((x) => !saved.has(x));
    const keep = free.at(-1)!;
    const e = env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A, { n: 2, exclude_listing_ids: free.slice(0, -1) }));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['saved_listing_id']).toBe(keep);
    expect(trapPresses()).toEqual([]);
  });

  it('3. SAVE_LISTING with nothing left to save ends FAILED_NOT_SENT before anything is pressed', async () => {
    const presses = p1().presses.length;
    const posts = p1().savePosts;
    const e = env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A, { n: 3, exclude_listing_ids: [OTHER_1, OTHER_2, OTHER_3, OTHER_4, OTHER_5] }));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(JSON.stringify(out.result)).toContain('FACEBOOK_SAVE_NO_CANDIDATE');
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    expect(p1().presses.length).toBe(presses);
    expect(p1().savePosts).toBe(posts);
  });

  it('4. a save whose request is cut ends UNKNOWN with the candidate; VERIFY_OPERATION reads, never presses: absent is not definitive, and the effect once there is VERIFIED', async () => {
    const before = new Set(savedBy(p1(), USER_A.id));
    const posts = p1().savePosts;
    const e = env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A, { n: 4 }));
    p1().saveMode = 'cut';
    let out: Outcome;
    try {
      out = await run(e);
    } finally {
      p1().saveMode = 'ok';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    expect(['NO_CONFIRMATION_AFTER_SEND', 'NOT_VERIFIED_AFTER_SEND', 'VERIFICATION_FAILED_AFTER_SEND']).toContain(out.reason);
    const candidate = String(out.result?.['candidate_listing_id']);
    expect(candidate).toMatch(/^\d+$/);
    expect(before.has(candidate)).toBe(false);
    expect(p1().savePosts).toBe(posts + 1);
    expect(savedBy(p1(), USER_A.id).has(candidate)).toBe(false);
    const pressesAfterCut = p1().presses.length;

    // Not there: present false, absence never definitive (a save may still land), and nothing pressed.
    const v1 = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v1.outcome, why(v1)).toBe('VERIFIED');
    expect(v1.result?.['present']).toBe(false);
    expect(v1.result?.['absence_definitive']).toBe(false);
    expect(v1.result?.['target_job_id']).toBe(e.job_id);

    // The save did land after all (Facebook kept it): reconciliation finds it and still presses nothing.
    savedBy(p1(), USER_A.id).add(candidate);
    const v2 = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v2.outcome, why(v2)).toBe('VERIFIED');
    expect(v2.result?.['present']).toBe(true);
    expect(v2.result?.['matches']).toBe(true);
    expect(v2.result?.['target_result']).toEqual({ saved_listing_id: candidate });
    expect(p1().savePosts).toBe(posts + 1);
    expect(p1().presses.length).toBe(pressesAfterCut);

    // The next attempt of the same operation finds the journaled candidate saved and presses nothing.
    const retry = await run(env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A, { n: 4 }), { jobId: e.job_id, attempt: 2 }));
    expect(retry.outcome, why(retry)).toBe('VERIFIED');
    expect(retry.result?.['already_done']).toBe(true);
    expect(retry.result?.['saved_listing_id']).toBe(candidate);
    expect(p1().savePosts).toBe(posts + 1);
    expect(p1().presses.length).toBe(pressesAfterCut);
    expect(trapPresses()).toEqual([]);
  });

  it('5. SAVE_LISTING on the extension adapter saves too, on account B only', async () => {
    const e = env.envelope('SAVE_LISTING', ACC_B, savePayload(ACC_B));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('VERIFIED');
    const id = String(out.result?.['saved_listing_id']);
    expect(savedBy(p1(), USER_B.id).has(id)).toBe(true);
    expect(pressesOf(USER_B).map((x) => x.control)).toEqual(['Save']);
    expect(trapPresses()).toEqual([]);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // JOIN_GROUP
  // ---------------------------------------------------------------------------------------------------------------

  it('6. JOIN_GROUP on an open group presses Join group once and ends JOINED', async () => {
    const before = p1().presses.length;
    const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'opengroup')));
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['join_state']).toBe('JOINED');
    expect(joinedBy(p1(), USER_A.id).get('opengroup')).toBe('member');
    expect(p1().presses.slice(before).map((x) => x.control)).toEqual(['Join group']);
  });

  it('7. JOIN_GROUP where the account is already a member presses nothing: JOINED, already done', async () => {
    const before = p1().presses.length;
    const posts = p1().joinPosts;
    const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'membergroup')));
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['join_state']).toBe('JOINED');
    expect(out.result?.['already_done']).toBe(true);
    expect(p1().presses.length).toBe(before);
    expect(p1().joinPosts).toBe(posts);
  });

  it('8. JOIN_GROUP on a group that needs approval ends REQUESTED; a second job presses nothing', async () => {
    const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'approvalgroup')));
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['join_state']).toBe('REQUESTED');
    expect(joinedBy(p1(), USER_A.id).get('approvalgroup')).toBe('requested');
    const before = p1().presses.length;
    const again = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'approvalgroup')));
    expect(again.outcome, why(again)).toBe('VERIFIED');
    expect(again.result?.['join_state']).toBe('REQUESTED');
    expect(again.result?.['already_done']).toBe(true);
    expect(p1().presses.length).toBe(before);
  });

  it('9. JOIN_GROUP with membership questions or group rules closes the dialog unanswered: NEEDS_PERSON, never Submit', async () => {
    for (const key of ['questionsgroup', 'rulesgroup']) {
      const before = p1().presses.length;
      const posts = p1().joinPosts;
      const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, key)));
      expect(out.outcome, `${key} ${why(out)}`).toBe('VERIFIED');
      expect(out.result?.['join_state']).toBe('NEEDS_PERSON');
      expect(p1().presses.slice(before).map((x) => x.control)).toEqual(['Join group', 'Close']);
      expect(joinedBy(p1(), USER_A.id).has(key)).toBe(false);
      expect(p1().joinPosts).toBe(posts);
    }
    expect(trapPresses()).toEqual([]);
  });

  it('10. JOIN_GROUP on a missing or removed group presses nothing: NOT_AVAILABLE', async () => {
    const before = p1().presses.length;
    for (const key of ['gonegroup', 'nosuchgroup']) {
      const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, key)));
      expect(out.outcome, `${key} ${why(out)}`).toBe('VERIFIED');
      expect(out.result?.['join_state']).toBe('NOT_AVAILABLE');
    }
    expect(p1().presses.length).toBe(before);
  });

  it('11. a join whose request is cut ends UNKNOWN; VERIFY_OPERATION reads without pressing, and finds the join once it is there', async () => {
    const posts = p1().joinPosts;
    const e = env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'cutgroup'));
    p1().joinMode = 'cut';
    let out: Outcome;
    try {
      out = await run(e);
    } finally {
      p1().joinMode = 'ok';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    expect(p1().joinPosts).toBe(posts + 1);
    const presses = p1().presses.length;

    const v1 = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v1.outcome, why(v1)).toBe('VERIFIED');
    expect(v1.result?.['present']).toBe(false);
    expect(v1.result?.['absence_definitive']).toBe(false);

    joinedBy(p1(), USER_A.id).set('cutgroup', 'member');
    const v2 = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v2.outcome, why(v2)).toBe('VERIFIED');
    expect(v2.result?.['present']).toBe(true);
    expect(v2.result?.['matches']).toBe(true);
    expect(v2.result?.['target_result']).toEqual({ join_state: 'JOINED' });
    expect(p1().joinPosts).toBe(posts + 1);
    expect(p1().presses.length).toBe(presses);
  });

  it('12. JOIN_GROUP on the extension adapter: JOINED, and a cut join reconciles without a press', async () => {
    const ok = await run(env.envelope('JOIN_GROUP', ACC_B, joinPayload(ACC_B, 'extgroup')));
    expect(ok.outcome, why(ok)).toBe('VERIFIED');
    expect(ok.result?.['join_state']).toBe('JOINED');
    expect(joinedBy(p1(), USER_B.id).get('extgroup')).toBe('member');

    const posts = p1().joinPosts;
    const e = env.envelope('JOIN_GROUP', ACC_B, joinPayload(ACC_B, 'extcutgroup'));
    p1().joinMode = 'cut';
    let out: Outcome;
    try {
      out = await run(e);
    } finally {
      p1().joinMode = 'ok';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    const presses = p1().presses.length;
    const v = await run(env.envelope('VERIFY_OPERATION', ACC_B, verifyPayload(ACC_B, e)));
    expect(v.outcome, why(v)).toBe('VERIFIED');
    expect(v.result?.['present']).toBe(false);
    expect(p1().joinPosts).toBe(posts + 1);
    expect(p1().presses.length).toBe(presses);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Account health (M10): checkpoint, restriction, identity hold
  // ---------------------------------------------------------------------------------------------------------------

  it('13. a security check on the way stops the job at once: ACCOUNT_NOT_READY CHALLENGED, nothing pressed, nothing sent', async () => {
    const before = p1().presses.length;
    const posts = p1().joinPosts;
    const e = env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'checkgroup'));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('ACCOUNT_NOT_READY');
    expect(out.session_state).toBe('CHALLENGED');
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    expect(p1().presses.length).toBe(before);
    expect(p1().joinPosts).toBe(posts);
  });

  it('14. a restriction notice stops the job before any press: FAILED_NOT_SENT FACEBOOK_ACCOUNT_RESTRICTED', async () => {
    const before = p1().presses.length;
    const e = env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'limitgroup'));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.reason).toBe('PRECONDITION_FAILED');
    expect(JSON.stringify(out.result)).toContain('FACEBOOK_ACCOUNT_RESTRICTED');
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    expect(p1().presses.length).toBe(before);
  });

  it('15. Facebook\'s identity hold stops a save at once and holds the account (store-ui): the next session check is CHALLENGED until it clears', async () => {
    expect(PHASE1_IDENTITY_PHRASE).toBe(IDENTITY_HOLD_PHRASE);
    const before = p1().presses.length;
    const posts = p1().savePosts;
    p1().identityHold.add(USER_A.id);
    try {
      const out = await run(env.envelope('SAVE_LISTING', ACC_A, savePayload(ACC_A, { n: 15 })));
      expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('ACCOUNT_NOT_READY');
      expect(out.session_state).toBe('CHALLENGED');
      // Held: the next job stops at the session check.
      const next = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'membergroup')));
      expect(next.outcome, why(next)).toBe('FAILED_NOT_SENT');
      expect(next.reason).toBe('ACCOUNT_NOT_READY');
      expect(next.session_state).toBe('CHALLENGED');
    } finally {
      p1().identityHold.delete(USER_A.id);
    }
    expect(p1().presses.length).toBe(before);
    expect(p1().savePosts).toBe(posts);
    // Cleared on Facebook: the account works again.
    const after = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'membergroup')));
    expect(after.outcome, why(after)).toBe('VERIFIED');
  });

  it('16. a person sent to a security check mid-session (every page) stops a save at once: ACCOUNT_NOT_READY CHALLENGED', async () => {
    // The fake's session holds this same person object, so the flag takes effect on the next page.
    const user = USER_B as { checkpoint?: boolean };
    const posts = p1().savePosts;
    user.checkpoint = true;
    try {
      const out = await run(env.envelope('SAVE_LISTING', ACC_B, savePayload(ACC_B, { n: 16 })));
      expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('ACCOUNT_NOT_READY');
      expect(out.session_state).toBe('CHALLENGED');
    } finally {
      user.checkpoint = false;
    }
    expect(p1().savePosts).toBe(posts);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Refusals
  // ---------------------------------------------------------------------------------------------------------------

  it('17. testmarket accounts are refused with a final error before any page: UNSUPPORTED_JOB PHASE1_FACEBOOK_ONLY', async () => {
    const before = p1().presses.length;
    for (const [kind, payload] of [
      ['SAVE_LISTING', { ...savePayload(ACC_A), account: target(ACC_A, 'testmarket') }],
      ['JOIN_GROUP', { ...joinPayload(ACC_A, 'opengroup'), account: target(ACC_A, 'testmarket') }],
    ] as const) {
      const e = env.envelope(kind, ACC_A, payload);
      const out = await run(e);
      expect(out.outcome, `${kind} ${why(out)}`).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('UNSUPPORTED_JOB');
      expect(out.result?.['error']).toBe('PHASE1_FACEBOOK_ONLY');
      expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    }
    const tv = await run(env.envelope('VERIFY_OPERATION', ACC_A, { account: target(ACC_A, 'testmarket'), target_job_id: 'job_x', target_kind: 'JOIN_GROUP', target_payload: joinPayload(ACC_A, 'opengroup') }));
    expect(tv.outcome, why(tv)).toBe('FAILED_NOT_SENT');
    expect(tv.reason).toBe('UNSUPPORTED_JOB');
    expect(p1().presses.length).toBe(before);
  });

  it('18. an account off the pilot list is refused before any press, and a group address that is not Facebook\'s is refused', async () => {
    const before = p1().presses.length;
    const off = await run(env.envelope('JOIN_GROUP', ACC_C, joinPayload(ACC_C, 'opengroup')));
    expect(off.outcome, why(off)).toBe('FAILED_NOT_SENT');
    expect(off.reason).toBe('PRECONDITION_FAILED');
    const bad = await run(env.envelope('JOIN_GROUP', ACC_A, { ...joinPayload(ACC_A, 'opengroup'), group_url: 'https://evil.example/groups/opengroup' }));
    expect(bad.outcome, why(bad)).toBe('FAILED_NOT_SENT');
    expect(bad.reason).toBe('PRECONDITION_FAILED');
    expect(p1().presses.length).toBe(before);
    expect(joinedBy(p1(), USER_C.id).size).toBe(0);
  });

  it('19. from-cloud mode keeps its rule: a Phase 1 job without the cloud\'s facebook_posting flag is refused before any page', async () => {
    const resolver = cloudFlagAdapterResolver({ via: 'store-ui', storeUiExtensionId: MARKET_LISTER_STORE_TEST_ID });
    const saved = deps.adapterFor;
    const before = p1().presses.length;
    deps.adapterFor = resolver;
    try {
      const out = await run(env.envelope('JOIN_GROUP', ACC_A, joinPayload(ACC_A, 'opengroup')));
      expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('PRECONDITION_FAILED');
      const flagged = resolver('facebook_marketplace', { account_id: ACC_A, facebook_posting: true }) as MarketplaceAdapter;
      expect(typeof flagged.joinGroup).toBe('function');
      expect(typeof flagged.saveListing).toBe('function');
    } finally {
      deps.adapterFor = saved;
    }
    expect(p1().presses.length).toBe(before);
  });

  it('20. the fixture saw no request from outside the fake', () => {
    expect(fake.outsideHits).toEqual([]);
  });
});

// -------------------------------------------------------------------------------------------------------------------
// The allowlist on its own: a page offering Message, Like and Comment next to Save.
// -------------------------------------------------------------------------------------------------------------------

describe('Phase 1 control allowlist', () => {
  it('allows only Save, Join group and Close', () => {
    expect([...PHASE1_ALLOWED_CONTROLS]).toEqual(['Save', 'Join group', 'Close']);
  });

  it('never presses Message, Like, Comment or any other control, and checks the label right before a press', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(
        `<div role="main">${['Message', 'Like', 'Comment', 'Send', 'Share', 'Follow', 'Send offer', 'Save']
          .map((l) => `<div role="button" aria-label="${l}" onclick="window.__p.push('${l}')">${l}</div>`)
          .join('')}<div role="button" class="relabel" aria-label="Message" onclick="window.__p.push('relabel')">x</div></div><script>window.__p=[]</script>`,
      );
      for (const name of ['Message', 'Like', 'Comment', 'Send', 'Share', 'Follow', 'Send offer']) {
        await expect(pressAllowed(page.locator(`[role="button"][aria-label="${name}"]`), name, 1_000)).rejects.toThrow('FACEBOOK_PHASE1_CONTROL_NOT_ALLOWED');
      }
      // An allowed name on a control that is in fact something else is refused too.
      await expect(pressAllowed(page.locator('.relabel'), 'Save', 1_000)).rejects.toThrow('FACEBOOK_PHASE1_CONTROL_NOT_ALLOWED');
      expect(await page.evaluate(() => (window as unknown as { __p: string[] }).__p)).toEqual([]);
      await pressAllowed(page.locator('[role="button"][aria-label="Save"]'), 'Save', 1_000);
      expect(await page.evaluate(() => (window as unknown as { __p: string[] }).__p)).toEqual(['Save']);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('turns a city into the vehicles path, or refuses it', () => {
    expect(vehiclesPath('Austin, TX')).toBe('/marketplace/austin/vehicles');
    expect(vehiclesPath('  San Antonio , Texas')).toBe('/marketplace/sanantonio/vehicles');
    expect(vehiclesPath('')).toBeNull();
    expect(vehiclesPath('../../x')).toBe('/marketplace/x/vehicles');
    expect(vehiclesPath('!!!')).toBeNull();
  });
});

// -------------------------------------------------------------------------------------------------------------------
// The capability: reported only by a worker that has this code, beside live view.
// -------------------------------------------------------------------------------------------------------------------

describe('Phase 1 capability in the heartbeat', () => {
  async function heartbeatsOf(opts: { liveView?: boolean; phase1?: boolean }): Promise<Record<string, unknown>[]> {
    const heartbeats: Record<string, unknown>[] = [];
    const deps = {
      client: {
        heartbeat: async (body: Record<string, unknown>) => {
          heartbeats.push(body);
          return { accounts: [], enrollments: [], live_views: [] };
        },
        claim: async () => ({ job: null }),
        complete: async () => ({ state: 'DONE' }),
      },
      journal: { recover: () => [], unreported: () => [], markReported: () => undefined, close: () => undefined },
      browsers: { state: () => 'RUNNING', openContext: () => undefined, close: async () => undefined, closeAll: async () => undefined },
      logger: makeLogger([]),
      runJob: async () => ({ outcome: 'VERIFIED' }),
      runLiveView: async () => 'TEST',
    };
    const runner = new WorkerRunner(deps as never, {
      pollMs: 5,
      heartbeatMs: 20,
      maxConcurrent: 1,
      agentVersion: 't',
      ...(opts.liveView === false ? { liveView: false } : {}),
      ...(opts.phase1 === undefined ? {} : { phase1: opts.phase1 }),
    });
    await runner.start();
    await vi.waitFor(() => {
      if (heartbeats.length < 1) throw new Error('no heartbeat yet');
    });
    await runner.stop(500);
    return heartbeats;
  }

  it('reports phase1_v1 when the worker runs Facebook, next to live view, and not otherwise', async () => {
    const both = await heartbeatsOf({ phase1: true });
    expect(both[0]!['capabilities']).toEqual(['live_view_v1', 'take_control_v1', 'live_view_screen_v1', PHASE1_CAPABILITY]);
    const only = await heartbeatsOf({ liveView: false, phase1: true });
    expect(only[0]!['capabilities']).toEqual([PHASE1_CAPABILITY]);
    const none = await heartbeatsOf({ liveView: false, phase1: false });
    expect(none[0]!['capabilities']).toBeUndefined();
    const unchanged = await heartbeatsOf({});
    expect(unchanged[0]!['capabilities']).toEqual(['live_view_v1', 'take_control_v1', 'live_view_screen_v1']);
    expect(phase1Capable('store-ui')).toBe(true);
    expect(phase1Capable('extension')).toBe(true);
    expect(phase1Capable('off')).toBe(false);
  });
});
