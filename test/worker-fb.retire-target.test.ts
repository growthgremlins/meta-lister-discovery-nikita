import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import type { Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, type AccountTarget, type JobEnvelope, type JobKind, type RetireListingPayload } from '../src/shared/protocol.js';
import { DEFAULT_RETIRE_TIMING } from '../src/worker/adapters/facebook_retire.js';
import { adapterResolver } from '../src/worker/adapters/registry.js';
import { payloadRetireTarget } from '../src/worker/adapters/store_ui_facebook.js';
import type { AccountScreen, AdapterContext, MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { ActionDefiniteFailureError } from '../src/worker/extension/bridge.js';
import { pilotListAdapterResolver } from '../src/worker/facebook_config.js';
import { Journal } from '../src/worker/journal.js';
import { consumeAttemptScope, createAttemptScope } from '../src/worker/operator/scopes.js';
import { MARKET_LISTER_STORE_TEST_ID } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { newAccountMarket, type FakeAccountListing } from './fixtures/facebook-fake/account-market.js';
import { FAKE_CONTEXT_OPTIONS, fakeLaunchArgs, mapFakeFacebook, startFakeFacebook, type FakeFacebook, type FakeFacebookMapping, type FakeUser } from './fixtures/facebook-fake/server.js';

/*
 * LABEL: fake-facebook fixture only; live Facebook unverified. SIMULATED evidence (task lst-3-facebook-retire-path).
 *
 * The worker's production retireTarget resolver (payloadRetireTarget): a RETIRE_LISTING job for a Facebook pilot
 * listing now carries, as an optional field of the versioned envelope, the vehicle the listing was published with
 * (year, make, model, price). The Store-UI adapter built by the worker's own resolvers (adapterResolver for the single
 * pilot setting, pilotListAdapterResolver for the list) checks it against the listing id, the job's account and its
 * own shape before anything is clicked; the page module then checks it against the item page (facebook_retire.ts).
 * A payload without it (the shape the G10's c38c672 worker and today's cloud know) is refused exactly as before.
 *
 * Every Facebook selector, path and phrase is UNVERIFIED against live Facebook. Nothing here talks to Facebook, the
 * G10 or cloudhost: the browser is headless Chromium routed to the controlled fake.
 */

const ACC = 'acc_lst3_pilot';
const EXT = MARKET_LISTER_STORE_TEST_ID;
const SCREEN = { display: ':7', xauthorityPath: '/tmp/x/auth', width: 1280, height: 800 };
const account = (id = ACC): AccountTarget => ({ account_id: id, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: USER.vanity });

// Synthetic person and password: fixture text, never a real account.
const USER: FakeUser = { email: 'lst3.seller@example.test', password: 'fixture-pw-lst3-81', vanity: 'lst3.seller', id: '100000000000081' };

const ITEM_SOLD = '330000000000001';
const ITEM_CUT = '330000000000002';
const ITEM_OTHER = '330000000000003';
const ITEM_OLD = '330000000000004';
const LISTINGS: FakeAccountListing[] = [
  { id: ITEM_SOLD, title: '2019 Toyota Camry SE', make: 'Toyota', model: 'Camry', price: 18500, mileage: 42000, description: 'One owner. VIN 4T1B11HK5KU000081 stock SL81. Fixture listing.', sold: false },
  { id: ITEM_CUT, title: '2020 Honda Civic LX', make: 'Honda', model: 'Civic', price: 17900, mileage: 31000, description: 'Clean. VIN 2HGFC2F69LH000082 stock SL82. Fixture listing.', sold: false },
  { id: ITEM_OTHER, title: '2017 Ford Escape SE', make: 'Ford', model: 'Escape', price: 12400, mileage: 77000, description: 'Serviced. VIN 1FMCU0GD5HU000083 stock SL83. Fixture listing.', sold: false },
  { id: ITEM_OLD, title: '2018 Mazda CX-5 Touring', make: 'Mazda', model: 'CX-5', price: 19900, mileage: 51000, description: 'Two keys. VIN JM3KFBCM5J0000084 stock SL84. Fixture listing.', sold: false },
];
const VEHICLE: Record<string, { vin: string; stock_number: string }> = {
  [ITEM_SOLD]: { vin: '4T1B11HK5KU000081', stock_number: 'SL81' },
  [ITEM_CUT]: { vin: '2HGFC2F69LH000082', stock_number: 'SL82' },
  [ITEM_OTHER]: { vin: '1FMCU0GD5HU000083', stock_number: 'SL83' },
  [ITEM_OLD]: { vin: 'JM3KFBCM5J0000084', stock_number: 'SL84' },
};

/** The payload the cloud sends for a Facebook pilot retire (lst-3): today's fields plus the published vehicle. */
function retirePayload(id: string, over: Partial<RetireListingPayload> = {}): RetireListingPayload {
  const l = LISTINGS.find((x) => x.id === id)!;
  return {
    account: account(),
    listing_id: `lst_${id}`,
    external_listing_id: id,
    ...VEHICLE[id]!,
    vehicle: { year: Number(l.title.slice(0, 4)), make: l.make, model: l.model, price_usd: l.price },
    ...over,
  };
}
/** The payload as today's cloud (and the c38c672 worker) knows it: no vehicle. */
const legacyPayload = (id: string): RetireListingPayload => {
  const { vehicle: _vehicle, ...rest } = retirePayload(id);
  return rest;
};

describe('payloadRetireTarget: the production retire target, from the job payload alone', () => {
  it('builds the target from the payload of this account and listing', () => {
    expect(payloadRetireTarget(ACC, ITEM_SOLD, retirePayload(ITEM_SOLD))).toEqual({
      external_listing_id: ITEM_SOLD,
      vin: '4T1B11HK5KU000081',
      stock_number: 'SL81',
      year: 2019,
      make: 'Toyota',
      model: 'Camry',
      price_usd: 18500,
    });
  });

  it('answers null for a payload without the vehicle (today\'s cloud, the shape the c38c672 worker knows) or without a payload', () => {
    expect(payloadRetireTarget(ACC, ITEM_SOLD, legacyPayload(ITEM_SOLD))).toBeNull();
    expect(payloadRetireTarget(ACC, ITEM_SOLD, undefined)).toBeNull();
  });

  const v = retirePayload(ITEM_SOLD).vehicle!;
  it.each([
    ['another listing id', retirePayload(ITEM_SOLD, { external_listing_id: ITEM_OTHER })],
    ['another account', retirePayload(ITEM_SOLD, { account: account('acc_someone_else') })],
    ['a VIN that is not a VIN', retirePayload(ITEM_SOLD, { vin: 'NOT-A-VIN' })],
    ['a blank stock number', retirePayload(ITEM_SOLD, { stock_number: '  ' })],
    ['a year that is not a whole number', retirePayload(ITEM_SOLD, { vehicle: { ...v, year: 2019.5 } })],
    ['a blank make', retirePayload(ITEM_SOLD, { vehicle: { ...v, make: ' ' } })],
    ['a blank model', retirePayload(ITEM_SOLD, { vehicle: { ...v, model: '' } })],
    ['a price of zero', retirePayload(ITEM_SOLD, { vehicle: { ...v, price_usd: 0 } })],
    ['a price that is not whole dollars', retirePayload(ITEM_SOLD, { vehicle: { ...v, price_usd: 18500.5 } })],
    ['a vehicle that is not an object', { ...retirePayload(ITEM_SOLD), vehicle: 'Toyota' as never }],
  ])('answers null for a payload with %s', (_name, payload) => {
    expect(payloadRetireTarget(ACC, ITEM_SOLD, payload)).toBeNull();
  });
});

/** The Store-UI adapter each production resolver builds. */
const productionAdapters: [string, () => MarketplaceAdapter][] = [
  ['adapterResolver (single pilot setting)', () => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: ACC, storeUiExtensionId: EXT })('facebook_marketplace')],
  ['pilotListAdapterResolver (pilot list)', () => pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: [ACC], storeUiExtensionId: EXT })('facebook_marketplace')],
];

/** A context whose page must never be used: these retires are refused before the adapter opens anything. */
function untouchedCtx(scope: ReturnType<typeof createAttemptScope>): AdapterContext {
  const page = new Proxy({}, { get: (_t, prop) => { throw new Error(`page.${String(prop)} must not be used`); } });
  return { page, account: account(), photoBytes: async () => Buffer.alloc(0), screen: { screen: SCREEN, scope } } as unknown as AdapterContext;
}

async function definiteFailure(p: Promise<unknown>): Promise<ActionDefiniteFailureError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionDefiniteFailureError);
  return err as ActionDefiniteFailureError;
}

describe.each(productionAdapters)('the production Store-UI adapter from %s refuses a missing or mismatched target before any click', (_name, make) => {
  it.each([
    ['no payload (an executor that hands over the listing id alone)', undefined],
    ['a payload without the vehicle (today\'s cloud)', legacyPayload(ITEM_SOLD)],
    ['a payload for another listing', retirePayload(ITEM_OTHER)],
    ['a payload for another account', retirePayload(ITEM_SOLD, { account: account('acc_someone_else') })],
    ['a payload whose vehicle is malformed', retirePayload(ITEM_SOLD, { vehicle: { year: 2019, make: 'Toyota', model: 'Camry', price_usd: -1 } })],
  ])('%s: STORE_UI_RETIRE_TARGET_UNAVAILABLE, the page untouched, the attempt scope unused', async (_case, payload) => {
    const scope = createAttemptScope('job_lst3', 1);
    const adapter = make();
    const err = await definiteFailure(adapter.retireListing(untouchedCtx(scope), ITEM_SOLD, payload));
    expect(err.reason).toBe('STORE_UI_RETIRE_TARGET_UNAVAILABLE');
    expect(consumeAttemptScope(scope)).toBe(true);
  });
});

interface Outcome {
  outcome: string;
  reason?: string;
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
    envelope(kind: JobKind, payload: unknown): JobEnvelope {
      const jobId = `job_lst3_${++n}`;
      const hash = sha256Hex(canonicalJson(payload));
      const fields = { job_id: jobId, attempt_no: 1, device_id: 'dev_a', account_id: ACC, operation_id: `op_${jobId}`, payload_hash: hash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
      const lease = signLease(config, fields);
      leases.set(`${jobId}#1`, lease);
      return { envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind, tenant_id: 'ten_a', dealership_id: 'dlr_a', device_id: 'dev_a', account_id: ACC, attempt_no: 1, payload, payload_hash: hash, lease } as JobEnvelope;
    },
  };
}

const silentLogger: Logger = { log: () => undefined, child: () => silentLogger };

/*
 * HEADLESS TWIN (portable, not an acceptance run): runJob with the Store-UI adapter the worker's own resolvers build,
 * on a headless persistent context signed in to the fake Facebook as one pilot seller. Retire acts through ctx.page;
 * the stand-in screen is never typed on.
 */
describe('headless twin: RETIRE_LISTING through the production resolver (runJob; fake-facebook fixture only; live Facebook unverified)', () => {
  const env = makeEnvelopes();
  let root = '';
  let fake: FakeFacebook | undefined;
  let context: BrowserContext | undefined;
  let mapping: FakeFacebookMapping | undefined;
  let journal: Journal | undefined;
  const deps = (adapter: MarketplaceAdapter): ExecutorDeps =>
    ({
      identity: { device_id: 'dev_a', cloud_signing_public_key_pem: env.publicKeyPem },
      journal,
      client: {
        async events() {
          return { accepted: 1 };
        },
        async beginSend(job: string, attempt: number) {
          return { lease: env.leases.get(`${job}#${attempt}`)! };
        },
      },
      browsers: {
        async page(): Promise<Page> {
          return context!.pages()[0] ?? (await context!.newPage());
        },
        screenFor(): AccountScreen {
          return { display: ':twin-lst3', xauthorityPath: '', width: 1280, height: 800 };
        },
        assertOwnership(): void {},
      },
      photos: { get: async () => Buffer.alloc(0) },
      logger: silentLogger,
      evidenceDir: path.join(root, 'ev'),
      leaseMarginMs: 5000,
      adapterFor: () => adapter,
    }) as unknown as ExecutorDeps;
  /** pilotListAdapterResolver, as main.ts builds it (production timing). */
  const listAdapter = () => pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: [ACC], storeUiExtensionId: EXT })('facebook_marketplace');
  /** adapterResolver with the tests-only shorter read-back, so the cut case ends in seconds; the steps are unchanged. */
  const singleAdapter = () =>
    adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: ACC, storeUiExtensionId: EXT, storeUiTiming: { retire: { ...DEFAULT_RETIRE_TIMING, readBackMs: 6_000 } } })('facebook_marketplace');
  const run = (adapter: MarketplaceAdapter, e: JobEnvelope) => runJob(deps(adapter), e, performance.now()) as Promise<Outcome>;
  const why = (o: Outcome) => JSON.stringify({ reason: o.reason, result: o.result });
  const market = () => fake!.accounts.get(USER.id)!;
  const verifyPayload = (e: JobEnvelope) => ({ account: account(), target_job_id: e.job_id, target_kind: e.kind, target_payload: e.payload });

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-lst3-retire-'));
    mkdirSync(path.join(root, 'profiles'));
    fake = await startFakeFacebook({ users: [USER] });
    fake.accounts.set(USER.id, newAccountMarket({ threads: [], listings: LISTINGS.map((l) => ({ ...l })) }));
    context = await chromium.launchPersistentContext(path.join(root, 'profiles', ACC), { headless: true, args: fakeLaunchArgs(fake), ...FAKE_CONTEXT_OPTIONS });
    mapping = await mapFakeFacebook(context);
    const page = context.pages()[0] ?? (await context.newPage());
    const before = fake.logins;
    await page.goto(`${FACEBOOK_BASE_URL}/login/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#email').fill(USER.email);
    await page.locator('#pass').fill(USER.password);
    await page.locator('#loginbutton').click();
    await vi.waitFor(
      () => {
        if (!(fake!.logins > before)) throw new Error('fake Facebook sign-in not observed');
      },
      { timeout: 30_000, interval: 100 },
    );
    await page.waitForLoadState('domcontentloaded');
    journal = new Journal(path.join(root, 'journal.db'));
  }, 120_000);

  afterAll(async () => {
    await context?.close().catch(() => undefined);
    journal?.close();
    await fake?.close().catch(() => undefined);
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('a payload without the vehicle (today\'s cloud) is refused before any click: FAILED_NOT_SENT, nothing marked sold', async () => {
    const e = env.envelope('RETIRE_LISTING', legacyPayload(ITEM_SOLD));
    const out = await run(listAdapter(), e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(out.result?.['code']).toBe('STORE_UI_RETIRE_TARGET_UNAVAILABLE');
    expect(journal!.get(e.job_id, 1)?.maybe_sent_at ?? null).not.toBeNull();
    expect(market().confirmPosts).toBe(0);
    expect(market().markSold).toEqual([]);
  });

  it('a target that does not match the listing on the page refuses before any click: FAILED_NOT_SENT, no confirm', async () => {
    // The cloud's payload names this listing, but its vehicle (price) is not what the item page shows.
    const p = retirePayload(ITEM_OTHER);
    const e = env.envelope('RETIRE_LISTING', { ...p, vehicle: { ...p.vehicle!, price_usd: p.vehicle!.price_usd + 1000 } });
    const out = await run(listAdapter(), e);
    expect(out.outcome, why(out)).toBe('FAILED_NOT_SENT');
    expect(market().confirmPosts).toBe(0);
    expect(market().markSold).toEqual([]);
    expect(market().listings.find((l) => l.id === ITEM_OTHER)?.sold).toBe(false);
  });

  it('a matching payload is VERIFIED through pilotListAdapterResolver: one confirm, marked sold; a second job clicks nothing', async () => {
    const out = await run(listAdapter(), env.envelope('RETIRE_LISTING', retirePayload(ITEM_SOLD)));
    expect(out.outcome, why(out)).toBe('VERIFIED');
    expect(out.result?.['observed_status']).toBe('SOLD');
    expect(market().markSold).toEqual([ITEM_SOLD]);
    expect(market().confirmPosts).toBe(1);

    const again = await run(listAdapter(), env.envelope('RETIRE_LISTING', retirePayload(ITEM_SOLD)));
    expect(again.outcome, why(again)).toBe('VERIFIED');
    expect(again.result?.['already_done']).toBe(true);
    expect(market().confirmPosts).toBe(1);
  });

  it('a retire whose confirm is cut ends UNKNOWN and is never retried blindly: the same attempt clicks nothing; only VERIFY_OPERATION settles it', async () => {
    const posts = market().confirmPosts;
    const e = env.envelope('RETIRE_LISTING', retirePayload(ITEM_CUT));
    market().retireMode = 'cut';
    let out: Outcome;
    try {
      out = await run(singleAdapter(), e);
    } finally {
      market().retireMode = 'ok';
    }
    expect(out.outcome, why(out)).toBe('UNKNOWN');
    expect(market().confirmPosts).toBe(posts + 1);

    // The worker restarts the same attempt: the journal says it may have been sent, so nothing is clicked again.
    const replay = await run(singleAdapter(), e);
    expect(replay.outcome, why(replay)).not.toBe('VERIFIED');
    expect(market().confirmPosts).toBe(posts + 1);

    // Only a read settles it, and the read clicks nothing.
    const v = await run(singleAdapter(), env.envelope('VERIFY_OPERATION', verifyPayload(e)));
    expect(v.outcome, why(v)).toBe('VERIFIED');
    expect(v.result?.['present']).toBe(false);
    expect(market().confirmPosts).toBe(posts + 1);
    expect(market().listings.find((l) => l.id === ITEM_CUT)?.sold).toBe(false);
  });

  it('no answer came from outside the fake', () => {
    expect(fake!.outsideHits).toEqual([]);
    expect(mapping!.leaks).toEqual([]);
  });
});
