// ret-1: the worker-driven Facebook retire (mark sold, or delete by explicit option) with read-back, and its verify
// function for VERIFY_OPERATION. Headless Chromium against the routed fixture pages of test/fixtures/fb-retire (every
// request is fulfilled here, nothing reaches the network). SIMULATED evidence only: every Facebook selector, path and
// phrase stays UNVERIFIED against live Facebook, and the live retire is NOT RUN.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { ActionOutcomeUnknownError } from '../src/worker/extension/bridge.js';
import { consumeAttemptScope, createAttemptScope, createInspectionScope, type AttemptScope } from '../src/worker/operator/scopes.js';
import { AmbiguousListingError, PreconditionError, SessionLostError } from '../src/worker/adapters/types.js';
import { findRetireTarget, retireFacebookListing, verifyFacebookRetired, type RetireTarget } from '../src/worker/adapters/facebook_retire.js';

const FB = 'https://www.facebook.com';
const SELLING = '/marketplace/you/selling';
const ID = '1000000000001';
const LOOKALIKE = '1000000000002';
const ITEM = `/marketplace/item/${ID}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, 'fixtures', 'fb-retire');
const fixture = (name: string) => readFileSync(join(DIR, name), 'utf8');

const TARGET: RetireTarget = { external_listing_id: ID, vin: '1HGCV1F30MA000001', stock_number: 'A1001', year: 2021, make: 'Honda', model: 'Accord', price_usd: 15000 };
const TIMING = { navMs: 5_000, dialogMs: 1_500, readBackMs: 1_500, pollMs: 50, pageRead: { capMs: 600, pollMs: 50 } };

interface World {
  /** The fixture served for each path; a path not here is a 404. */
  pages: Record<string, string>;
  clicks: string[];
  effects: string[];
  outside: string[];
}

let browser: Browser;
let context: BrowserContext | undefined;
let page: Page;
let world: World;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
});
afterEach(async () => {
  await context?.close();
  context = undefined;
});

/** A routed browser whose Facebook pages are fixtures. A sold or deleted effect changes what the next load serves. */
async function open(pages: Record<string, string>): Promise<void> {
  world = { pages: { ...pages }, clicks: [], effects: [], outside: [] };
  context = await browser.newContext();
  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin !== FB) {
      world.outside.push(u.origin);
      return route.abort();
    }
    if (u.pathname === '/__fake/click') {
      world.clicks.push(req.postData() ?? '');
      return route.fulfill({ status: 204 });
    }
    if (u.pathname === '/__fake/effect') {
      const e = req.postData() ?? '';
      world.effects.push(e);
      world.pages[ITEM] = e === 'sold' ? 'item-sold.html' : 'item-gone.html';
      world.pages[SELLING] = 'selling-0.html';
      return route.fulfill({ status: 204 });
    }
    if (u.pathname === '/__fake/cut') return route.abort('connectionreset');
    const name = world.pages[u.pathname];
    if (name === undefined) return route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><h1>Not found</h1>' });
    return route.fulfill({ status: 200, contentType: 'text/html', body: fixture(name) });
  });
  page = await context.newPage();
}

const scope = (): AttemptScope => createAttemptScope('job_ret1', 1);
const settle = () => new Promise((r) => setTimeout(r, 300));

async function rejects(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a rejection');
}

describe('retireFacebookListing: the exact listing', () => {
  it('marks the exact-id listing sold with one click and one confirm, then reads it back as sold', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-active.html' });
    const res = await retireFacebookListing(page, TARGET, { scope: scope(), timing: TIMING });
    expect(res).toEqual({ outcome: 'VERIFIED', external_listing_id: ID, observed_status: 'SOLD' });
    await settle();
    expect(world.clicks).toEqual(['mark_sold', 'confirm_sold']);
    expect(world.effects).toEqual(['sold']);
    expect(world.outside).toEqual([]);
  });

  it('deletes only when the delete option is given explicitly, then reads it back as gone', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-active.html' });
    const res = await retireFacebookListing(page, TARGET, { scope: scope(), mode: 'delete', timing: TIMING });
    expect(res).toEqual({ outcome: 'VERIFIED', external_listing_id: ID, observed_status: 'GONE' });
    await settle();
    expect(world.clicks).toEqual(['more', 'delete_listing', 'confirm_delete']);
    expect(world.effects).toEqual(['deleted']);
  });

  it('a listing that already shows sold is reported, with no click and the scope left unused', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-sold.html' });
    const s = scope();
    expect(await retireFacebookListing(page, TARGET, { scope: s, timing: TIMING })).toEqual({ outcome: 'ALREADY_RETIRED', external_listing_id: ID, observed_status: 'SOLD' });
    await settle();
    expect(world.clicks).toEqual([]);
    expect(consumeAttemptScope(s)).toBe(true);
  });

  it('a listing gone from its item page and the list is already retired, with no click', async () => {
    await open({ [SELLING]: 'selling-0.html', [ITEM]: 'item-gone.html' });
    expect(await retireFacebookListing(page, TARGET, { scope: scope(), timing: TIMING })).toEqual({ outcome: 'ALREADY_RETIRED', external_listing_id: ID, observed_status: 'GONE' });
    await settle();
    expect(world.clicks).toEqual([]);
  });
});

describe('retireFacebookListing: refused before any click', () => {
  const refused = async (pages: Record<string, string>, kind: new (...a: never[]) => Error, message: RegExp) => {
    await open(pages);
    const s = scope();
    const err = await rejects(retireFacebookListing(page, TARGET, { scope: s, timing: TIMING }));
    expect(err).toBeInstanceOf(kind);
    expect(err.message).toMatch(message);
    await settle();
    expect(world.clicks).toEqual([]);
    expect(world.effects).toEqual([]);
    expect(consumeAttemptScope(s)).toBe(true);
  };

  it('two look-alike cards (same year, make, model and price) on the list', () =>
    refused({ [SELLING]: 'selling-2.html', [ITEM]: 'item-active.html', [`/marketplace/item/${LOOKALIKE}/`]: 'item-active.html' }, AmbiguousListingError, /LOOKALIKE/));

  it('a look-alike card while the exact id is not on the list: the look-alike is never opened or clicked', () =>
    refused({ [SELLING]: 'selling-lookalike-only.html', [ITEM]: 'item-active.html' }, AmbiguousListingError, /LOOKALIKE/));

  it('the exact id with a different price on the list', () => refused({ [SELLING]: 'selling-wrong-price.html', [ITEM]: 'item-active.html' }, PreconditionError, /FACEBOOK_RETIRE_CARD_MISMATCH/));

  it('an item page that names neither the VIN nor the stock number (listingIdentified)', () =>
    refused({ [SELLING]: 'selling-1.html', [ITEM]: 'item-unidentified.html' }, PreconditionError, /FACEBOOK_RETIRE_LISTING_NOT_IDENTIFIED/));

  it('an active item page whose card is not on the list', () => refused({ [SELLING]: 'selling-0.html', [ITEM]: 'item-active.html' }, PreconditionError, /FACEBOOK_RETIRE_NOT_ON_SELLING_LIST/));

  it('a list that does not render', () => refused({ [SELLING]: 'selling-loading.html', [ITEM]: 'item-active.html' }, Error, /FACEBOOK_RETIRE_LIST_UNAVAILABLE/));

  it('a logged-out session stops with a session error', async () => {
    await refused({ [SELLING]: 'login.html' }, SessionLostError, /LOGGED_OUT/);
    const err = await rejects(retireFacebookListing(page, TARGET, { scope: scope(), timing: TIMING }));
    expect((err as SessionLostError).state).toBe('LOGGED_OUT');
  });

  it('a checkpoint stops with a session error', async () => {
    await refused({ [SELLING]: 'selling-to-checkpoint.html', '/checkpoint/1501/': 'checkpoint.html' }, SessionLostError, /CHALLENGED/);
  });

  it('a restriction notice stops as restricted', () => refused({ [SELLING]: 'selling-restricted.html', [ITEM]: 'item-active.html' }, PreconditionError, /FACEBOOK_ACCOUNT_RESTRICTED/));

  it('a used scope, a non-attempt scope or a bad target', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-active.html' });
    const used = scope();
    consumeAttemptScope(used);
    expect((await rejects(retireFacebookListing(page, TARGET, { scope: used, timing: TIMING }))).message).toMatch(/SCOPE_ALREADY_USED/);
    const wrong = createInspectionScope() as unknown as AttemptScope;
    expect((await rejects(retireFacebookListing(page, TARGET, { scope: wrong, timing: TIMING }))).message).toMatch(/SCOPE_MISSING/);
    for (const bad of [{ external_listing_id: '12' }, { vin: '', stock_number: ' ' }, { price_usd: 0 }, { make: '' }]) {
      const err = await rejects(retireFacebookListing(page, { ...TARGET, ...bad }, { scope: scope(), timing: TIMING }));
      expect(err).toBeInstanceOf(PreconditionError);
      expect(err.message).toBe('FACEBOOK_RETIRE_TARGET_INVALID');
    }
    await settle();
    expect(world.clicks).toEqual([]);
  });
});

describe('retireFacebookListing: an unclear outcome is UNKNOWN, never a second click', () => {
  it('a page cut mid-confirm ends UNKNOWN; the same scope cannot click again', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-cut.html' });
    // After the cut the pages stop rendering: the read-back cannot tell.
    let cut = true;
    page.on('framenavigated', () => {
      if (cut && world.clicks.includes('confirm_sold')) Object.assign(world.pages, { [ITEM]: 'item-loading.html', [SELLING]: 'selling-loading.html' });
    });
    const s = scope();
    const err = await rejects(retireFacebookListing(page, TARGET, { scope: s, timing: TIMING }));
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('FACEBOOK_RETIRE_READBACK_UNCLEAR');
    cut = false;
    Object.assign(world.pages, { [ITEM]: 'item-active.html', [SELLING]: 'selling-1.html' });
    expect((await rejects(retireFacebookListing(page, TARGET, { scope: s, timing: TIMING }))).message).toMatch(/SCOPE_ALREADY_USED/);
    await settle();
    expect(world.clicks).toEqual(['mark_sold', 'confirm_sold']);
    expect(world.effects).toEqual([]);
  });

  it('a confirm that hangs while the item still shows active ends UNKNOWN with one confirm click', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-hang.html' });
    const err = await rejects(retireFacebookListing(page, TARGET, { scope: scope(), timing: TIMING }));
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('FACEBOOK_RETIRE_STILL_ACTIVE');
    await settle();
    expect(world.clicks).toEqual(['mark_sold', 'confirm_sold']);
  });

  it('a session lost during the read-back is UNKNOWN, never a click', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-hang.html' });
    page.on('framenavigated', () => {
      if (world.clicks.includes('confirm_sold')) Object.assign(world.pages, { [ITEM]: 'login.html', [SELLING]: 'login.html' });
    });
    const err = await rejects(retireFacebookListing(page, TARGET, { scope: scope(), timing: TIMING }));
    expect((err as ActionOutcomeUnknownError).reason).toBe('FACEBOOK_RETIRE_SESSION_LOGGED_OUT');
    await settle();
    expect(world.clicks).toEqual(['mark_sold', 'confirm_sold']);
  });
});

describe('verifyFacebookRetired (VERIFY_OPERATION) and findRetireTarget (precheck)', () => {
  it('absent: the item shows sold, or is gone', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-sold.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'absent', observed_status: 'SOLD' });
    await open({ [SELLING]: 'selling-0.html', [ITEM]: 'item-gone.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'absent', observed_status: 'GONE' });
  });

  it('absent: the item page does not render and the card has left a rendered list', async () => {
    await open({ [SELLING]: 'selling-0.html', [ITEM]: 'item-loading.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'absent', observed_status: 'OFF_LIST' });
  });

  it('present: the item still shows active', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-active.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'present' });
    await settle();
    expect(world.clicks).toEqual([]);
  });

  it('unknown: neither the item page nor the list can tell', async () => {
    await open({ [SELLING]: 'selling-loading.html', [ITEM]: 'item-loading.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'unknown', reason: 'item_not_rendered' });
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-loading.html' });
    expect(await verifyFacebookRetired(page, TARGET, TIMING)).toEqual({ state: 'unknown', reason: 'item_not_rendered' });
  });

  it('logged out, checkpoint and restriction stop the read', async () => {
    await open({ [SELLING]: 'login.html', [ITEM]: 'login.html' });
    expect(await rejects(verifyFacebookRetired(page, TARGET, TIMING))).toBeInstanceOf(SessionLostError);
    await open({ [ITEM]: 'selling-to-checkpoint.html', '/checkpoint/1501/': 'checkpoint.html' });
    const err = await rejects(verifyFacebookRetired(page, TARGET, TIMING));
    expect((err as SessionLostError).state).toBe('CHALLENGED');
    await open({ [SELLING]: 'selling-restricted.html', [ITEM]: 'item-loading.html' });
    expect((await rejects(verifyFacebookRetired(page, TARGET, TIMING))).message).toBe('FACEBOOK_ACCOUNT_RESTRICTED');
  });

  it('findRetireTarget only reads: active, or already retired', async () => {
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-active.html' });
    expect(await findRetireTarget(page, TARGET, TIMING)).toEqual({ state: 'active' });
    await open({ [SELLING]: 'selling-1.html', [ITEM]: 'item-sold.html' });
    expect(await findRetireTarget(page, TARGET, TIMING)).toEqual({ state: 'retired', observed_status: 'SOLD' });
    await settle();
    expect(world.clicks).toEqual([]);
  });
});

describe('isolation', () => {
  it('imports nothing from the Store-UI adapter, the registry or the executor', () => {
    const src = readFileSync(join(HERE, '..', 'src', 'worker', 'adapters', 'facebook_retire.ts'), 'utf8');
    const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const i of imports) expect(i).not.toMatch(/store_ui_facebook|registry|executor|extension_facebook/);
  });
});
