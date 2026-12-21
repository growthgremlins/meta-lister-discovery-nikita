import { setTimeout as sleep } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';
import { FACEBOOK_BASE_URL, type ListingPackage } from '../../shared/protocol.js';
import { ActionOutcomeUnknownError } from '../extension/bridge.js';
import { consumeAttemptScope, scopeKind, type AttemptScope } from '../operator/scopes.js';
import {
  DEFAULT_PAGE_READ_TIMING,
  SELLING_PATH,
  cardMatches,
  observeItem,
  readSellingCards,
  type ItemObserved,
  type PageBlockState,
  type PageReadTiming,
} from './facebook_page_read.js';
import {
  AmbiguousListingError,
  PreconditionError,
  REQUIRED_OBSERVED_FIELDS,
  SessionLostError,
  listingIdentified,
  type FoundListing,
  type ListingFields,
} from './types.js';

/**
 * ret-1 (D41): retire one Facebook listing (Mark as sold by default, Delete only by explicit option) on the account's
 * own signed-in page, then read it back. An isolated module: nothing wires it yet (task fbw-1 does), and it imports
 * nothing from the Store-UI adapter, the registry or the executor.
 *
 * Every selector, path and phrase here is UNVERIFIED against live Facebook. They are modelled on the facebook-fake
 * pages (test/fixtures/fb-retire); the live retire is NOT RUN. Results are SIMULATED (testmarket only).
 *
 * Rules:
 *  - Identification happens before any click and fails closed. The exact external id from the create read-back must be
 *    on the seller's list with the vehicle's year, make, model and price (cardMatches), no other card may look like the
 *    vehicle, and the item page must show the same four fields and name the VIN or the stock number (listingIdentified).
 *  - The first click of the flow may itself be the effect, so the attempt's single-use scope is consumed just before it.
 *    From then on every doubt is ActionOutcomeUnknownError: never a second click, never a retry of the action.
 *  - Logged out and checkpoint pages stop with SessionLostError, a restriction notice with PreconditionError
 *    FACEBOOK_ACCOUNT_RESTRICTED, before a click. After a click they are UNKNOWN (FACEBOOK_RETIRE_SESSION_<STATE>); the
 *    caller pauses the account (M10). Nothing here works around a login, a check or a restriction.
 *  - Errors carry fixed codes only, never page text.
 *
 * What fbw-1 maps (for the executor's RETIRE_LISTING and VERIFY_OPERATION):
 *  - findRetireTarget: the precheck. 'retired' means nothing to do; 'active' means go ahead.
 *  - retireFacebookListing: the act. Errors other than ActionOutcomeUnknownError mean nothing was clicked.
 *  - verifyFacebookRetired: 'absent' (the active listing is gone: sold, deleted or off the list) means the retire took
 *    effect; 'present' means it is still active (Facebook absence is never definitive); 'unknown' settles nothing.
 */

/** What the retire needs. vin and stock_number come from RetireListingPayload; year, make, model and price from the vehicle. */
export interface RetireTarget {
  external_listing_id: string;
  vin: string;
  stock_number: string;
  year: number;
  make: string;
  model: string;
  price_usd: number;
}

export type RetireMode = 'mark_sold' | 'delete';

export interface RetireTiming {
  /** One page load. */
  navMs: number;
  /** A menu or dialog appearing after a click, and the confirm dialog closing. */
  dialogMs: number;
  /** After the confirm: how long fresh reads may look for the sold or gone state. */
  readBackMs: number;
  pollMs: number;
  pageRead: PageReadTiming;
}

export const DEFAULT_RETIRE_TIMING: Readonly<RetireTiming> = Object.freeze({
  navMs: 30_000,
  dialogMs: 10_000,
  readBackMs: 30_000,
  pollMs: 500,
  pageRead: DEFAULT_PAGE_READ_TIMING,
});

export interface RetireOptions {
  /** This attempt's single-use scope; consumed just before the first click. */
  scope: AttemptScope;
  /** Mark as sold unless 'delete' is given explicitly. */
  mode?: RetireMode;
  timing?: Partial<RetireTiming>;
}

export type RetiredStatus = 'SOLD' | 'GONE';

export type RetireResult =
  | { outcome: 'VERIFIED'; external_listing_id: string; observed_status: RetiredStatus | 'OFF_LIST' }
  | { outcome: 'ALREADY_RETIRED'; external_listing_id: string; observed_status: RetiredStatus };

export type RetireTargetState = { state: 'active' } | { state: 'retired'; observed_status: RetiredStatus };

export type RetireVerify =
  | { state: 'absent'; observed_status: RetiredStatus | 'OFF_LIST' }
  | { state: 'present' }
  | { state: 'unknown'; reason: string };

/** A read before any click did not work (page error, list not rendered). Nothing was clicked. */
export class RetireReadError extends Error {}

const LISTING_ID = /^\d{5,30}$/;
const itemPath = (id: string) => `/marketplace/item/${id}/`;

/** UNVERIFIED control names, modelled on the facebook-fake pages. */
const MARK_SOLD = 'Mark as sold';
const AVAILABLE_NAMES = ['Mark as available', 'Mark as in stock'];
const SOLD_LINES = ['Sold'];
const MORE_OPTIONS = 'More options';
const DELETE_ITEM = 'Delete listing';
const DELETE_CONFIRM = 'Delete';

const t = (timing?: Partial<RetireTiming>): RetireTiming => ({ ...DEFAULT_RETIRE_TIMING, ...timing });

function blockedError(state: PageBlockState): Error {
  if (state === 'logged_out') return new SessionLostError('LOGGED_OUT');
  if (state === 'challenged') return new SessionLostError('CHALLENGED');
  return new PreconditionError('FACEBOOK_ACCOUNT_RESTRICTED');
}
const isBlocked = <R extends { state: string }>(r: R): r is Extract<R, { state: PageBlockState }> =>
  r.state === 'logged_out' || r.state === 'challenged' || r.state === 'restricted';

function checkTarget(x: RetireTarget): void {
  const ok =
    typeof x.external_listing_id === 'string' &&
    LISTING_ID.test(x.external_listing_id) &&
    Number.isInteger(x.year) &&
    x.year > 0 &&
    typeof x.make === 'string' &&
    x.make.trim() !== '' &&
    typeof x.model === 'string' &&
    x.model.trim() !== '' &&
    Number.isInteger(x.price_usd) &&
    x.price_usd > 0 &&
    [x.vin, x.stock_number].some((v) => typeof v === 'string' && v.trim() !== '');
  if (!ok) throw new PreconditionError('FACEBOOK_RETIRE_TARGET_INVALID');
}

/** Facebook shows "model trim" in Model and may change letter case (the Store-UI form check compares the same way). */
const modelMatches = (observed: string, model: string) => {
  const o = observed.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  return m !== '' && (o === m || o.startsWith(`${m} `));
};

/** The item page shows this vehicle: the four required fields equal, and listingIdentified on what it showed. */
function itemIdentified(observed: ItemObserved, x: RetireTarget): boolean {
  if (observed.year !== x.year || observed.price_usd !== x.price_usd) return false;
  if (typeof observed.make !== 'string' || observed.make.trim().toLowerCase() !== x.make.trim().toLowerCase()) return false;
  if (typeof observed.model !== 'string' || !modelMatches(observed.model, x.model)) return false;
  const fields: ListingFields = { title: '', year: x.year, make: x.make, model: x.model, trim: '', mileage: 0, price_usd: x.price_usd, vin: '', stock_number: '', description: observed.description ?? '', photo_sha256s: [] };
  const seen: (keyof ListingFields)[] = [...REQUIRED_OBSERVED_FIELDS, ...(observed.description !== undefined ? (['description'] as const) : [])];
  const found: FoundListing = { external_listing_id: x.external_listing_id, external_url: '', status: 'ACTIVE', version: null, fields, observed_fields: seen };
  // listingIdentified reads only the package's vin and stock_number.
  const ids: Pick<ListingPackage, 'vin' | 'stock_number'> = { vin: x.vin ?? '', stock_number: x.stock_number ?? '' };
  return listingIdentified(found, ids as ListingPackage);
}

/** The sold or active state of the item page now open. Plain JavaScript, evaluated as an expression; reads `[role=main]` only. */
const STATE_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim(); };
  var main = document.querySelector('[role="main"]');
  if (!main) return { path: location.pathname, markSold: false, available: false, soldLine: false };
  var names = [];
  var bs = main.querySelectorAll('[role="button"], button');
  for (var i = 0; i < bs.length; i++) names.push(clean(bs[i].getAttribute('aria-label') || bs[i].textContent));
  var soldLine = false;
  var ls = main.querySelectorAll('span[dir="auto"]');
  for (var j = 0; j < ls.length; j++) if (arg.sold.indexOf(clean(ls[j].textContent)) >= 0) soldLine = true;
  var available = false;
  for (var k = 0; k < arg.available.length; k++) if (names.indexOf(arg.available[k]) >= 0) available = true;
  return { path: location.pathname, markSold: names.indexOf(arg.markSold) >= 0, available: available, soldLine: soldLine };
})`;

type ItemState = 'sold' | 'active' | 'unclear';

async function itemState(page: Page, id: string): Promise<ItemState> {
  let raw: unknown;
  try {
    raw = await page.evaluate(`(${STATE_SRC})(${JSON.stringify({ markSold: MARK_SOLD, available: AVAILABLE_NAMES, sold: SOLD_LINES })})`);
  } catch {
    return 'unclear';
  }
  if (typeof raw !== 'object' || raw === null) return 'unclear';
  const r = raw as Record<string, unknown>;
  if (r['path'] !== itemPath(id) && r['path'] !== itemPath(id).slice(0, -1)) return 'unclear';
  const sold = r['available'] === true || r['soldLine'] === true;
  if (sold && r['markSold'] !== true) return 'sold';
  if (!sold && r['markSold'] === true) return 'active';
  return 'unclear';
}

async function goto(page: Page, path: string, timing: RetireTiming): Promise<boolean> {
  try {
    await page.goto(`${FACEBOOK_BASE_URL}${path}`, { waitUntil: 'domcontentloaded', timeout: timing.navMs });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only identification, the retire's precheck. Ends on the item page. Throws SessionLostError, PreconditionError,
 * AmbiguousListingError or RetireReadError; never clicks.
 */
export async function findRetireTarget(page: Page, target: RetireTarget, timingIn?: Partial<RetireTiming>): Promise<RetireTargetState> {
  checkTarget(target);
  const timing = t(timingIn);
  const id = target.external_listing_id;
  if (!(await goto(page, SELLING_PATH, timing))) throw new RetireReadError('FACEBOOK_RETIRE_LIST_UNAVAILABLE:navigation_failed');
  const list = await readSellingCards(page, timing.pageRead);
  if (isBlocked(list)) throw blockedError(list.state);
  if (list.state !== 'ok') throw new RetireReadError(`FACEBOOK_RETIRE_LIST_UNAVAILABLE:${list.reason}`);
  if (list.cards.some((c) => c.id !== id && cardMatches(c, target))) throw new AmbiguousListingError('FACEBOOK_RETIRE_LOOKALIKE_ON_LIST');
  const own = list.cards.find((c) => c.id === id);
  if (own && !cardMatches(own, target)) throw new PreconditionError('FACEBOOK_RETIRE_CARD_MISMATCH');

  if (!(await goto(page, itemPath(id), timing))) throw new RetireReadError('FACEBOOK_RETIRE_ITEM_UNAVAILABLE:navigation_failed');
  const item = await observeItem(page, id, timing.pageRead);
  if (isBlocked(item)) throw blockedError(item.state);
  if (item.state === 'not_found') return { state: 'retired', observed_status: 'GONE' };
  if (item.state !== 'ok') throw new RetireReadError(`FACEBOOK_RETIRE_ITEM_UNAVAILABLE:${item.reason}`);
  const state = await itemState(page, id);
  if (state === 'sold') return { state: 'retired', observed_status: 'SOLD' };
  if (state !== 'active') throw new RetireReadError('FACEBOOK_RETIRE_ITEM_STATE_UNCLEAR');
  if (!itemIdentified(item.observed, target)) throw new PreconditionError('FACEBOOK_RETIRE_LISTING_NOT_IDENTIFIED');
  // Active on its page but not on the list: the list may be paged or out of date. Fail closed.
  if (!own) throw new PreconditionError('FACEBOOK_RETIRE_NOT_ON_SELLING_LIST');
  return { state: 'active' };
}

/**
 * The read for VERIFY_OPERATION (and the retire's read-back): the exact item page first, then the seller's list when
 * the item page cannot tell. Read-only. Throws SessionLostError (logged out, checkpoint) or PreconditionError
 * FACEBOOK_ACCOUNT_RESTRICTED. OFF_LIST rests on the list alone: a paged list makes it weaker evidence (UNVERIFIED).
 */
export async function verifyFacebookRetired(page: Page, target: Pick<RetireTarget, 'external_listing_id'>, timingIn?: Partial<RetireTiming>): Promise<RetireVerify> {
  const id = target.external_listing_id;
  if (typeof id !== 'string' || !LISTING_ID.test(id)) throw new PreconditionError('FACEBOOK_RETIRE_TARGET_INVALID');
  const timing = t(timingIn);
  let itemReason = 'navigation_failed';
  if (await goto(page, itemPath(id), timing)) {
    const item = await observeItem(page, id, timing.pageRead);
    if (isBlocked(item)) throw blockedError(item.state);
    if (item.state === 'not_found') return { state: 'absent', observed_status: 'GONE' };
    if (item.state === 'ok') {
      const state = await itemState(page, id);
      if (state === 'sold') return { state: 'absent', observed_status: 'SOLD' };
      if (state === 'active') return { state: 'present' };
      itemReason = 'item_state_unclear';
    } else itemReason = item.reason;
  }
  if (!(await goto(page, SELLING_PATH, timing))) return { state: 'unknown', reason: itemReason };
  const list = await readSellingCards(page, timing.pageRead);
  if (isBlocked(list)) throw blockedError(list.state);
  // Task str-10: a card without an item link (id null) could be this listing, so only a list of cards that all carry an
  // id can show it off the list.
  if (list.state === 'ok' && list.cards.every((c) => c.id !== null) && !list.cards.some((c) => c.id === id)) {
    return { state: 'absent', observed_status: 'OFF_LIST' };
  }
  return { state: 'unknown', reason: itemReason };
}

/** Exactly one visible match within `ms`, else null. Never clicks. */
async function single(loc: Locator, ms: number, pollMs: number): Promise<Locator | null> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if ((await loc.count()) === 1 && (await loc.first().isVisible())) return loc.first();
    } catch {
      return null;
    }
    if (Date.now() + pollMs > end) return null;
    await sleep(pollMs);
  }
}

const button = (scope: string, name: string) => `${scope} [role="button"][aria-label="${name}"]`;

/**
 * Retire the exact listing: identify (findRetireTarget), choose Mark as sold (or Delete when asked), confirm once, read
 * back. Before the first click it throws what findRetireTarget throws, or PreconditionError for a missing control or
 * scope; nothing was clicked. After the first click every failure is ActionOutcomeUnknownError: settle it with
 * verifyFacebookRetired, never by pressing again.
 */
export async function retireFacebookListing(page: Page, target: RetireTarget, options: RetireOptions): Promise<RetireResult> {
  if (scopeKind(options.scope) !== 'attempt') throw new PreconditionError('FACEBOOK_RETIRE_SCOPE_MISSING');
  const mode: RetireMode = options.mode === 'delete' ? 'delete' : 'mark_sold';
  const timing = t(options.timing);
  const id = target.external_listing_id;
  const found = await findRetireTarget(page, target, timing);
  if (found.state === 'retired') return { outcome: 'ALREADY_RETIRED', external_listing_id: id, observed_status: found.observed_status };

  const first = await single(page.locator(button('[role="main"]', mode === 'delete' ? MORE_OPTIONS : MARK_SOLD)), timing.dialogMs, timing.pollMs);
  if (!first) throw new PreconditionError('FACEBOOK_RETIRE_CONTROL_NOT_FOUND');
  if (!consumeAttemptScope(options.scope)) throw new PreconditionError('FACEBOOK_RETIRE_SCOPE_ALREADY_USED');

  // From here on: one click per control, and every doubt is UNKNOWN.
  const click = async (loc: Locator, code: string) => {
    try {
      await loc.click({ timeout: timing.dialogMs });
    } catch {
      throw new ActionOutcomeUnknownError(code);
    }
  };
  await click(first, 'FACEBOOK_RETIRE_CLICK_FAILED');
  if (mode === 'delete') {
    const item = await single(page.locator('[role="menu"] [role="menuitem"]', { hasText: new RegExp(`^\\s*${DELETE_ITEM}\\s*$`) }), timing.dialogMs, timing.pollMs);
    if (!item) throw new ActionOutcomeUnknownError('FACEBOOK_RETIRE_MENU_NOT_SHOWN');
    await click(item, 'FACEBOOK_RETIRE_CLICK_FAILED');
  }
  const confirm = await single(page.locator(button('[role="dialog"]', mode === 'delete' ? DELETE_CONFIRM : MARK_SOLD)), timing.dialogMs, timing.pollMs);
  if (!confirm) throw new ActionOutcomeUnknownError('FACEBOOK_RETIRE_DIALOG_NOT_SHOWN');
  await click(confirm, 'FACEBOOK_RETIRE_CONFIRM_FAILED');

  // Let the page finish its own request before a fresh load could cut it: wait for the dialog to close (best effort).
  const closeBy = Date.now() + timing.dialogMs;
  while (Date.now() < closeBy) {
    try {
      if (page.isClosed() || (await page.locator('[role="dialog"]').count()) === 0) break;
    } catch {
      break;
    }
    await sleep(timing.pollMs);
  }

  // Fresh reads only, until the deadline; a read may repeat, the action never does.
  const end = Date.now() + timing.readBackMs;
  let last: RetireVerify = { state: 'unknown', reason: 'not_read' };
  for (;;) {
    try {
      last = await verifyFacebookRetired(page, target, timing);
    } catch (err) {
      if (err instanceof SessionLostError) throw new ActionOutcomeUnknownError(`FACEBOOK_RETIRE_SESSION_${err.state}`);
      if (err instanceof PreconditionError && err.message === 'FACEBOOK_ACCOUNT_RESTRICTED') throw new ActionOutcomeUnknownError('FACEBOOK_RETIRE_SESSION_RESTRICTED');
      last = { state: 'unknown', reason: 'read_failed' };
    }
    if (last.state === 'absent') return { outcome: 'VERIFIED', external_listing_id: id, observed_status: last.observed_status };
    if (Date.now() + timing.pollMs > end) break;
    await sleep(timing.pollMs);
  }
  throw new ActionOutcomeUnknownError(last.state === 'present' ? 'FACEBOOK_RETIRE_STILL_ACTIVE' : 'FACEBOOK_RETIRE_READBACK_UNCLEAR');
}
