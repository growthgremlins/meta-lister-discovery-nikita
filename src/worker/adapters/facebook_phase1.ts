import { setTimeout as sleep } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';
import { FACEBOOK_BASE_URL, type JoinGroupState } from '../../shared/protocol.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError } from '../extension/bridge.js';
import { consumeAttemptScope, scopeKind, type AttemptScope } from '../operator/scopes.js';
import { SELLING_PATH, ownProfilePath, pageBlockState, type PageBlockState } from './facebook_page_read.js';
import { PreconditionError, SessionLostError } from './types.js';

/**
 * D49 Phase 1 on plain Facebook pages (task wkr-phase1-saves-groups-operator): save one Marketplace vehicle listing and
 * join one group, in the account's own signed-in browser, the way facebook_retire, page_read and the store-ui operator
 * drive pages: Playwright reads and one Playwright click per job, no typing, no new technique.
 *
 * The press allowlist is the core safety rule here: only Save, Join group and Close (a join dialog's close control) are
 * ever pressed, each through pressAllowed, which checks the control's own label right before the click. Message, Send,
 * Like, Comment, Share, Follow, offers and a dialog's Submit are never pressed, and nothing is ever typed.
 *
 * Errors: before the press, PreconditionError (refused) or SessionLostError (login, checkpoint or identity hold, M10:
 * the job stops at once); a restriction notice is PreconditionError('FACEBOOK_ACCOUNT_RESTRICTED'). Once the press may
 * have happened, every failure is ActionOutcomeUnknownError: the executor reconciles by reading, never by pressing again.
 * Nothing here logs, screenshots or throws page text; only ids and codes leave this module.
 *
 * Every path, label and phrase here is UNVERIFIED against live Facebook (checked only against the facebook-fake).
 */

export interface Phase1Timing {
  /** One page load. */
  navMs: number;
  /** The longest a page may take to show the state a step waits for. */
  uiMs: number;
  /** The longest the read-back after a press may take (reloads included). */
  readBackMs: number;
  pollMs: number;
  /** The most item pages one SAVE_LISTING opens looking for a listing to save. */
  maxCandidates: number;
}

export const DEFAULT_PHASE1_TIMING: Readonly<Phase1Timing> = Object.freeze({ navMs: 30_000, uiMs: 10_000, readBackMs: 20_000, pollMs: 500, maxCandidates: 12 });

/** The only controls Phase 1 ever presses (by their aria-label). */
export const PHASE1_ALLOWED_CONTROLS = ['Save', 'Join group', 'Close'] as const;
export type Phase1Control = (typeof PHASE1_ALLOWED_CONTROLS)[number];

/** Facebook's identity hold, as the store-ui adapter reads it (IDENTITY_HOLD_PHRASE there; kept equal by a test). */
export const PHASE1_IDENTITY_PHRASE = 'Confirm your identity to publish';

/** The account's selling page shows Facebook's identity hold: a challenge, the M10 identity-hold path. */
export class Phase1IdentityError extends SessionLostError {
  readonly code = 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED';
  constructor() {
    super('CHALLENGED');
    this.name = 'Phase1IdentityError';
  }
}

const NOT_ALLOWED = 'FACEBOOK_PHASE1_CONTROL_NOT_ALLOWED';

/**
 * Presses `loc` only when `name` is on the allowlist, `loc` matches exactly one element and that element's aria-label
 * is exactly `name` at this moment. Anything else throws PreconditionError(FACEBOOK_PHASE1_CONTROL_NOT_ALLOWED) and
 * presses nothing.
 */
export async function pressAllowed(loc: Locator, name: string, timeoutMs: number): Promise<void> {
  if (!(PHASE1_ALLOWED_CONTROLS as readonly string[]).includes(name)) throw new PreconditionError(NOT_ALLOWED);
  if ((await loc.count()) !== 1) throw new PreconditionError(NOT_ALLOWED);
  const label = await loc.getAttribute('aria-label', { timeout: timeoutMs }).catch(() => null);
  if (label !== name) throw new PreconditionError(NOT_ALLOWED);
  await loc.click({ timeout: timeoutMs });
}

/** The Marketplace vehicles path for a payload location ("Austin, TX" -> /marketplace/austin/vehicles), or null. */
export function vehiclesPath(location: string): string | null {
  const city = (location.split(',')[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!city || city.length > 60) return null;
  return `/marketplace/${city}/vehicles`;
}

const timingOf = (t?: Partial<Phase1Timing>): Phase1Timing => ({ ...DEFAULT_PHASE1_TIMING, ...t });

async function goto(page: Page, path: string, timing: Phase1Timing): Promise<boolean> {
  try {
    await page.goto(`${FACEBOOK_BASE_URL}${path}`, { waitUntil: 'domcontentloaded', timeout: timing.navMs });
    return true;
  } catch {
    return false;
  }
}

function blockedError(state: PageBlockState): Error {
  if (state === 'logged_out') return new SessionLostError('LOGGED_OUT');
  if (state === 'challenged') return new SessionLostError('CHALLENGED');
  return new PreconditionError('FACEBOOK_ACCOUNT_RESTRICTED');
}

/** Throws when Facebook put a login, checkpoint or restriction page in front of the one asked for. */
async function throwIfBlocked(page: Page): Promise<void> {
  const state = await pageBlockState(page);
  if (state) throw blockedError(state);
}

async function evalSafe(page: Page, src: string, arg: unknown): Promise<unknown> {
  try {
    return await page.evaluate(`(${src})(${JSON.stringify(arg)})`);
  } catch {
    return undefined;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: Record<string, unknown>, k: string): number => (typeof v[k] === 'number' ? (v[k] as number) : -1);

// ---------------------------------------------------------------------------------------------------------------------
// SAVE_LISTING
// ---------------------------------------------------------------------------------------------------------------------

/** The selling page shows the identity hold (body text, case-insensitive). */
async function showsIdentityHold(page: Page): Promise<boolean> {
  try {
    const text = await page.evaluate('document.body ? document.body.innerText : ""');
    return typeof text === 'string' && text.toLowerCase().includes(PHASE1_IDENTITY_PHRASE.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * The account's own seller id (its Marketplace profile's digits), read from its selling page, so its own listings are
 * never saved. Throws on a block or the identity hold, or PreconditionError when the profile link cannot be read.
 */
async function readOwnSellerId(page: Page, timing: Phase1Timing): Promise<string> {
  if (!(await goto(page, SELLING_PATH, timing))) throw new PreconditionError('FACEBOOK_SAVE_PAGE_NOT_LOADED');
  const deadline = Date.now() + timing.uiMs;
  for (;;) {
    await throwIfBlocked(page);
    if (await showsIdentityHold(page)) throw new Phase1IdentityError();
    const path = await ownProfilePath(page);
    const m = path ? /^\/marketplace\/profile\/(\d{1,30})\/$/.exec(path) : null;
    if (m) return m[1]!;
    if (Date.now() + timing.pollMs > deadline) throw new PreconditionError('FACEBOOK_SAVE_OWN_PROFILE_UNKNOWN');
    await sleep(timing.pollMs);
  }
}

const VEHICLE_IDS_SRC = String.raw`(function () {
  var main = document.querySelector('[role="main"]');
  if (!main) return null;
  var ids = [];
  var as = main.querySelectorAll('a[href*="/marketplace/item/"]');
  for (var i = 0; i < as.length; i++) {
    var u = null;
    try { u = new URL(as[i].getAttribute('href') || '', location.href); } catch (x) { u = null; }
    if (!u || u.origin !== location.origin) continue;
    var m = /^\/marketplace\/item\/(\d{5,30})\/?$/.exec(u.pathname);
    if (m && ids.indexOf(m[1]) < 0) ids.push(m[1]);
  }
  return { path: location.pathname, ids: ids };
})`;

const ITEM_SRC = String.raw`(function (id) {
  var m = /^\/marketplace\/item\/(\d{1,30})\/?$/.exec(location.pathname);
  var main = document.querySelector('[role="main"]');
  var res = { pathId: m ? m[1] : null, rendered: false, gone: false, save: 0, saved: 0, sellers: [] };
  if (!main || res.pathId !== id) return res;
  var text = (main.textContent || '').replace(/\s+/g, ' ').toLowerCase().replace(/[‘’]/g, "'");
  if (/this listing (is|has been) (no longer available|removed)|this content isn't available|listing (isn't|is not) available/.test(text)) { res.gone = true; return res; }
  if (!main.querySelector('h1')) return res;
  res.rendered = true;
  res.save = main.querySelectorAll('[role="button"][aria-label="Save"]').length;
  res.saved = main.querySelectorAll('[role="button"][aria-label="Saved"]').length;
  var as = main.querySelectorAll('a[href*="/marketplace/profile/"]');
  for (var i = 0; i < as.length; i++) {
    var u = null;
    try { u = new URL(as[i].getAttribute('href') || '', location.href); } catch (x) { u = null; }
    if (!u || u.origin !== location.origin) continue;
    var p = /^\/marketplace\/profile\/(\d{1,30})\/?$/.exec(u.pathname);
    if (p && res.sellers.indexOf(p[1]) < 0) res.sellers.push(p[1]);
  }
  return res;
})`;

export type ListingSaveState = 'saved' | 'not_saved' | 'unknown';

interface ItemState {
  state: ListingSaveState;
  /** The one seller id the page links, else null. */
  seller: string | null;
}

/** One item page's save state, polled on the current page until it is definite or uiMs passes. Throws on a block. */
async function readItemHere(page: Page, id: string, timing: Phase1Timing, waitMs = timing.uiMs): Promise<ItemState> {
  const deadline = Date.now() + waitMs;
  let last: ItemState = { state: 'unknown', seller: null };
  for (;;) {
    await throwIfBlocked(page);
    const raw = await evalSafe(page, ITEM_SRC, id);
    if (isObj(raw) && raw['gone'] === true) return { state: 'unknown', seller: null };
    if (isObj(raw) && raw['rendered'] === true && Array.isArray(raw['sellers'])) {
      const sellers = (raw['sellers'] as unknown[]).filter((s): s is string => typeof s === 'string');
      const save = num(raw, 'save');
      const saved = num(raw, 'saved');
      const state: ListingSaveState = save === 1 && saved === 0 ? 'not_saved' : saved === 1 && save === 0 ? 'saved' : 'unknown';
      last = { state, seller: sellers.length === 1 ? sellers[0]! : null };
      if (state !== 'unknown' && last.seller !== null) return last;
    }
    if (Date.now() + timing.pollMs > deadline) return last;
    await sleep(timing.pollMs);
  }
}

async function readItem(page: Page, id: string, timing: Phase1Timing): Promise<ItemState> {
  if (!(await goto(page, `/marketplace/item/${id}/`, timing))) {
    await throwIfBlocked(page);
    return { state: 'unknown', seller: null };
  }
  return readItemHere(page, id, timing);
}

const checkId = (id: string): void => {
  if (!/^\d{1,30}$/.test(id)) throw new PreconditionError('FACEBOOK_SAVE_LISTING_ID_INVALID');
};

/**
 * Read only: a vehicle listing near `location` this account may save. Skips the account's own listings (by seller id),
 * every id in `exclude` (the dealership's known listings, earlier candidates), anything already saved and anything whose
 * state or seller the page does not show plainly. Throws PreconditionError('FACEBOOK_SAVE_NO_CANDIDATE') when none is
 * left within maxCandidates item pages.
 */
export async function chooseListingToSave(page: Page, opts: { location: string; exclude: readonly string[] }, timingIn?: Partial<Phase1Timing>): Promise<string> {
  const timing = timingOf(timingIn);
  const path = vehiclesPath(opts.location);
  if (!path) throw new PreconditionError('FACEBOOK_SAVE_LOCATION_INVALID');
  const own = await readOwnSellerId(page, timing);
  if (!(await goto(page, path, timing))) {
    await throwIfBlocked(page);
    throw new PreconditionError('FACEBOOK_SAVE_PAGE_NOT_LOADED');
  }
  const deadline = Date.now() + timing.uiMs;
  let ids: string[] = [];
  for (;;) {
    await throwIfBlocked(page);
    const raw = await evalSafe(page, VEHICLE_IDS_SRC, null);
    if (isObj(raw) && raw['path'] === path && Array.isArray(raw['ids'])) {
      ids = (raw['ids'] as unknown[]).filter((s): s is string => typeof s === 'string');
      if (ids.length > 0) break;
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  const skip = new Set(opts.exclude);
  let opened = 0;
  for (const id of ids) {
    if (skip.has(id)) continue;
    if (opened >= timing.maxCandidates) break;
    opened++;
    const item = await readItem(page, id, timing);
    if (item.seller === null || item.seller === own) continue;
    if (item.state !== 'not_saved') continue;
    return id;
  }
  throw new PreconditionError('FACEBOOK_SAVE_NO_CANDIDATE');
}

/** Read only: whether this account has saved listing `id` (its item page shows Saved). Throws on a block. */
export async function listingSaveState(page: Page, id: string, timingIn?: Partial<Phase1Timing>): Promise<ListingSaveState> {
  checkId(id);
  return (await readItem(page, id, timingOf(timingIn))).state;
}

const unknownAfterPress = (code: string) => new ActionOutcomeUnknownError(code);

/**
 * Saves listing `id`: opens its page, presses Save once (an attempt scope, consumed here) and reads Saved back after a
 * reload. Already saved: returns without a press. Before the press: PreconditionError or SessionLostError; after it,
 * ActionOutcomeUnknownError only.
 */
export async function saveFacebookListing(page: Page, id: string, options: { scope: unknown; timing?: Partial<Phase1Timing> }): Promise<void> {
  const timing = timingOf(options.timing);
  checkId(id);
  if (scopeKind(options.scope) !== 'attempt') throw new PreconditionError('FACEBOOK_SAVE_SCOPE_MISSING');
  const before = await readItem(page, id, timing);
  if (before.state === 'saved') return;
  if (before.state !== 'not_saved') throw new PreconditionError('FACEBOOK_SAVE_STATE_UNCLEAR');
  const control = page.locator('[role="main"] [role="button"][aria-label="Save"]');
  if ((await control.count()) !== 1) throw new PreconditionError('FACEBOOK_SAVE_CONTROL_NOT_FOUND');
  if (!consumeAttemptScope(options.scope as AttemptScope)) throw new PreconditionError('FACEBOOK_SAVE_SCOPE_ALREADY_USED');
  try {
    await pressAllowed(control, 'Save', timing.uiMs);
  } catch (err) {
    if (err instanceof PreconditionError) throw err; // refused by the allowlist: nothing was pressed
    throw unknownAfterPress('FACEBOOK_SAVE_CLICK_FAILED');
  }
  try {
    // The label first (the page's own answer), then the read-back after a reload, which is what counts.
    const labelDeadline = Date.now() + timing.uiMs;
    while (Date.now() < labelDeadline) {
      const n = await page.locator('[role="main"] [role="button"][aria-label="Saved"]').count().catch(() => 0);
      if (n === 1) break;
      await sleep(timing.pollMs);
    }
    const deadline = Date.now() + timing.readBackMs;
    for (;;) {
      const st = await readItem(page, id, { ...timing, uiMs: Math.min(timing.uiMs, Math.max(timing.pollMs, deadline - Date.now())) });
      if (st.state === 'saved') return;
      if (Date.now() + timing.pollMs > deadline) break;
      await sleep(timing.pollMs);
    }
  } catch {
    throw unknownAfterPress('FACEBOOK_SAVE_NOT_READ_BACK');
  }
  throw unknownAfterPress('FACEBOOK_SAVE_NOT_READ_BACK');
}

// ---------------------------------------------------------------------------------------------------------------------
// JOIN_GROUP
// ---------------------------------------------------------------------------------------------------------------------

export type GroupJoinRead = 'member' | 'requested' | 'joinable' | 'not_available' | 'unclear';

const GROUP_SRC = String.raw`(function () {
  var main = document.querySelector('[role="main"]');
  if (!main) return { path: location.pathname, rendered: false };
  var text = (main.textContent || '').replace(/\s+/g, ' ').toLowerCase().replace(/[‘’]/g, "'");
  var gone = /this content isn't available|this group (isn't|is not|is no longer) available|this group (has been|was) (removed|deleted)/.test(text);
  var c = function (l) { return main.querySelectorAll('[role="button"][aria-label="' + l + '"]').length; };
  return {
    path: location.pathname,
    rendered: true,
    gone: gone,
    joined: c('Joined'),
    requested: c('Cancel request'),
    join: c('Join group'),
    dialogs: document.querySelectorAll('[role="dialog"]').length
  };
})`;

interface GroupSnap {
  state: GroupJoinRead | null;
  dialogs: number;
}

function groupSnapOf(raw: unknown, key: string): GroupSnap {
  if (!isObj(raw) || raw['rendered'] !== true || typeof raw['path'] !== 'string') return { state: null, dialogs: 0 };
  const m = /^\/groups\/([^/]+)\/?$/.exec(raw['path']);
  if (!m || decodeURIComponent(m[1]!) !== key) return { state: null, dialogs: 0 };
  const dialogs = Math.max(0, num(raw, 'dialogs'));
  if (raw['gone'] === true) return { state: 'not_available', dialogs };
  const joined = num(raw, 'joined');
  const requested = num(raw, 'requested');
  const join = num(raw, 'join');
  if (joined + requested + join !== 1) return { state: null, dialogs };
  return { state: joined === 1 ? 'member' : requested === 1 ? 'requested' : 'joinable', dialogs };
}

async function groupSnap(page: Page, key: string): Promise<GroupSnap> {
  await throwIfBlocked(page);
  return groupSnapOf(await evalSafe(page, GROUP_SRC, null), key);
}

const groupPath = (key: string) => `/groups/${encodeURIComponent(key)}/`;

/** Read only: this account's membership of group `key`, from a fresh load of its page. Throws on a block. */
export async function readGroupJoinState(page: Page, key: string, timingIn?: Partial<Phase1Timing>): Promise<GroupJoinRead> {
  const timing = timingOf(timingIn);
  if (!(await goto(page, groupPath(key), timing))) {
    await throwIfBlocked(page);
    return 'unclear';
  }
  const deadline = Date.now() + timing.uiMs;
  for (;;) {
    const snap = await groupSnap(page, key);
    if (snap.state) return snap.state;
    if (Date.now() + timing.pollMs > deadline) return 'unclear';
    await sleep(timing.pollMs);
  }
}

/**
 * Joins group `key`: already a member or requested, no press. A plain Join group: one press (an attempt scope, consumed
 * here), then JOINED or REQUESTED read back after a reload. Membership questions or rules (a dialog): its Close is
 * pressed, nothing is answered or submitted, NEEDS_PERSON. Missing or removed: NOT_AVAILABLE, no press. Before the press:
 * PreconditionError or SessionLostError; after it, ActionOutcomeUnknownError only.
 */
export async function joinFacebookGroup(page: Page, key: string, options: { scope: unknown; timing?: Partial<Phase1Timing> }): Promise<JoinGroupState> {
  const timing = timingOf(options.timing);
  if (scopeKind(options.scope) !== 'attempt') throw new PreconditionError('FACEBOOK_JOIN_SCOPE_MISSING');
  const before = await readGroupJoinState(page, key, timing);
  if (before === 'member') return 'JOINED';
  if (before === 'requested') return 'REQUESTED';
  if (before === 'not_available') return 'NOT_AVAILABLE';
  if (before !== 'joinable') throw new PreconditionError('FACEBOOK_JOIN_STATE_UNCLEAR');
  const control = page.locator('[role="main"] [role="button"][aria-label="Join group"]');
  if ((await control.count()) !== 1) throw new PreconditionError('FACEBOOK_JOIN_CONTROL_NOT_FOUND');
  if (!consumeAttemptScope(options.scope as AttemptScope)) throw new PreconditionError('FACEBOOK_JOIN_SCOPE_ALREADY_USED');
  try {
    await pressAllowed(control, 'Join group', timing.uiMs);
  } catch (err) {
    if (err instanceof PreconditionError) throw err; // refused by the allowlist: nothing was pressed
    throw unknownAfterPress('FACEBOOK_JOIN_CLICK_FAILED');
  }
  try {
    // Wait for the page's answer: a dialog, or the control relabelled.
    let dialog = false;
    const deadline = Date.now() + timing.uiMs;
    for (;;) {
      const snap = await groupSnap(page, key).catch(() => ({ state: null, dialogs: 0 }));
      if (snap.dialogs > 0) {
        dialog = true;
        break;
      }
      if (snap.state === 'member' || snap.state === 'requested') break;
      if (Date.now() + timing.pollMs > deadline) break;
      await sleep(timing.pollMs);
    }
    if (dialog) {
      const close = page.locator('[role="dialog"] [role="button"][aria-label="Close"]');
      if ((await close.count()) !== 1) throw unknownAfterPress('FACEBOOK_JOIN_DIALOG_NOT_CLOSED');
      await pressAllowed(close, 'Close', timing.uiMs);
      const after = await readGroupJoinState(page, key, timing);
      if (after === 'joinable') return 'NEEDS_PERSON';
      if (after === 'member') return 'JOINED';
      if (after === 'requested') return 'REQUESTED';
      throw unknownAfterPress('FACEBOOK_JOIN_NOT_READ_BACK');
    }
    const readBack = Date.now() + timing.readBackMs;
    for (;;) {
      const st = await readGroupJoinState(page, key, { ...timing, uiMs: Math.min(timing.uiMs, Math.max(timing.pollMs, readBack - Date.now())) });
      if (st === 'member') return 'JOINED';
      if (st === 'requested') return 'REQUESTED';
      if (Date.now() + timing.pollMs > readBack) break;
      await sleep(timing.pollMs);
    }
  } catch (err) {
    if (err instanceof ActionOutcomeUnknownError) throw err;
    throw unknownAfterPress('FACEBOOK_JOIN_NOT_READ_BACK');
  }
  throw unknownAfterPress('FACEBOOK_JOIN_NOT_READ_BACK');
}

// ---------------------------------------------------------------------------------------------------------------------
// The adapters' act wrapper
// ---------------------------------------------------------------------------------------------------------------------

const errName = (err: unknown): string => (err instanceof Error ? err.name : typeof err).replace(/[^A-Za-z0-9_]/g, '').slice(0, 60) || 'Error';
const fixedCode = (message: string, fallback: string): string => (/^[A-Z][A-Z0-9_]{2,80}$/.test(message) ? message : fallback);

/**
 * An adapter act's error as the executor needs it once MAYBE_SENT is recorded: an unknown outcome stays unknown; a
 * failure known to be before any press becomes ActionDefiniteFailureError (`<prefix>_SESSION_<state>`, the refusal's
 * own code, or `<prefix>_FAILED:<name>`), which the executor reports FAILED_NOT_SENT.
 */
export function phase1ActError(err: unknown, prefix: string): Error {
  if (err instanceof ActionOutcomeUnknownError || err instanceof ActionDefiniteFailureError) return err;
  if (err instanceof SessionLostError) return new ActionDefiniteFailureError(`${prefix}_SESSION_${err.state}`);
  if (err instanceof PreconditionError) return new ActionDefiniteFailureError(fixedCode(err.message, `${prefix}_REFUSED`));
  return new ActionDefiniteFailureError(`${prefix}_FAILED:${errName(err)}`);
}
