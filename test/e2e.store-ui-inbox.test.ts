import { X509Certificate, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import type { Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, InboxReportSchema, type AccountTarget, type InboxReport, type JobEnvelope, type JobKind, type ListingPackage } from '../src/shared/protocol.js';
import { DEFAULT_INBOX_READ_TIMING } from '../src/worker/adapters/facebook_inbox_read.js';
import { DEFAULT_REPLY_TIMING } from '../src/worker/adapters/facebook_inbox_reply.js';
import { memoryChatMemory } from '../src/worker/adapters/facebook_chat_memory.js';
import { DEFAULT_RETIRE_TIMING, type RetireTarget } from '../src/worker/adapters/facebook_retire.js';
import { createStoreUiFacebookAdapter } from '../src/worker/adapters/store_ui_facebook.js';
import { descriptionSha256, type AccountScreen } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { Journal } from '../src/worker/journal.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { MARKET_LISTER_STORE_TEST_ID, keyedStoreCopy } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { newAccountMarket, type FakeAccountListing, type FakeAccountMarket } from './fixtures/facebook-fake/account-market.js';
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

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified. SIMULATED evidence (task fbw-1).
 *
 * The Store-UI adapter's inbox, reply and retire paths end to end: the worker's own executor (runJob) with the
 * store-ui adapter for a pilot list of TWO accounts, each in its own persistent profile and browser context, each
 * signed in as its own person on the multi-user fake Facebook, each with its own synthetic inbox, threads and selling
 * list (test/fixtures/facebook-fake/account-market.ts). The Store extension keeps listing creation (D35); inbox, reply
 * and retire run on THIS account's worker-controlled page (ctx.page), never through Bridge commands, never on another
 * account's display. Every selector, path and phrase the page modules use is UNVERIFIED against live Facebook.
 *
 * Cases (the same list on both harnesses below):
 *   SYNC_INBOX VERIFIED for each account, each seeing only its own threads, in the shape the cloud's
 *   /v1/device/inbox route validates (InboxReportSchema);
 *   SEND_REPLY VERIFIED by read-back, and a second job for the same reply sends nothing;
 *   the worker's browser stopped (and the worker's journal reopened) between the send and its read-back: UNKNOWN, then
 *   VERIFY_OPERATION finds the reply and the next attempt sends nothing;
 *   RETIRE_LISTING VERIFIED (one confirm, marked sold), and a second job clicks nothing;
 *   a retire whose confirm request is cut: UNKNOWN, one confirm only, the listing still active, no retry;
 *   a logged-out account is paused (FAILED_NOT_SENT ACCOUNT_NOT_READY, LOGGED_OUT) and nothing is sent or clicked,
 *   while the other account keeps working;
 *   an UPDATE_LISTING whose change is only in fields the page does not show (trim, title, photos) is never taken as
 *   already done: FAILED_NOT_SENT, nothing clicked;
 *   a listing whose only evidence of being gone is "not on the selling list" (its item page cannot tell) is never taken
 *   as retired: the retire ends FAILED_NOT_SENT before anything is clicked, and VERIFY_OPERATION does not report it
 *   present.
 *
 * Two harnesses:
 *   HEADED (the acceptance run, Linux CI with Xvfb and passwordless sudo): the PR #135 Store-UI harness: the worker's
 *   BrowserSupervisor on real Xvfb with the kernel profile guard, the vendored Store build loaded in both profiles,
 *   chromium.launchPersistentContext wrapped to append the fake host mapping and certificate pin, every other launch
 *   method refused, and an answer from anywhere but the fake fails the test.
 *   HEADLESS TWIN (runs anywhere, including a developer's Windows machine): the same cases on plain headless persistent
 *   contexts routed to the fake (mapFakeFacebook), with a stand-in screen (these paths never type on a screen). It is
 *   a portable check of the adapter and the fake, NOT the acceptance run.
 * NOT RUN here (owner gate): the G10, live Facebook.
 */

const EXT = MARKET_LISTER_STORE_TEST_ID;
// Plain ids (one underscore): the worker refuses any other account id as a profile folder name (isSafeId, src/shared/ids.ts).
const ACC_A = 'acc_inboxa';
const ACC_B = 'acc_inboxb';
// Synthetic people and passwords: fixture text, never real accounts.
const USER_A: FakeUser = { email: 'inbox.seller.a@example.test', password: 'fixture-pw-inbox-a-71', vanity: 'inbox.seller.a', id: '100000000000071' };
const USER_B: FakeUser = { email: 'inbox.seller.b@example.test', password: 'fixture-pw-inbox-b-72', vanity: 'inbox.seller.b', id: '100000000000072' };

const ITEM_A = '310000000000001';
/** Active, but off the first page of the selling list, and its item page cannot tell its state. */
const ITEM_A2 = '310000000000002';
const ITEM_B1 = '320000000000001';
const ITEM_B2 = '320000000000002';
const THREAD_A = '410000000000001';
const THREAD_B = '420000000000001';

const LISTINGS: Record<string, FakeAccountListing[]> = {
  [ACC_A]: [
    { id: ITEM_A, title: '2019 Toyota Camry SE', make: 'Toyota', model: 'Camry', price: 18500, mileage: 42000, description: 'One owner. VIN 4T1B11HK5KU000071 stock SA71. Fixture listing.', sold: false },
    { id: ITEM_A2, title: '2018 Mazda CX-5 Touring', make: 'Mazda', model: 'CX-5', price: 19900, mileage: 51000, description: 'Two keys. VIN JM3KFBCM5J0000074 stock SA74. Fixture listing.', sold: false, offList: true, itemUnclear: true },
  ],
  [ACC_B]: [
    { id: ITEM_B1, title: '2020 Honda Civic LX', make: 'Honda', model: 'Civic', price: 17900, mileage: 31000, description: 'Clean history. VIN 2HGFC2F69LH000072 stock SB72. Fixture listing.', sold: false },
    { id: ITEM_B2, title: '2017 Ford Escape SE', make: 'Ford', model: 'Escape', price: 12400, mileage: 77000, description: 'Serviced. VIN 1FMCU0GD5HU000073 stock SB73. Fixture listing.', sold: false },
  ],
};
const VEHICLE: Record<string, { vin: string; stock_number: string }> = {
  [ITEM_A]: { vin: '4T1B11HK5KU000071', stock_number: 'SA71' },
  [ITEM_A2]: { vin: 'JM3KFBCM5J0000074', stock_number: 'SA74' },
  [ITEM_B1]: { vin: '2HGFC2F69LH000072', stock_number: 'SB72' },
  [ITEM_B2]: { vin: '1FMCU0GD5HU000073', stock_number: 'SB73' },
};

function marketFor(acc: string): FakeAccountMarket {
  if (acc === ACC_A) {
    return newAccountMarket({
      threads: [{ urlId: THREAD_A, itemId: ITEM_A, buyer: 'Jordan Fixture', title: '2019 Toyota Camry SE', messages: [{ who: 'Jordan Fixture', text: 'Is this still available?', when: '8:31 PM' }] }],
      listings: LISTINGS[ACC_A]!.map((l) => ({ ...l })),
    });
  }
  return newAccountMarket({
    threads: [{ urlId: THREAD_B, itemId: ITEM_B1, buyer: 'Riley Fixture', title: '2020 Honda Civic LX', messages: [{ who: 'Riley Fixture', text: 'What is the lowest price?', when: '9:02 PM' }] }],
    listings: LISTINGS[ACC_B]!.map((l) => ({ ...l })),
  });
}

/** What the vehicle record would give the retire (task fbw-1: RetireListingPayload carries no year, make, model or price). */
function retireTargetFor(acc: string, id: string): RetireTarget | null {
  const l = LISTINGS[acc]?.find((x) => x.id === id);
  const v = VEHICLE[id];
  if (!l || !v) return null;
  return { external_listing_id: id, vin: v.vin, stock_number: v.stock_number, year: Number(l.title.slice(0, 4)), make: l.make, model: l.model, price_usd: l.price };
}

interface Outcome {
  outcome: string;
  reason?: string;
  session_state?: string;
  result?: Record<string, unknown>;
}

/** One harness: the browsers the executor runs on, plus the controls a case needs. */
interface Rig {
  fake: FakeFacebook;
  deps: ExecutorDeps;
  journalPath: string;
  inbox: InboxReport[];
  logLines: string[];
  /** The account's browser context (opened if needed). */
  context(acc: string): Promise<BrowserContext>;
  /** Stops the account's browser as a worker restart would. */
  stop(acc: string): Promise<void>;
  /** Final checks of the harness's own guards (no answer from outside the fake). */
  hygiene(): void;
}

function makeEnvelopes(): { envelope(kind: JobKind, acc: string, payload: unknown, o?: { jobId?: string; attempt?: number }): JobEnvelope; leases: Map<string, JobEnvelope['lease']>; publicKeyPem: string } {
  const cloudKey = generateEd25519();
  const config = defaultConfig(cloudKey);
  const leases = new Map<string, JobEnvelope['lease']>();
  let n = 0;
  return {
    leases,
    publicKeyPem: cloudKey.publicKeyPem,
    envelope(kind, acc, payload, o = {}) {
      const jobId = o.jobId ?? `job_inb_${++n}`;
      const attempt = o.attempt ?? 1;
      const hash = sha256Hex(canonicalJson(payload));
      const fields = { job_id: jobId, attempt_no: attempt, device_id: 'dev_a', account_id: acc, operation_id: `op_${jobId}`, payload_hash: hash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
      const lease = signLease(config, fields);
      leases.set(`${jobId}#${attempt}`, lease);
      return { envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind, tenant_id: 'ten_a', dealership_id: 'dlr_a', device_id: 'dev_a', account_id: acc, attempt_no: attempt, payload, payload_hash: hash, lease } as JobEnvelope;
    },
  };
}

const target = (acc: string): AccountTarget => ({ account_id: acc, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: acc === ACC_A ? USER_A.vanity : USER_B.vanity });

function adapterUnderTest() {
  return createStoreUiFacebookAdapter({
    pilotAccountIds: [ACC_A, ACC_B],
    extensionId: EXT,
    dealerOrigins: [DEALER_ORIGIN],
    retireTarget: retireTargetFor,
    // #374: the chat memory in memory, not under data/worker in the checkout.
    chatMemory: () => memoryChatMemory(),
    // Shorter read-backs than production so the cut case ends in seconds; the order of steps is unchanged.
    timing: { inbox: DEFAULT_INBOX_READ_TIMING, reply: { ...DEFAULT_REPLY_TIMING, readBackMs: 8_000 }, retire: { ...DEFAULT_RETIRE_TIMING, readBackMs: 8_000 } },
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
  // vi.waitFor, not expect.poll: this runs from beforeAll.
  await vi.waitFor(
    () => {
      if (!(fake.logins > before)) throw new Error('fake Facebook sign-in not observed');
    },
    { timeout: 30_000, interval: 100 },
  );
  await page.waitForLoadState('domcontentloaded');
}

/** The cases, shared by both harnesses. `rig()` is read inside each test (beforeAll fills it). */
function inboxRetireCases(rig: () => Rig, env: ReturnType<typeof makeEnvelopes>): void {
  let journal: Journal;
  const market = (acc: string) => rig().fake.accounts.get(acc === ACC_A ? USER_A.id : USER_B.id)!;
  const run = (e: JobEnvelope) => runJob(rig().deps, e, performance.now()) as Promise<Outcome>;
  const why = (o: Outcome) => JSON.stringify({ reason: o.reason, result: o.result });
  /** The buyer's message each reply answers, from that account's own sync. */
  const anchor = new Map<string, string>();
  const replyPayload = (acc: string, thread: string, text: string) => ({ account: target(acc), lead_id: `lead_${acc}`, external_thread_id: thread, in_reply_to_external_message_id: anchor.get(acc)!, text });
  const retirePayload = (acc: string, id: string) => ({ account: target(acc), listing_id: `lst_${id}`, external_listing_id: id, ...VEHICLE[id]! });
  const verifyPayload = (acc: string, e: JobEnvelope) => ({ account: target(acc), target_job_id: e.job_id, target_kind: e.kind, target_payload: e.payload });
  const threadA = `fb:${ITEM_A}:${THREAD_A}`;
  const threadB = `fb:${ITEM_B1}:${THREAD_B}`;

  beforeAll(() => {
    journal = rig().deps.journal as Journal;
  });

  it('1. SYNC_INBOX is VERIFIED for each account, and each sees only its own threads, in the shape the cloud accepts', async () => {
    for (const [acc, thread, buyer] of [
      [ACC_A, threadA, 'Jordan Fixture'],
      [ACC_B, threadB, 'Riley Fixture'],
    ] as const) {
      const before = rig().inbox.length;
      const out = await run(env.envelope('SYNC_INBOX', acc, { account: target(acc) }));
      expect(out.outcome, why(out)).toBe('VERIFIED');
      expect(out.result?.['threads']).toBe(1);
      expect(rig().inbox.length).toBe(before + 1);
      const report = rig().inbox.at(-1)!;
      // The exact body /v1/device/inbox validates (src/cloud/api/device-api.ts): the cloud's existing SYNC_INBOX path.
      expect(InboxReportSchema.safeParse(report).success).toBe(true);
      expect(report.account_id).toBe(acc);
      expect(report.threads.map((t) => t.external_thread_id)).toEqual([thread]);
      const t = report.threads[0]!;
      expect(t.buyer_handle).toBe(buyer);
      expect(t.external_listing_id).toBe(thread.split(':')[1]);
      const inbound = t.messages.filter((m) => m.direction === 'IN');
      expect(inbound.length).toBeGreaterThan(0);
      anchor.set(acc, inbound.at(-1)!.external_message_id);
    }
    // Nothing was sent or clicked by a read.
    for (const acc of [ACC_A, ACC_B]) {
      expect(market(acc).sends).toEqual([]);
      expect(market(acc).confirmPosts).toBe(0);
    }
  });

  it('2. SEND_REPLY is VERIFIED by read-back, on this account only; a second job for the same reply sends nothing', async () => {
    const a = market(ACC_A);
    const payload = replyPayload(ACC_A, threadA, 'Yes, it is still available. When would you like to see it?');
    const e = env.envelope('SEND_REPLY', ACC_A, payload);
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(String(out.result?.['external_message_id'] ?? '')).toMatch(/^fb[hm]:/);
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).not.toBeNull();
    expect(a.sends).toEqual([{ urlId: THREAD_A, text: payload.text }]);
    expect(market(ACC_B).sends).toEqual([]);

    const again = await run(env.envelope('SEND_REPLY', ACC_A, payload));
    expect(again.outcome, why(again)).toBe('VERIFIED');
    expect(again.result?.['already_done']).toBe(true);
    expect(a.sends.length).toBe(1);
  });

  it('3. a worker restart between the send and its read-back ends UNKNOWN; VERIFY_OPERATION finds the reply and the next attempt sends nothing', async () => {
    const a = market(ACC_A);
    const before = a.sends.length;
    const payload = replyPayload(ACC_A, threadA, 'I can hold it until Saturday morning.');
    const e = env.envelope('SEND_REPLY', ACC_A, payload);
    a.sendMode = 'hold';
    let out: Outcome;
    try {
      const pending = run(e);
      // The server has the message; the page has not shown it yet. Now the worker stops.
      await expect.poll(() => a.sends.length, { timeout: 90_000, interval: 100 }).toBe(before + 1);
      await rig().stop(ACC_A);
      out = await pending;
    } finally {
      a.releaseHeld();
      a.sendMode = 'deliver';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    expect(['NO_CONFIRMATION_AFTER_SEND', 'NOT_VERIFIED_AFTER_SEND', 'VERIFICATION_FAILED_AFTER_SEND', 'WORKER_ERROR_AFTER_POSSIBLE_SEND']).toContain(out.reason);

    // The restarted worker: its journal reopened from disk still records the attempt as maybe sent and final UNKNOWN.
    journal.close();
    journal = new Journal(rig().journalPath);
    rig().deps.journal = journal;
    const recorded = journal.get(e.job_id, 1);
    expect(recorded?.maybe_sent_at ?? null).not.toBeNull();
    expect(recorded?.outcome).toBe('UNKNOWN');

    // Reconciliation reads, never acts: the reply is there.
    const v = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v.outcome, why(v)).toBe('VERIFIED');
    expect(v.result?.['present']).toBe(true);
    expect(v.result?.['target_job_id']).toBe(e.job_id);
    // The cloud's next attempt of the same operation finds the reply first and sends nothing.
    const retry = await run(env.envelope('SEND_REPLY', ACC_A, payload, { jobId: e.job_id, attempt: 2 }));
    expect(retry.outcome, why(retry)).toBe('VERIFIED');
    expect(retry.result?.['already_done']).toBe(true);
    expect(a.sends.length).toBe(before + 1);
    expect(a.sends.filter((s) => s.text === payload.text)).toHaveLength(1);
  });

  it('4. RETIRE_LISTING is VERIFIED: one confirm, marked sold, on this account only; a second job clicks nothing', async () => {
    const b = market(ACC_B);
    const e = env.envelope('RETIRE_LISTING', ACC_B, retirePayload(ACC_B, ITEM_B1));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['observed_status']).toBe('SOLD');
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).not.toBeNull();
    expect(b.markSold).toEqual([ITEM_B1]);
    expect(b.confirmPosts).toBe(1);
    expect(market(ACC_A).confirmPosts).toBe(0);
    expect(market(ACC_A).listings.every((l) => !l.sold)).toBe(true);

    const again = await run(env.envelope('RETIRE_LISTING', ACC_B, retirePayload(ACC_B, ITEM_B1)));
    expect(again.outcome, why(again)).toBe('VERIFIED');
    expect(again.result?.['already_done']).toBe(true);
    expect(b.confirmPosts).toBe(1);
  });

  it('5. a retire whose confirm is cut ends UNKNOWN: one confirm, the listing still active, no retry; VERIFY_OPERATION reads it as not retired', async () => {
    const b = market(ACC_B);
    const posts = b.confirmPosts;
    const e = env.envelope('RETIRE_LISTING', ACC_B, retirePayload(ACC_B, ITEM_B2));
    b.retireMode = 'cut';
    let out: Outcome;
    try {
      out = await run(e);
    } finally {
      b.retireMode = 'ok';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    expect(['NO_CONFIRMATION_AFTER_SEND', 'NOT_VERIFIED_AFTER_SEND', 'VERIFICATION_FAILED_AFTER_SEND']).toContain(out.reason);
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).not.toBeNull();
    expect(b.confirmPosts).toBe(posts + 1);
    expect(b.listings.find((l) => l.id === ITEM_B2)?.sold).toBe(false);
    expect(b.markSold).toEqual([ITEM_B1]);

    const v = await run(env.envelope('VERIFY_OPERATION', ACC_B, verifyPayload(ACC_B, e)));
    expect(v.outcome, why(v)).toBe('VERIFIED');
    expect(v.result?.['present']).toBe(false);
    expect(b.confirmPosts).toBe(posts + 1);
  });

  it('6. a logged-out account is paused: ACCOUNT_NOT_READY, nothing sent or clicked; the other account keeps working', async () => {
    const b = market(ACC_B);
    const posts = b.confirmPosts;
    await (await rig().context(ACC_B)).clearCookies();
    for (const e of [
      env.envelope('SYNC_INBOX', ACC_B, { account: target(ACC_B) }),
      env.envelope('SEND_REPLY', ACC_B, replyPayload(ACC_B, threadB, 'The price is firm, thank you.')),
      env.envelope('RETIRE_LISTING', ACC_B, retirePayload(ACC_B, ITEM_B2)),
    ]) {
      const out = await run(e);
      expect(out.outcome, `${e.kind} ${why(out)}`).toBe('FAILED_NOT_SENT');
      expect(out.reason).toBe('ACCOUNT_NOT_READY');
      expect(out.session_state).toBe('LOGGED_OUT');
      expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    }
    expect(b.sends).toEqual([]);
    expect(b.confirmPosts).toBe(posts);
    expect(b.listings.find((l) => l.id === ITEM_B2)?.sold).toBe(false);

    const a = await run(env.envelope('SYNC_INBOX', ACC_A, { account: target(ACC_A) }));
    expect(a.outcome, why(a)).toBe('VERIFIED');
    expect(rig().inbox.at(-1)?.account_id).toBe(ACC_A);
  });

  it('7. an UPDATE_LISTING that changes only fields the page does not show is not "already done": FAILED_NOT_SENT, nothing clicked', async () => {
    const a = market(ACC_A);
    const listed = LISTINGS[ACC_A]!.find((l) => l.id === ITEM_A)!;
    const before = { sends: a.sends.length, posts: a.confirmPosts, listing: JSON.stringify(a.listings.find((l) => l.id === ITEM_A)) };
    // Year, make, model, price, mileage and description are what the item page shows, all equal; the update is in
    // the trim, the title and the photos, none of which the page shows.
    const listing: ListingPackage = {
      listing_id: `lst_${ITEM_A}`,
      vehicle_id: 'veh_inbox_a',
      vehicle_version: 2,
      ...VEHICLE[ITEM_A]!,
      year: 2019,
      make: listed.make,
      model: listed.model,
      trim: 'XSE',
      mileage: listed.mileage,
      price_usd: listed.price,
      title: '2019 Toyota Camry XSE',
      description: listed.description,
      expected_description_sha256: descriptionSha256(listed.description),
      photos: [{ photo_id: 'ph_inbox_a_new', sha256: 'a'.repeat(64), content_type: 'image/jpeg' }],
    };
    const e = env.envelope('UPDATE_LISTING', ACC_A, { account: target(ACC_A), listing, external_listing_id: ITEM_A });
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.result?.['already_done']).toBeUndefined();
    expect(out.reason).toBe('PRECONDITION_FAILED');
    // Refused by the adapter before anything on the page (D35: the Store extension has no update path).
    expect(out.result?.['code']).toBe('STORE_UI_UPDATE_NOT_SUPPORTED');
    expect(out.result?.['after_maybe_sent']).toBe(true);
    expect(a.sends.length).toBe(before.sends);
    expect(a.confirmPosts).toBe(before.posts);
    expect(JSON.stringify(a.listings.find((l) => l.id === ITEM_A))).toBe(before.listing);

    // Reconciliation does not report the update as there either.
    const v = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v.outcome, why(v)).toBe('VERIFIED');
    expect(v.result?.['present']).toBe(false);
    expect(v.result?.['matches']).toBe(false);
  });

  it('8. "not on the selling list" alone is not retired: the retire ends FAILED_NOT_SENT before any click; VERIFY_OPERATION does not report it present', async () => {
    const a = market(ACC_A);
    const posts = a.confirmPosts;
    const e = env.envelope('RETIRE_LISTING', ACC_A, retirePayload(ACC_A, ITEM_A2));
    const out = await run(e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.result?.['already_done']).toBeUndefined();
    expect(String(out.result?.['error'] ?? '')).toContain('STORE_UI_LISTING_UNREADABLE:off_list_only');
    // Refused in the precheck: never maybe sent, nothing clicked, the listing still active.
    expect(journal.get(e.job_id, 1)?.maybe_sent_at ?? null).toBeNull();
    expect(a.confirmPosts).toBe(posts);
    expect(a.markSold).toEqual([]);
    expect(a.listings.find((l) => l.id === ITEM_A2)?.sold).toBe(false);

    const v = await run(env.envelope('VERIFY_OPERATION', ACC_A, verifyPayload(ACC_A, e)));
    expect(v.result?.['present'], why(v)).not.toBe(true);
    expect(v.outcome, why(v)).toBe('FAILED_NOT_SENT');
    expect(a.confirmPosts).toBe(posts);
  });

  it('9. no answer came from outside the fake, and no password or licence key reached the worker log', () => {
    rig().hygiene();
    const log = rig().logLines.join('\n');
    expect(log).not.toContain(LICENSE_FIXTURE_KEY);
    for (const u of [USER_A, USER_B]) expect(log).not.toContain(u.password);
    // Every send of the run, counted once: two replies on A, none on B.
    expect(market(ACC_A).sends).toHaveLength(2);
    expect(market(ACC_B).sends).toHaveLength(0);
  });
}

function baseDeps(o: { journal: Journal; browsers: unknown; logger: Logger; inbox: InboxReport[]; env: ReturnType<typeof makeEnvelopes>; root: string }): ExecutorDeps {
  const adapter = adapterUnderTest();
  return {
    identity: { device_id: 'dev_a', cloud_signing_public_key_pem: o.env.publicKeyPem },
    journal: o.journal,
    client: {
      async events() {
        return { accepted: 1 };
      },
      async inbox(report: InboxReport) {
        o.inbox.push(report);
        return { new_messages: report.threads.reduce((n, t) => n + t.messages.length, 0), new_leads: 0, reply_jobs: [] };
      },
      async beginSend(job: string, attempt: number) {
        return { lease: o.env.leases.get(`${job}#${attempt}`)! };
      },
    },
    browsers: o.browsers,
    photos: { get: async () => Buffer.alloc(0) },
    logger: o.logger,
    evidenceDir: path.join(o.root, 'ev'),
    leaseMarginMs: 5000,
    adapterFor: () => adapter,
  } as unknown as ExecutorDeps;
}

async function startMarketFake(): Promise<FakeFacebook> {
  const fake = await startFakeFacebook({ users: [USER_A, USER_B], licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
  fake.accounts.set(USER_A.id, marketFor(ACC_A));
  fake.accounts.set(USER_B.id, marketFor(ACC_B));
  return fake;
}

headedDescribe('headed Store-UI inbox, reply and retire (runJob, store-ui adapter, two accounts, real Xvfb, kernel guard; fake-facebook fixture only; live Facebook unverified)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }
  const env = makeEnvelopes();
  let r: Rig | undefined;
  let root = '';
  let locks: ProvisionedLockRoot | undefined;
  let sup: BrowserSupervisor | undefined;
  let display: RecordingDisplay | undefined;
  let fake: FakeFacebook | undefined;
  let savedAttachEnv: string | undefined;
  const spies: { mockRestore(): void }[] = [];
  const identities: BrowserIdentityReport[] = [];
  const foreign: string[] = [];
  const misrouted: string[] = [];
  const launchArgs: string[] = [];

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    savedAttachEnv = process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    // What src/worker/main.ts sets for facebookVia 'store-ui' before the first launch.
    process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-store-inbox-'));
    const spec = keyedStoreCopy(root);
    const runtimeDir = path.join(root, 'run');
    const profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    for (const acc of [ACC_A, ACC_B]) {
      const dir = path.join(profiles, acc);
      mkdirSync(dir, { mode: 0o700 });
      locks.provision(dir);
    }
    const f = await startMarketFake();
    fake = f;
    const spki = createHash('sha256').update(new X509Certificate(f.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

    const guardContext = (c: BrowserContext): void => {
      // A request to another host name gets no answer (host resolver rules); only an ANSWER from a host other than the fake counts as a leak.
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

    const logLines: string[] = [];
    const logger = makeLogger(logLines);
    display = new RecordingDisplay({ runtimeDir });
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
      onIdentity: (rep) => void identities.push(rep),
    });
    sup = s;
    await display.reconcileOrphans();

    for (const [acc, user] of [
      [ACC_A, USER_A],
      [ACC_B, USER_B],
    ] as const) {
      await s.context(acc);
      const report = identities.at(-1)!;
      const lease = display.seen.at(-1)!;
      expect(report.mode).toBe('headed');
      expect(report.headless).toBe(false);
      expect(report.display).toBe(lease.display);
      await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
      await signIn(f, await s.page(acc), user);
    }
    // Two accounts, two displays: an account's page never lands on the other's screen.
    expect(new Set(display.seen.map((l) => l.display)).size).toBe(2);

    const journalPath = path.join(root, 'journal.db');
    const inbox: InboxReport[] = [];
    const journal = new Journal(journalPath);
    r = {
      fake: f,
      deps: baseDeps({ journal, browsers: s, logger, inbox, env, root }),
      journalPath,
      inbox,
      logLines,
      context: (acc) => s.context(acc),
      stop: (acc) => s.close(acc),
      hygiene: () => {
        expect(f.outsideHits).toEqual([]);
        expect(foreign).toEqual([]);
        expect(misrouted).toEqual([]);
        expect(launchArgs).toContain('--no-proxy-server');
        expect(launchArgs.some((a) => a.startsWith('--host-resolver-rules='))).toBe(true);
      },
    };
  }, 180_000);

  afterAll(async () => {
    await sup?.closeAll().catch(() => undefined);
    await display?.reconcileOrphans().catch(() => undefined);
    for (const sp of spies) sp.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
    (r?.deps.journal as Journal | undefined)?.close();
    await fake?.close().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 90_000);

  inboxRetireCases(() => r!, env);
}, undefined);

/**
 * HEADLESS TWIN: the same cases without Xvfb, the kernel guard or the Store extension (none of these paths use them),
 * on plain headless persistent contexts routed to the fake. Portable evidence only; the headed run above is the
 * acceptance run. The stand-in screen is never typed on: inbox, reply and retire act through ctx.page.
 */
describe('headless twin: Store-UI inbox, reply and retire (runJob, two accounts; fake-facebook fixture only; live Facebook unverified)', () => {
  const env = makeEnvelopes();
  let r: Rig | undefined;
  let root = '';
  let fake: FakeFacebook | undefined;
  const contexts = new Map<string, { context: BrowserContext; mapping: FakeFacebookMapping }>();
  const leaks: string[] = [];

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-store-inbox-twin-'));
    const profiles = path.join(root, 'profiles');
    mkdirSync(profiles);
    const f = await startMarketFake();
    fake = f;
    const open = async (acc: string): Promise<BrowserContext> => {
      const have = contexts.get(acc);
      if (have) return have.context;
      const context = await chromium.launchPersistentContext(path.join(profiles, acc), { headless: true, args: fakeLaunchArgs(f), ...FAKE_CONTEXT_OPTIONS });
      contexts.set(acc, { context, mapping: await mapFakeFacebook(context) });
      return context;
    };
    // The executor's view of the supervisor: page, this account's screen, ownership. Nothing else is used.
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
    for (const [acc, user] of [
      [ACC_A, USER_A],
      [ACC_B, USER_B],
    ] as const) {
      await signIn(f, await browsers.page(acc), user);
    }
    const journalPath = path.join(root, 'journal.db');
    const inbox: InboxReport[] = [];
    const logLines: string[] = [];
    r = {
      fake: f,
      deps: baseDeps({ journal: new Journal(journalPath), browsers, logger: makeLogger(logLines), inbox, env, root }),
      journalPath,
      inbox,
      logLines,
      context: open,
      stop: async (acc) => {
        const have = contexts.get(acc);
        contexts.delete(acc);
        if (have) {
          leaks.push(...have.mapping.leaks);
          await have.context.close().catch(() => undefined);
        }
      },
      hygiene: () => {
        expect(f.outsideHits).toEqual([]);
        for (const c of contexts.values()) leaks.push(...c.mapping.leaks);
        expect(leaks).toEqual([]);
      },
    };
  }, 120_000);

  afterAll(async () => {
    for (const c of contexts.values()) await c.context.close().catch(() => undefined);
    (r?.deps.journal as Journal | undefined)?.close();
    await fake?.close().catch(() => undefined);
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  inboxRetireCases(() => r!, env);
});
