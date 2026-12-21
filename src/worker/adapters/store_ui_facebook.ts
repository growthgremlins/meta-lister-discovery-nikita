/**
 * The Store-UI Facebook operator (owner decision D35, 2026-11-17).
 *
 * It drives the ORIGINAL Dreidas Market Lister Store extension (pinned build 1.3.0, commit 0d14a5c) through its own
 * graphical interface, the way a salesperson does: Send to Market Lister on the dealer's vehicle page, the vehicle
 * queue in Chrome's side panel, Fill on Facebook, then Publish. It acts only inside the executor's act step, so only
 * for a job that holds a signed cloud lease, is journaled MAYBE_SENT and passed the pil-3 Facebook pilot gate (one
 * owner approval bound to one CREATE_LISTING payload). Chrome's own site-permission dialog is answered with one click
 * on THIS account's Xvfb display (from BrowserSupervisor.screenFor, never a guessed one), at the trailing button of
 * the dialog that appeared on that display after our own click, never by keyboard and never at fixed coordinates.
 *
 * Fail-closed rules:
 * - Before the Publish click every failure is ActionDefiniteFailureError with a fixed code: nothing was published
 *   (definiteFailureBeforeEffectIsNotSent: the executor ends such a job FAILED_NOT_SENT).
 * - preflightCreateUi checks the license, the settings, the host grants and the posted mark before MAYBE_SENT.
 * - From the Publish click on, every failure is ActionOutcomeUnknownError: reconcile, never resend.
 * - Codes are fixed strings, never page text, so no buyer, account or session content reaches the ledger.
 * - The Store's colleague check must have run and found no colleague listing.
 * - Before Publish, the form Facebook shows must match the approved package: year, make, model, mileage, price and
 *   the hash of the description (the Store writes its own description; the owner approves that text's hash).
 * - The Store's photo picker must be off. Its background setting must be 'off' for a package without a background
 *   scene, and otherwise equal both the package's sealed scene and the worker's pin (META_LISTER_STORE_BG_SCENE).
 * - With a sealed scene the operator drives the Store's own photo picker: Reset, the scene's brush, exactly the sealed
 *   tiles, one Generate (the only step that spends), then Fill picked; the fill report must say every sealed photo got
 *   that background. Every one of these steps fails definite, before Publish.
 * - Exactly one optional host grant may exist, the job's dealer site (98's pin condition 3).
 * - A login page, security check or restriction stops the job; nothing here works around one.
 *
 * Inbox, reply and retire (task fbw-1): the Store extension keeps listing creation only (D35). SYNC_INBOX, SEND_REPLY
 * and RETIRE_LISTING (and their VERIFY_OPERATION reads) run the worker's own page modules (facebook_inbox_read.ts,
 * facebook_inbox_reply.ts, facebook_retire.ts) on ctx.page, the same account's own signed-in page: never a Bridge
 * command, never another account's context or display. Each is refused for an account outside the pilot list
 * (pil-4b). Before the one send or the first retire click every failure is ActionDefiniteFailureError with a fixed
 * code (nothing reached Facebook); after it every doubt is ActionOutcomeUnknownError, settled only by a read.
 * getListing reports a status only (SOLD, gone, or ACTIVE with no observed field); "not on the selling list" alone is
 * a read that cannot tell, never "retired". UPDATE_LISTING stays unsupported (a definite failure before any click).
 *
 * Everything here is live-UNVERIFIED against real Facebook until an owner-approved run: labels and selectors are
 * proven only on the controlled fake (test/fixtures/facebook-fake).
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext, ConsoleMessage, ElementHandle, Locator, Page, Worker } from 'playwright';
import { createLogger, type Logger } from '../../shared/log.js';
import { assistSetLocation, confirmedLocationValue, sameTown } from './operator_assist.js';
import { facebookColor, type CarPart } from '../../shared/vehicle-colors.js';
import { DESCRIPTION_CHECK_UNATTENDED, FACEBOOK_BASE_URL, isBgPhotoIndexes, isOmitPhotoIndexes, type InboxThread, type ListingPackage, type RetireListingPayload } from '../../shared/protocol.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError, acquireExtensionWorker } from '../extension/bridge.js';
import { extensionHost } from '../extension/spec.js';
import { consumeAttemptScope, scopeKind } from '../operator/scopes.js';
import { X11Input, diffBox, dialogButtons, twoButtonRow, type Rgba, type X11Window } from '../operator/x11_input.js';
import { FACEBOOK_NOT_PILOT_MESSAGE, pilotAccountSet, type PilotAccounts } from './extension_facebook.js';
import { DEFAULT_INBOX_READ_TIMING, inboxReadNotes, readFacebookInbox, threadsWithListingFacts, type InboxReadTiming } from './facebook_inbox_read.js';
import { DEFAULT_REPLY_TIMING, facebookReplyFunctions, type ReplyTiming } from './facebook_inbox_reply.js';
import { chatMemoryFile, fileChatMemory, type ChatMemory } from './facebook_chat_memory.js';
import {
  DEFAULT_PHASE1_TIMING,
  Phase1IdentityError,
  chooseListingToSave,
  joinFacebookGroup,
  listingSaveState,
  phase1ActError,
  readGroupJoinState,
  saveFacebookListing,
  type Phase1Timing,
} from './facebook_phase1.js';
import { DEFAULT_RETIRE_TIMING, RetireReadError, retireFacebookListing, verifyFacebookRetired, type RetireTarget, type RetireTiming } from './facebook_retire.js';
import { isStoreBgScene } from '../facebook_config.js';
import { facebookAdapter } from './facebook.js';
import {
  DEFAULT_PAGE_READ_TIMING,
  cardMatches,
  observeItem,
  ownProfilePath,
  readProfileCards,
  readSellingCards,
  type PageBlockState,
  type PageReadTiming,
  type ProfileRead,
  type ItemRead,
  type SellingRead,
} from './facebook_page_read.js';
import {
  AmbiguousListingError,
  PreconditionError,
  SessionLostError,
  descriptionSha256,
  unattendedWithoutHash,
  type AccountScreen,
  type AdapterContext,
  type CreatedListing,
  type FoundListing,
  type ListingFields,
  type ListingRef,
  type MarketplaceAdapter,
} from './types.js';

/** What the operator needs from an X11 connection to the account's display (X11Input; tests inject a fake). */
export interface StoreUiScreenInput {
  readonly screenWidth: number;
  readonly screenHeight: number;
  topLevelWindows(): Promise<X11Window[]>;
  capture(x?: number, y?: number, width?: number, height?: number): Promise<Rgba>;
  click(x: number, y: number): Promise<void>;
  close(): void;
}

export interface StoreUiTiming {
  /** Waiting for the extension's service worker. */
  serviceWorkerMs: number;
  /** Opening the side panel and reading its license state. */
  panelMs: number;
  /** A button or row appearing. */
  uiMs: number;
  /** Chrome's permission dialog appearing on the display. */
  dialogMs: number;
  /** Chrome ignores input on a fresh dialog for about half a second. */
  dialogSettleMs: number;
  /** The permission and the dealer content script being registered after the click. */
  grantMs: number;
  /** The Send button reporting its result. */
  sendMs: number;
  /**
   * previewDescription (task str-11): how long the row may still show 'Standard text' before the preview answers
   * 'undetermined'. The Store's dealer page asks its describe call for the per-car text at Send (a 30 s request), and
   * at Fill it asks again and waits up to 4 s when the row has none, so the default covers both.
   */
  describeMs: number;
  /** The Store's fill banner reaching a final text. */
  fillMs: number;
  /**
   * cty-2 (D46): a package with a city: how long the Location field's suggestion list may take to offer the city, and
   * the field to show it after the pick.
   */
  locationMs: number;
  /** Background package: the photo picker opening after Fill, and a reset, brush or tile taking its click. */
  pickerMs: number;
  /** Background package: the one Generate round making every sealed photo (real edit-photo calls on the G10). */
  generateMs: number;
  /** Background package: the fill banner, which also builds and uploads the edited photos. */
  bgFillMs: number;
  /** Background package: the panel's fill report naming the backgrounds. */
  fillReportMs: number;
  /** After Publish: the Store's "Posted" banner, then finding the new listing on the selling page. */
  publishMs: number;
  /** The least time between two reloads of the selling page. */
  sellingReloadMs: number;
  /** The panel moving the vehicle to Posted. */
  postedRowMs: number;
  pollMs: number;
  pageRead: PageReadTiming;
  /** SYNC_INBOX: the inbox reader's own limits (facebook_inbox_read.ts). */
  inbox: InboxReadTiming;
  /** SEND_REPLY and its reads (facebook_inbox_reply.ts). */
  reply: ReplyTiming;
  /** RETIRE_LISTING, getListing and their reads (facebook_retire.ts). */
  retire: RetireTiming;
  /** D49 Phase 1 (task wkr-phase1-saves-groups-operator): SAVE_LISTING and JOIN_GROUP page reads and presses. */
  phase1: Phase1Timing;
  /** store-diagnose (task str-5): the wait after the panel opens, so the service worker's startup reconcile can log. */
  diagnoseWaitMs: number;
  /** store-reset-service-worker (task str-6): the wait for the extension scope's registration before the unregister. */
  swReadMs: number;
  /** store-reset-service-worker: the wait for that registration's deletion after the unregister. */
  swDeleteMs: number;
  /** store-reset-service-worker: the wait, after the relaunch, for the Store's service-worker-loader.js worker. */
  swRestartMs: number;
}

export const DEFAULT_STORE_UI_TIMING: Readonly<StoreUiTiming> = Object.freeze({
  serviceWorkerMs: 20_000,
  panelMs: 10_000,
  uiMs: 20_000,
  dialogMs: 8_000,
  dialogSettleMs: 1_100,
  grantMs: 10_000,
  sendMs: 30_000,
  describeMs: 40_000,
  fillMs: 90_000,
  locationMs: 15_000,
  pickerMs: 20_000,
  generateMs: 240_000,
  bgFillMs: 180_000,
  fillReportMs: 15_000,
  publishMs: 45_000,
  sellingReloadMs: 5_000,
  postedRowMs: 15_000,
  pollMs: 200,
  pageRead: DEFAULT_PAGE_READ_TIMING,
  inbox: DEFAULT_INBOX_READ_TIMING,
  reply: DEFAULT_REPLY_TIMING,
  retire: DEFAULT_RETIRE_TIMING,
  phase1: DEFAULT_PHASE1_TIMING,
  diagnoseWaitMs: 5_000,
  swReadMs: 3_000,
  swDeleteMs: 5_000,
  swRestartMs: 20_000,
});

/**
 * The accounts this operator may act for: pilotAccountId (the one pilot Facebook account) or pilotAccountIds (the pilot
 * list of 1 to 3 different accounts, task pil-4b), exactly one of the two. Each account still acts only in its own
 * browser context and on its own display (ctx.page, ctx.screen): the list widens who may act, never where.
 */
export interface StoreUiOptions extends PilotAccounts {
  /** The pinned Store build's id (manifest key), hjioofifbjbeieneiaebbfglmjfahlio for 1.3.0. */
  extensionId: string;
  /** Dealer sites whose vehicle pages the operator may open (https origins). */
  dealerOrigins: readonly string[];
  timing?: Partial<StoreUiTiming>;
  connectScreen?: (screen: AccountScreen) => Promise<StoreUiScreenInput>;
  /** META_LISTER_STORE_BG_SCENE: the one background scene this operator may run with. Default 'off'. */
  bgScenePin?: string;
  /**
   * task str-7: where a pre-publish form refusal writes its report and screenshot (form-mismatch-<time>/ inside).
   * Default <META_LISTER_DATA_DIR or data/worker>/evidence, resolved at the refusal.
   */
  evidenceDir?: string;
  /** The worker log for the one line that names a refusal's evidence folder. Default a JSON-lines logger on stdout. */
  logger?: Logger;
  /**
   * RETIRE_LISTING (task fbw-1): the vehicle the listing `external_listing_id` of this account must show (year, make,
   * model, price, VIN, stock number), so a retire acts only on a listing proven to be this car. Without this (or when
   * it answers null, throws or names another listing) every retire is refused before any click
   * (STORE_UI_RETIRE_TARGET_UNAVAILABLE). Since lst-3 it also gets the job payload; the production resolvers
   * (registry.ts, facebook_config.ts) use payloadRetireTarget, which reads the target from that payload alone.
   */
  retireTarget?: (account_id: string, external_listing_id: string, payload?: RetireListingPayload) => RetireTarget | null | Promise<RetireTarget | null>;
  /**
   * #374: what the box remembers of each account's chats (message order as fingerprints and ids, never text), so a long
   * chat whose box shows only its newest messages can be read and answered. Default one file per account under
   * <META_LISTER_DATA_DIR or data/worker>/chat-memory/ (0600).
   */
  chatMemory?: (account_id: string) => ChatMemory;
}

/** The old inbox refusal code, kept for its callers; the Store-UI adapter reads the inbox since task fbw-1. */
export const STORE_UI_INBOX_NOT_SUPPORTED = 'STORE_UI_INBOX_NOT_SUPPORTED';
/** UPDATE_LISTING on the Store-UI operator: refused before any click (a definite failure, nothing changed). */
export const STORE_UI_UPDATE_NOT_SUPPORTED = 'STORE_UI_UPDATE_NOT_SUPPORTED';

const NAV = { waitUntil: 'domcontentloaded', timeout: 30_000 } as const;
const SELLING_URL = `${FACEBOOK_BASE_URL}/marketplace/you/selling`;
const itemUrl = (id: string) => `${FACEBOOK_BASE_URL}/marketplace/item/${id}/`;
const LISTING_ID = /^\d{1,30}$/;
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * Task str-9: Facebook's account-level identity hold. Seen live on 2026-11-20 on the owner's
 * Facebook Marketplace "your listings" page, a blue info line on the first live Store-UI listing's card
 * (above the title, the card still "Active - Listed on 11/19"): "Confirm your identity to publish this and any future
 * listings". The listing exists but is held, and so would every later one be. Only the account holder clears it
 * (M10, PILOT_FACEBOOK_GATE.md); the operator never clicks the notice or opens Facebook's identity flow.
 */
export const IDENTITY_HOLD_PHRASE = 'Confirm your identity to publish';
/** The fixed code for that hold (worker log, the create refusal, the after-Publish attention note). */
export const FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED = 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED';

const collapseText = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** True when a selling page's visible text holds the identity hold's phrase (any letter case, whitespace collapsed). */
export function identityHold(pageText: string): boolean {
  return collapseText(pageText).includes(collapseText(IDENTITY_HOLD_PHRASE));
}

/**
 * The identity hold as the existing checkpoint path: a SessionLostError with state CHALLENGED, so before the send the
 * executor ends the job FAILED_NOT_SENT ACCOUNT_NOT_READY and the cloud pauses the account (NEEDS_ATTENTION, CHALLENGED)
 * for its salesperson. No new account status; the code rides in the message and the worker log.
 */
export class IdentityHoldError extends SessionLostError {
  readonly code = FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED;
  constructor() {
    super('CHALLENGED');
    this.message = `${FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED}: account session is CHALLENGED`;
  }
}

/** Whether the page's visible text shows the identity hold (identityHold). Reads only; false when it cannot read. */
async function pageShowsIdentityHold(page: Page): Promise<boolean> {
  try {
    if (page.isClosed()) return false;
    const text: unknown = await page.evaluate('document.body ? document.body.innerText : ""');
    return typeof text === 'string' && identityHold(text);
  } catch {
    return false;
  }
}

/**
 * lst-3: the production retireTarget resolver. It builds the target from the RETIRE_LISTING payload alone (the cloud
 * sends `vehicle` as the listing was published), and answers null, so the retire is refused before any click, when
 * the payload has no vehicle (today's cloud), names another account or listing, or any field is missing or malformed.
 * The page check itself (findRetireTarget) is UNVERIFIED against live Facebook until a supervised live run.
 */
export function payloadRetireTarget(account_id: string, external_listing_id: string, payload?: RetireListingPayload): RetireTarget | null {
  if (!payload || typeof payload !== 'object') return null;
  const v: unknown = payload.vehicle;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { year, make, model, price_usd } = v as Record<string, unknown>;
  if (payload.account?.account_id !== account_id) return null;
  if (payload.external_listing_id !== external_listing_id || !LISTING_ID.test(external_listing_id)) return null;
  if (typeof payload.vin !== 'string' || !VIN.test(payload.vin) || !filled(payload.stock_number)) return null;
  if (typeof year !== 'number' || !Number.isInteger(year) || year <= 0) return null;
  if (!filled(make) || !filled(model)) return null;
  if (typeof price_usd !== 'number' || !Number.isInteger(price_usd) || price_usd <= 0) return null;
  return { external_listing_id, vin: payload.vin, stock_number: payload.stock_number, year, make, model, price_usd };
}
const EXTENSION_ID = /^[a-p]{32}$/;

/** The chrome.* surface the operator reads inside the Store's own panel page. Types only. */
interface PanelChrome {
  permissions: { contains(p: { origins: string[] }): Promise<boolean>; getAll(): Promise<{ origins?: string[] }>; remove(p: { origins: string[] }): Promise<boolean> };
  runtime: { getManifest(): { version?: string; host_permissions?: string[]; content_scripts?: { matches?: string[] }[] } };
  scripting: { getRegisteredContentScripts(): Promise<{ id: string; matches?: string[]; js?: string[] }[]> };
  storage: { local: { get(key: string): Promise<Record<string, unknown>> } };
  windows: { getCurrent(): Promise<{ id?: number }> };
  sidePanel: { open(o: { windowId: number }): Promise<void> };
}

/**
 * #446: the photo hosts the pinned Store 1.3.0 asks for beside a dealer site of each platform when that site's Enable
 * button is pressed (src/lib/sites.ts PLATFORM_HOSTS and enablePatterns @0d14a5c; assets/queue-BR0zyXVZ.js in the
 * vendored build, which a test reads this table back from). Dealer.com has none.
 */
export const STORE_PLATFORM_PHOTO_HOSTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  dealerinspire: Object.freeze(['https://vehicle-images.carscommerce.inc']),
  dealeralchemist: Object.freeze(['https://assets.cai-media-management.com']),
  dealereprocess: Object.freeze(['https://cloudflareimages.dealereprocess.com']),
});

/**
 * #446: the grant patterns the Store asks for when a dealer site's Enable is pressed: the site, then the photo hosts of
 * the platform its licence gives that site. An unknown or missing platform asks for the site alone.
 */
export function storeSitePatterns(site: string, platform: string | null): string[] {
  const hosts = platform !== null && Object.hasOwn(STORE_PLATFORM_PHOTO_HOSTS, platform) ? STORE_PLATFORM_PHOTO_HOSTS[platform]! : [];
  return [site, ...hosts].map((o) => `${o}/*`);
}

/** No optional grant other than the site's own patterns (storeSitePatterns). */
const onlySiteGrants = (grants: readonly string[], patterns: readonly string[]): boolean => grants.every((g) => patterns.includes(g));

/** store-diagnose console lines: at most this many, each cut to STORE_DIAGNOSE_LINE_MAX characters after redaction. */
export const STORE_DIAGNOSE_LINES_MAX = 100;
export const STORE_DIAGNOSE_LINE_MAX = 300;
const STORE_LOG_PREFIX = '[market-lister]';
/** store-reset-service-worker: at most this many reported worker errors per record. */
const STORE_SW_ERRORS_MAX = 50;

/**
 * Values that look like a JWT, an email address, a key/token/secret assignment, a bearer token or a long opaque
 * token (24+ characters with both letters and digits) become '[redacted]'. The exact licence values (key, rep, dealer
 * and any other text field) are removed inside the panel page before this runs (diagnoseStore).
 */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[redacted]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[redacted]')
    .replace(/\b(bearer|basic)\s+[^\s"',;}]+/gi, '$1 [redacted]')
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|auth|session|cookie)[\w-]*)(["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1$2[redacted]')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, '[redacted]');
}

function fail(code: string): never {
  throw new ActionDefiniteFailureError(code);
}

/** The description's length as previewBackgrounds reports it (CRLF as LF, trimmed). */
function descriptionLength(text: string): number {
  return text.replace(/\r\n/g, '\n').trim().length;
}

/**
 * The longest description an unattended create types (D47). Marketplace's own limit is UNVERIFIED (no primary
 * document inspected); 5000 is the cloud's own vehicle description cap (vehicles.ts), a conservative bound: a longer
 * Store text ends FAILED_NOT_SENT STORE_UNATTENDED_DESCRIPTION_TOO_LONG instead of being cut by Facebook.
 */
export const MARKETPLACE_DESCRIPTION_MAX = 5000;

/** Lower case, every run of characters other than letters and digits one space, padded: whole-word search by includes. */
const wordsOf = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/**
 * fix-unattended-store-description-sha (D47): the guards on the Store's own text before an unattended create types it,
 * with nobody approving it. null when it may be typed, else the named reason (a FAILED_NOT_SENT, nothing typed):
 * - STORE_UNATTENDED_DESCRIPTION_EMPTY: nothing but white space;
 * - STORE_UNATTENDED_DESCRIPTION_TOO_LONG: longer than MARKETPLACE_DESCRIPTION_MAX (CRLF as LF, trimmed);
 * - STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE: neither the year, make and model of the sealed package, each as
 *   whole words (case and punctuation ignored: "Mercedes-Benz" matches "Mercedes Benz"), nor the package's VIN.
 */
export function unattendedDescriptionProblem(text: string, pkg: Pick<ListingPackage, 'year' | 'make' | 'model' | 'vin'>): string | null {
  if (text.trim() === '') return 'STORE_UNATTENDED_DESCRIPTION_EMPTY';
  if (descriptionLength(text) > MARKETPLACE_DESCRIPTION_MAX) return 'STORE_UNATTENDED_DESCRIPTION_TOO_LONG';
  const words = wordsOf(text);
  const has = (term: string) => wordsOf(term).trim() !== '' && words.includes(wordsOf(term));
  if (has(String(pkg.year)) && has(pkg.make) && has(pkg.model)) return null;
  if (pkg.vin.trim() !== '' && has(pkg.vin)) return null;
  return 'STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE';
}

async function until<T>(fn: () => Promise<T | undefined>, timeoutMs: number, pollMs: number): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() >= end) return undefined;
    await sleep(pollMs);
  }
}

/** The Store fills Model with "model trim"; a value that is the model, or the model followed by more words, matches. */
export function modelMatches(observed: string, model: string): boolean {
  const o = observed.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  return m !== '' && (o === m || o.startsWith(`${m} `));
}

export type FillBanner = { state: 'pending' } | { state: 'filled'; attention: string[] } | { state: 'failed'; code: string };

/** The Store's colleague warning ends with this sentence; the fill facts ("Filled 8 fields, ...") follow it. */
const COLLEAGUE_WARNING_END = 'Check before you publish.';
const REGISTRY_UNCHECKED_TEXT = 'Could not check whether a colleague already listed this one';

/**
 * The Store's Facebook banner (#dreidas-fb-status) after Fill, read by its text: a final fill text with skipped fields
 * has kind "info" (no class), so the class alone does not mark the end. Anything but a "Filled ..." result stops.
 *
 * Owner decision D59 (2026-12-03: "the box shouldnt stop at the check before you publish make that a rule"): the
 * Store's note that a colleague already posted or filled this vehicle ("<rep> posted this today. Check before you
 * publish. Filled 8 fields, ...") does not stop the post. It is kept as the attention code STORE_COLLEAGUE_LISTED, and
 * the fill facts after the warning are judged as usual. The registry not answering (STORE_REGISTRY_UNCHECKED) is the
 * same question unanswered, so it does not stop the post either and is kept as an attention code.
 */
export function classifyFillBanner(text: string | null, className: string): FillBanner {
  const t = (text ?? '').trim();
  if (t === '' || t.startsWith('Filling') || t.startsWith('Adding')) return { state: 'pending' };
  if (t.includes('no longer in the queue')) return { state: 'failed', code: 'STORE_QUEUE_ROW_MISSING' };
  if (t.includes('no price yet')) return { state: 'failed', code: 'STORE_NO_PRICE' };
  if (t.startsWith('Market Lister:')) return { state: 'failed', code: 'STORE_LOCKED' };
  if (t.includes('Could not fill the form')) return { state: 'failed', code: 'STORE_FILL_FAILED' };
  if (/\bdreidas-err\b/.test(className)) return { state: 'failed', code: 'STORE_FILL_FAILED' };
  const attention: string[] = [];
  let facts = t;
  const warned = t.indexOf(COLLEAGUE_WARNING_END);
  if (warned >= 0) {
    attention.push('STORE_COLLEAGUE_LISTED');
    facts = t.slice(warned + COLLEAGUE_WARNING_END.length).trim();
  }
  if (t.includes(REGISTRY_UNCHECKED_TEXT)) attention.push('STORE_REGISTRY_UNCHECKED');
  if (!facts.startsWith('Filled ')) return { state: 'failed', code: 'STORE_FILL_UNRECOGNISED' };
  const skipped = /(\d+) skipped/.exec(facts);
  if (skipped) attention.push(`STORE_FIELDS_SKIPPED:${skipped[1]}`);
  return { state: 'filled', attention };
}

/** The Store's words for each scene in its fill report (editPhotos.ts backgroundsSentence @0d14a5c). */
const SCENE_APPLIED: Readonly<Record<string, string>> = Object.freeze({
  curb: 'a Residential street background',
  driveway: 'a Driveway background',
  parkinglot: 'a Parking lot background',
  lot: "the dealership's lot as a background",
  blur: 'a blurred background',
});

/**
 * The fill report's sentence when every one of n photos got the scene and none was kept or left out as a close-up.
 * undefined for a scene the Store does not word this way, or a count that is not a whole number of photos.
 */
export function expectedBackgroundsSentence(n: number, scene: string): string | undefined {
  const applied = Object.prototype.hasOwnProperty.call(SCENE_APPLIED, scene) ? SCENE_APPLIED[scene] : undefined;
  if (applied === undefined || !Number.isInteger(n) || n < 1) return undefined;
  const all = n === 1 ? 'the photo' : n === 2 ? 'both photos' : `all ${n} photos`;
  return `Backgrounds: ${all} got ${applied}.`;
}

/** One tile of the Store's photo picker, read from its DOM (grid.ts and tile.ts @0d14a5c). */
export interface PickerCell {
  /** The tile's 1-based position (span.pick-num), null when unreadable. */
  num: number | null;
  /** Left out of the listing (unticked). */
  off: boolean;
  /** Past the Store's photo limit. */
  over: boolean;
  busy: boolean;
  /** plain, checking, to-make, working, ready, kept or failed. */
  kind: string;
  /** Has a background scene painted on it. */
  hasScene: boolean;
  /** Its "use the original" toggle is on. */
  originalPressed: boolean;
  note: boolean;
}

/** Why the sealed photos cannot be picked as they stand, or undefined when they can. */
export function pickerUnavailable(cells: readonly PickerCell[], sealed: readonly number[], omit: readonly number[] = []): string | undefined {
  // Exactly the photos the package leaves out are unticked, and none of them is one that gets a scene.
  if (cells.some((c) => c.off !== (c.num !== null && omit.includes(c.num)))) return 'STORE_PICKER_PHOTO_LEFT_OUT';
  if (omit.some((n) => sealed.includes(n) || !cells.some((c) => c.num === n))) return 'STORE_PICKER_OMIT_UNAVAILABLE';
  const nums = cells.map((c) => c.num);
  if (nums.some((n) => n === null) || new Set(nums).size !== nums.length) return 'STORE_PICKER_UNREADABLE';
  for (const n of sealed) {
    const cell = cells.find((c) => c.num === n);
    if (!cell || cell.over) return 'STORE_PICKER_INDEX_UNAVAILABLE';
  }
  return undefined;
}

/** True when exactly the sealed photos carry a scene. */
export function pickerSelectionMatches(cells: readonly PickerCell[], sealed: readonly number[]): boolean {
  const painted = cells
    .filter((c) => c.hasScene)
    .map((c) => c.num ?? -1)
    .sort((a, b) => a - b);
  return painted.length === sealed.length && painted.every((n, i) => n === sealed[i]);
}

/** After Generate: 'ready' when every sealed photo is made, 'pending' while it works, otherwise the failure code. */
export function pickerEditsState(cells: readonly PickerCell[], sealed: readonly number[]): 'pending' | 'ready' | string {
  if (!pickerSelectionMatches(cells, sealed)) return 'STORE_PICKER_SELECTION_MISMATCH';
  const mine = cells.filter((c) => c.num !== null && sealed.includes(c.num));
  if (mine.some((c) => c.kind === 'kept')) return 'STORE_PICKER_EDIT_KEPT';
  if (mine.some((c) => c.kind === 'failed')) return 'STORE_PICKER_EDIT_FAILED';
  if (mine.some((c) => c.kind === 'ready' && c.originalPressed)) return 'STORE_PICKER_ORIGINAL_ON';
  if (mine.length === sealed.length && mine.every((c) => c.kind === 'ready' && !c.busy)) return 'ready';
  return 'pending';
}

export type PublishBanner = 'pending' | 'posted' | 'posted_not_told';

/** The banner after Publish: "Posted. ..." once the Store saw it; "could not be told" means its colleague note failed. */
export function classifyPublishBanner(text: string | null): PublishBanner {
  const t = (text ?? '').trim();
  if (!t.startsWith('Posted')) return 'pending';
  return t.includes('could not be told') ? 'posted_not_told' : 'posted';
}

/** The approved fields the pre-publish check reads, by the label the Store finds each one by. */
export const FORM_FIELDS = ['Year', 'Make', 'Model', 'Mileage', 'Price', 'Description'] as const;
export type FormField = (typeof FORM_FIELDS)[number];

/**
 * One <label> on the create form that holds a <span> whose trimmed text is exactly the field's label: how the Store
 * finds a field (queue-*.js sl/cl/ll and Se in main.ts @0d14a5c). Only the label's own content is read.
 */
export interface FormHit {
  /** W(textContent) of the label's combobox (the label itself when role=combobox, else its [role=combobox]), or null. */
  combo: string | null;
  /** The value of label.querySelector('textarea') ?? label.querySelector('input'), or null when it has neither. */
  value: string | null;
}

/** The create form as read from the page: for each approved field, every label the Store's rule finds for it. */
export type FormRead = Record<FormField, FormHit[]>;

/** The Store's W: whitespace collapsed to one space, then trimmed. */
export const collapseWhitespace = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * Whether a dropdown (Year, Make) shows the expected value, judged on W(combobox.textContent). The Store itself
 * accepts any text that includes the value; that is too loose for the last check before Publish (a text naming two
 * years includes either one), so:
 * - strict: after removing the label word once from the start, the text equals the value (W; letter case ignored when
 *   asked, for Make);
 * - otherwise the Store's includes() must hold AND the text left after removing the value once and the label word once
 *   holds no letter and no digit at all, so no second year, make or any other word can sit next to the value
 *   ("Make: Toyota" and "Toyota Make" match; "Year 2024 2023", "Make Ramblers" for Ram, or "Make Toyota Honda" do not).
 */
export function comboMatches(text: string, label: string, expected: string, ignoreCase: boolean): boolean {
  const norm = (s: string) => (ignoreCase ? collapseWhitespace(s).toLowerCase() : collapseWhitespace(s));
  const t = norm(text);
  const l = norm(label);
  const e = norm(expected);
  if (e === '') return false;
  const rest = l !== '' && t.startsWith(l) ? collapseWhitespace(t.slice(l.length)) : t;
  if (rest === e) return true;
  if (!t.includes(e)) return false;
  const at = rest.indexOf(e);
  if (at < 0) return false;
  let left = `${rest.slice(0, at)} ${rest.slice(at + e.length)}`;
  if (l !== '') left = left.replace(l, ' ');
  return !/[\p{L}\p{N}]/u.test(left);
}

/** The one value the form shows for a field, or undefined when the Store's rule does not find exactly one readable. */
function formValue(form: FormRead, field: FormField): string | undefined {
  const hits = form[field] ?? [];
  const [only] = hits;
  if (hits.length !== 1 || !only) return undefined;
  const v = field === 'Year' || field === 'Make' ? only.combo : only.value;
  return v ?? undefined;
}

/**
 * The mileage the Store 1.3.0 writes for a vehicle: never under 300 (main.ts-*.js: `Math.max(odometer, 300)`), so a new
 * car with 0 miles shows 300 on Facebook's form. MEASURED on the live form 2026-12-04 (package 0, form 300). The
 * pre-publish check expects exactly that number, not the package's.
 */
export const STORE_MIN_MILEAGE = 300;
export function storeMileage(mileage: number): number {
  return Math.max(mileage, STORE_MIN_MILEAGE);
}

/** Which approved fields the form does not show exactly once (unreadable) or shows with another value (diffs). */
export function formDiffs(form: FormRead, pkg: ListingPackage): { unreadable: FormField[]; diffs: FormField[] } {
  const digits = (v: string) => v.replace(/\D/g, '');
  const expectedSha = pkg.expected_description_sha256;
  const rules: Record<FormField, (v: string) => boolean> = {
    Year: (v) => comboMatches(v, 'Year', String(pkg.year), false),
    Make: (v) => comboMatches(v, 'Make', pkg.make, true),
    Model: (v) => modelMatches(v, pkg.model),
    Mileage: (v) => digits(v) === String(storeMileage(pkg.mileage)),
    Price: (v) => digits(v) === String(pkg.price_usd),
    Description: (v) => expectedSha !== undefined && descriptionSha256(v) === expectedSha,
  };
  const checks = FORM_FIELDS.map((f) => [f, formValue(form, f)] as const);
  return {
    unreadable: checks.filter(([, v]) => v === undefined).map(([f]) => f),
    diffs: checks.filter(([f, v]) => v !== undefined && !rules[f](v)).map(([f]) => f),
  };
}

const READ_MAX = 80;
const DESCRIPTION_EDGE = 60;
/** At most this many labels per field are described in a refusal report (a duplicated label lists each one). */
const FORM_HITS_REPORTED = 5;

/** What the check read for one failing field, for the refusal report. Vehicle form values only, cut short. */
export interface FormFieldEvidence {
  /** An approved field, or (cty-2) Location when the package carries a city. */
  field: FormField | 'Location';
  problem: 'unreadable' | 'mismatch';
  /** How many labels the Store's rule found for the field (exactly one is readable). */
  labels_found: number;
  /** Year, Make, Model, Mileage, Price: what the package approved. */
  expected?: string;
  /** Year, Make: each label's combobox W(textContent); the others: each label's field value; at most 80 characters, null when absent. */
  read?: (string | null)[];
  /** Description: the approved hash. */
  expected_sha256?: string | null;
  /** Description: whether any label held a text field. */
  found?: boolean;
  /** Description: for each label, what its text field held. */
  description?: { found: boolean; length: number | null; sha256: string | null; first_60: string | null; last_60: string | null }[];
}

/** The refusal report's entries for every unreadable or mismatched field, in form order. */
export function formEvidence(form: FormRead, pkg: ListingPackage, check: { unreadable: readonly FormField[]; diffs: readonly FormField[] }): FormFieldEvidence[] {
  const expected: Record<Exclude<FormField, 'Description'>, string> = {
    Year: String(pkg.year),
    Make: pkg.make,
    Model: pkg.model,
    Mileage: String(storeMileage(pkg.mileage)),
    Price: String(pkg.price_usd),
  };
  return FORM_FIELDS.filter((f) => check.unreadable.includes(f) || check.diffs.includes(f)).map((field): FormFieldEvidence => {
    const hits = form[field] ?? [];
    const base = { field, problem: check.unreadable.includes(field) ? ('unreadable' as const) : ('mismatch' as const), labels_found: hits.length };
    const shown = hits.slice(0, FORM_HITS_REPORTED);
    if (field === 'Description') {
      return {
        ...base,
        expected_sha256: pkg.expected_description_sha256 ?? null,
        found: hits.some((h) => h.value !== null),
        description: shown.map((h) =>
          h.value === null
            ? { found: false, length: null, sha256: null, first_60: null, last_60: null }
            : {
                found: true,
                length: h.value.replace(/\r\n/g, '\n').trim().length,
                sha256: descriptionSha256(h.value),
                first_60: h.value.slice(0, DESCRIPTION_EDGE),
                last_60: h.value.slice(-DESCRIPTION_EDGE),
              },
        ),
      };
    }
    const combo = field === 'Year' || field === 'Make';
    return { ...base, expected: expected[field], read: shown.map((h) => (combo ? h.combo : h.value)?.slice(0, READ_MAX) ?? null) };
  });
}

/**
 * Reads the create form the way the Store finds its fields: for each approved label, every <label> holding a <span>
 * whose trimmed text equals it; of each, its combobox's W(textContent) and its textarea ?? input value.
 */
export async function readStoreForm(tab: Page): Promise<FormRead> {
  return tab.evaluate((fields: readonly string[]) => {
    // No named helpers in here: a bundler (tsx/esbuild) may inject a __name helper that does not exist in the page.
    const labels = [...document.querySelectorAll('label')];
    const out: Record<string, { combo: string | null; value: string | null }[]> = {};
    for (const f of fields) {
      out[f] = labels
        .filter((l) => [...l.querySelectorAll('span')].some((s) => (s.textContent ?? '').trim() === f))
        .map((l) => {
          const combo = l.getAttribute('role') === 'combobox' ? l : l.querySelector('[role=combobox]');
          const field = (l.querySelector('textarea') ?? l.querySelector('input')) as HTMLTextAreaElement | HTMLInputElement | null;
          return { combo: combo ? (combo.textContent ?? '').replace(/\s+/g, ' ').trim() : null, value: field ? field.value : null };
        });
    }
    return out;
  }, FORM_FIELDS as readonly string[]) as Promise<FormRead>;
}

/**
 * The visible part of the rectangle around every label the Store's rule finds for the approved fields (the create form
 * only: the page header with the account's name and the listing preview stay outside it), or null when none is shown.
 */
async function formBox(tab: Page): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return tab.evaluate((fields: readonly string[]) => {
    const hit = [...document.querySelectorAll('label')].filter((l) => [...l.querySelectorAll('span')].some((s) => fields.includes((s.textContent ?? '').trim())));
    if (hit.length === 0) return null;
    const rs = hit.map((l) => l.getBoundingClientRect());
    const x0 = Math.max(0, Math.min(...rs.map((r) => r.left)));
    const y0 = Math.max(0, Math.min(...rs.map((r) => r.top)));
    const x1 = Math.min(window.innerWidth, Math.max(...rs.map((r) => r.right)));
    const y1 = Math.min(window.innerHeight, Math.max(...rs.map((r) => r.bottom)));
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    return { x: Math.floor(x0), y: Math.floor(y0), width: Math.ceil(x1 - x0), height: Math.ceil(y1 - y0) };
  }, FORM_FIELDS as readonly string[]);
}

/** Where a pre-publish form refusal is recorded, and how long its screenshot may take. */
export interface FormCheckDeps {
  /** The evidence folder (<data dir>/evidence); a refusal writes form-mismatch-<time>/ inside it. */
  evidenceDir: string;
  logger: Logger;
  screenshotMs: number;
}

/** <data dir>/evidence, with the data dir the worker service uses (META_LISTER_DATA_DIR, default data/worker). */
export function defaultEvidenceDir(): string {
  return path.join(path.resolve(process.env['META_LISTER_DATA_DIR'] ?? 'data/worker'), 'evidence');
}

/**
 * Writes what the refused check read: <evidenceDir>/form-mismatch-<time>/ (0700) with report.json and, when the form is
 * on screen, create-form.png, a screenshot of the create tab clipped to the form's labels (both 0600). Nothing from
 * outside the create form: no URL, no cookie, no page header. Logs one line naming the folder. Answers the folder's
 * name, or undefined when writing failed (the refusal stands either way).
 */
async function recordFormRefusal(tab: Page, refusal: string, fields: FormFieldEvidence[], deps: FormCheckDeps): Promise<string | undefined> {
  const at = new Date();
  const name = `form-mismatch-${at.toISOString().replace(/[:.]/g, '')}`;
  const check = refusal.split(':')[0];
  const dir = path.join(deps.evidenceDir, name);
  try {
    mkdirSync(deps.evidenceDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    let screenshot: string | null = null;
    let screenshot_note: string | undefined;
    const box = await formBox(tab).catch(() => null);
    if (!box) screenshot_note = 'no approved field label on screen';
    else {
      const png = await tab.screenshot({ clip: box, type: 'png', timeout: deps.screenshotMs }).catch(() => null);
      if (png) {
        writeFileSync(path.join(dir, 'create-form.png'), png, { mode: 0o600 });
        screenshot = 'create-form.png';
      } else screenshot_note = 'screenshot failed';
    }
    const report = { kind: 'store_form_check_refused', at: at.toISOString(), refusal, fields, screenshot, ...(screenshot_note ? { screenshot_note } : {}) };
    writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    deps.logger.log('warn', 'store form check refused before Publish; evidence written', { check, folder: dir });
    return name;
  } catch {
    deps.logger.log('warn', 'store form check refused before Publish; evidence could not be written', { check, folder: dir });
    return undefined;
  }
}

/** #374: the step names of a create, in order (createListing records the one it was in when it stopped). */
export type CreateStep =
  | 'extension' | 'panel' | 'license' | 'site-grant' | 'vdp-open' | 'vdp-button' | 'vdp-send' | 'settings' | 'fill-row' | 'price' | 'description'
  | 'fill-report-dismiss' | 'fill-click' | 'picker-open' | 'picker-ticks' | 'picker-reset' | 'picker-brush' | 'picker-paint'
  | 'picker-generate' | 'fill-picked' | 'fill-tab' | 'fill-banner' | 'fill-report' | 'colors' | 'location-and-form-check' | 'next' | 'publish-button';

/** At most this many lines of Playwright's call log go into a create-error report, each cut to this many characters. */
const CREATE_ERROR_LOG_LINES = 15;
const CREATE_ERROR_LINE_MAX = 200;

/**
 * #374 (live 2026-12-09: two creates stopped 'TimeoutError' and nothing said where): what a create saw when it stopped
 * before Publish on an error that is not one of its own codes. Writes <evidenceDir>/create-error-<time>/ (0700) with
 * report.json (the step, the error's name, its first line and Playwright's call log, the `redact` texts removed) and,
 * when they are open, store-panel.png (the Store's side panel, its licence parts masked) and create-form.png (the create
 * tab clipped to the form's labels, as recordFormRefusal). All 0600, nothing logged but the step and the folder, nothing
 * sent. Best effort, short timeouts; answers the folder's name or undefined.
 */
export async function recordCreateError(
  step: CreateStep,
  err: unknown,
  pages: { panel?: Page; createTab?: Page },
  deps: FormCheckDeps & { redact?: readonly string[] },
): Promise<string | undefined> {
  const at = new Date();
  const name = `create-error-${at.toISOString().replace(/[:.]/g, '')}`;
  const dir = path.join(deps.evidenceDir, name);
  const error = err instanceof Error ? err.name : typeof err;
  const redact = (t: string) => (deps.redact ?? []).filter((r) => r.trim() !== '').reduce((acc, r) => acc.split(r).join('<account>'), t);
  const shot = async (take: () => Promise<Buffer>): Promise<Buffer | null> => {
    try {
      return await take();
    } catch {
      return null;
    }
  };
  try {
    mkdirSync(deps.evidenceDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const lines = (err instanceof Error ? err.message : '').split('\n');
    const screenshots: string[] = [];
    const notes: string[] = [];
    if (pages.panel && !pages.panel.isClosed()) {
      const panel = pages.panel;
      const png = await shot(() => panel.screenshot({ type: 'png', timeout: deps.screenshotMs, mask: [panel.locator('.license-footer, .key-screen, input[type=password]')] }));
      if (png) {
        writeFileSync(path.join(dir, 'store-panel.png'), png, { mode: 0o600 });
        screenshots.push('store-panel.png');
      } else notes.push('store panel screenshot failed');
    }
    if (pages.createTab && !pages.createTab.isClosed()) {
      const tab = pages.createTab;
      const box = await formBox(tab).catch(() => null);
      const png = box ? await shot(() => tab.screenshot({ clip: box, type: 'png', timeout: deps.screenshotMs })) : null;
      if (png) {
        writeFileSync(path.join(dir, 'create-form.png'), png, { mode: 0o600 });
        screenshots.push('create-form.png');
      } else notes.push(box ? 'create form screenshot failed' : 'create tab open, no form label on screen');
    }
    const report = {
      kind: 'store_create_error_before_publish',
      at: at.toISOString(),
      step,
      error,
      message: redact(lines[0] ?? '').slice(0, CREATE_ERROR_LINE_MAX),
      call_log: lines
        .slice(1)
        .filter((l) => l.trim() !== '' && l.trim() !== 'Call log:')
        .slice(0, CREATE_ERROR_LOG_LINES)
        .map((l) => redact(l.trim()).slice(0, CREATE_ERROR_LINE_MAX)),
      screenshots,
      ...(notes.length > 0 ? { notes } : {}),
    };
    writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    deps.logger.log('warn', 'store create stopped before Publish; evidence written', { step, error, folder: dir });
    return name;
  } catch {
    deps.logger.log('warn', 'store create stopped before Publish; evidence could not be written', { step, error, folder: dir });
    return undefined;
  }
}

/**
 * The last check before Publish: the form Facebook shows must match the approved package, read the way the Store finds
 * its fields. A refusal (STORE_FORM_UNREADABLE first, then STORE_FORM_MISMATCH) records what was read
 * (recordFormRefusal) and is always ActionDefiniteFailureError: nothing was published, so the job ends FAILED_NOT_SENT.
 * Its detail names the evidence folder only, never page text.
 */
export async function checkStoreForm(tab: Page, pkg: ListingPackage, deps: FormCheckDeps): Promise<void> {
  const form = await readStoreForm(tab);
  const check = formDiffs(form, pkg);
  let refusal =
    check.unreadable.length > 0
      ? `STORE_FORM_UNREADABLE:${check.unreadable.join(',')}`
      : check.diffs.length > 0
        ? `STORE_FORM_MISMATCH:${check.diffs.join(',')}`
        : undefined;
  let evidence = (): FormFieldEvidence[] => formEvidence(form, pkg, check);
  // cty-2 (D46): with a city in the package the Location field must show exactly that city (locationMatches). Without
  // one, Location is never read here: exactly the check as it was.
  if (refusal === undefined && pkg.location !== undefined) {
    const city = pkg.location;
    const shown = await readLocationValues(tab);
    const [only] = shown;
    // D60: when the AI fallback set the Location, the control it confirmed is read again here; it must show the
    // city's town. Without a confirmed control, exactly the check as it was.
    const assisted = await confirmedLocationValue(tab);
    const assistedOk = assisted !== undefined && sameTown(assisted, city);
    if (!assistedOk && (shown.length !== 1 || only === undefined || !locationMatches(only, city))) {
      refusal = STORE_LOCATION_MISMATCH;
      evidence = () => [
        { field: 'Location', problem: 'mismatch', labels_found: shown.length, expected: city, read: shown.slice(0, FORM_HITS_REPORTED).map((v) => v.slice(0, READ_MAX)) },
      ];
    }
  }
  if (refusal === undefined) return;
  let folder: string | undefined;
  try {
    folder = await recordFormRefusal(tab, refusal, evidence(), deps);
  } catch {
    folder = undefined;
  }
  throw new ActionDefiniteFailureError(refusal, folder);
}

/*
 * cty-2 (owner decision D46): the listing city, typed into the create form's Location field.
 *
 * The Store 1.3.0 never fills Location. It finds the field (queue-*.js dl @0d14a5c) as the input of a <label> holding a
 * <span> whose trimmed text is exactly 'Location' (Spanish 'Ubicación'), or else input[aria-label="Location"]; the
 * operator finds it the same way. With a city in the package, after the Store's fill and before the pre-publish check:
 * clear the field, type the city key by key, wait for the suggestion list ([role=listbox] [role=option]) and click the
 * one suggestion whose first line is the city (pickLocationSuggestion), typing the town alone when the full city brings
 * none (#413); no field, no such suggestion, or two equal ones
 * stop the job before Publish (STORE_LOCATION_NOT_FOUND). The pre-publish check then requires the field to show that
 * city (STORE_LOCATION_MISMATCH). Both are definite failures: nothing was published, the job ends FAILED_NOT_SENT.
 * Without a city in the package the field is never touched or read.
 *
 * UNVERIFIED: Facebook's real Location field (its markup, its suggestion list, what it writes back after a pick) is
 * proven only on the controlled fake (test/fixtures/facebook-fake). The first live post with a city needs the owner's
 * approval of that exact payload (pil-3 gate), like every live post.
 */
export const LOCATION_LABELS = ['Location', 'Ubicación'] as const;
/** No single Location field, or no suggestion that is the package city: refused before Publish. */
export const STORE_LOCATION_NOT_FOUND = 'STORE_LOCATION_NOT_FOUND';
/** The pre-publish check found the Location field showing another city than the package's: refused before Publish. */
export const STORE_LOCATION_MISMATCH = 'STORE_LOCATION_MISMATCH';
const LOCATION_MAX = 80;

/** A city the operator may type: a non-empty string of at most 80 characters (the cloud's CITY_LABEL is stricter). */
function isLocationLabel(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && v.trim().length <= LOCATION_MAX;
}

/** Letter case, accents, repeated spaces and the spacing around commas folded away. */
export function normalizeLocation(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Whether a shown text (the field's value or a suggestion's first line) is the package city: equal after
 * normalizeLocation, or, for a city written without a region ('Austin'), equal to the text before the first comma
 * ('Austin, Texas'). Empty texts never match.
 */
export function locationMatches(shown: string, city: string): boolean {
  const s = normalizeLocation(shown);
  const c = normalizeLocation(city);
  if (s === '' || c === '') return false;
  if (s === c) return true;
  return !c.includes(',') && (s.split(',')[0] ?? '').trim() === c;
}

/**
 * The suggestion to click, by the suggestions' first lines: the one exact match, else the one region match
 * (locationMatches); undefined when none, or when two suggestions tie (two exact, or no exact and two region matches).
 */
export function pickLocationSuggestion(firstLines: readonly string[], city: string): number | undefined {
  const c = normalizeLocation(city);
  if (c === '') return undefined;
  const exact = firstLines.flatMap((l, i) => (normalizeLocation(l) === c ? [i] : []));
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
  const loose = firstLines.flatMap((l, i) => (locationMatches(l, city) ? [i] : []));
  return loose.length === 1 ? loose[0] : undefined;
}

/** In the page: every Location input found the Store's way (labels first, then aria-label), each once. */
const LOCATION_INPUTS_SRC = `(function (labels) {
  var out = [];
  var ls = document.querySelectorAll('label');
  for (var i = 0; i < ls.length; i++) {
    var spans = ls[i].querySelectorAll('span');
    for (var j = 0; j < spans.length; j++) {
      if (labels.indexOf((spans[j].textContent || '').trim()) >= 0) {
        var inp = ls[i].querySelector('input');
        if (inp && out.indexOf(inp) < 0) out.push(inp);
        break;
      }
    }
  }
  if (out.length === 0) {
    for (var k = 0; k < labels.length; k++) {
      var a = document.querySelectorAll('input[aria-label="' + labels[k] + '"]');
      for (var m = 0; m < a.length; m++) if (out.indexOf(a[m]) < 0) out.push(a[m]);
    }
  }
  return out;
})(${JSON.stringify(LOCATION_LABELS)})`;

/** The value of every Location input on the page (normally exactly one). */
async function readLocationValues(tab: Page): Promise<string[]> {
  return tab.evaluate(`${LOCATION_INPUTS_SRC}.map(function (i) { return i.value; })`) as Promise<string[]>;
}

/**
 * In the page: every visible suggestion of an open list, each once. Seen live 2026-12-04 (the AI fallback's record of
 * the real form): each suggestion is an li[role=option] that holds a div[role=option] with the same text, so the city
 * came up twice and no pick was made. An option inside another option is the same suggestion: only the outer one counts.
 */
const SUGGESTIONS_SRC = `[].slice.call(document.querySelectorAll('[role="listbox"] [role="option"]')).filter(function (o) {
  var r = o.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && !(o.parentElement && o.parentElement.closest('[role="option"]'));
})`;
/** In the page, for one suggestion o: its first non-empty line. */
const FIRST_LINE_SRC = `(o.innerText || '').split('\\n').map(function (l) { return l.trim(); }).filter(function (l) { return l !== ''; })[0] || ''`;

/**
 * Clicks an option of an open list. false: the page redrew the list before the click landed (live 2026-12-09 23:02Z,
 * 'Element is not attached to the DOM'), so nothing was clicked and the caller reads the list again.
 */
async function clickOption(option: ElementHandle<HTMLElement>, timeout: number): Promise<boolean> {
  try {
    await option.click({ timeout });
    return true;
  } catch (err) {
    if (err instanceof Error && /not attached to the DOM/i.test(err.message)) return false;
    throw err;
  }
}

/**
 * #423: why one try at the pick ended without a click, as logged in 'store form: location pick ended'. 'no-options':
 * the last read found no suggestion. 'no-match': suggestions, none of them the city. 'two-matches': two or more fit.
 * 'click-failed': the suggestion was found and not clicked (`error`: the error's name such as TimeoutError, 'detached'
 * for a list redrawn under the click, 'option-gone' or 'option-changed' for a list that changed after the read).
 * 'late-list': the city became pickable only after the wait (`afterMs` later); it is not clicked then.
 */
export type LocationPickEnd = 'no-options' | 'no-match' | 'two-matches' | 'click-failed' | 'late-list';
const PICK_LOG_LINES = 8;
const PICK_LOG_CHARS = 60;
/** How long after a failed last try the list is still watched, only to tell 'late-list' from the other reasons. */
const PICK_LATE_MS = 2_000;

/** The suggestions' first lines as the log carries them: the first 8, each cut to 60 characters. They are place names. */
export function locationLinesForLog(firstLines: readonly string[]): string[] {
  return firstLines.slice(0, PICK_LOG_LINES).map((l) => l.slice(0, PICK_LOG_CHARS));
}

export interface LocationDeps {
  /** How long the suggestion list may take to offer the city, and the field to show it after the pick. */
  locationMs: number;
  pollMs: number;
  /** D60: the account whose create this is. With it (and the fallback on) a Location step that finds nothing asks the AI fallback. */
  assistAccountId?: string;
}

/**
 * Types the package city into the Location field and picks its suggestion. Every failure is a definite
 * STORE_LOCATION_NOT_FOUND (nothing published). The field's final value is judged by the pre-publish check.
 *
 * #413 (live 2026-12-09 and 12-10): on some accounts the form offers nothing for "Fairview, Texas" and the right entry
 * for "Fairview". So when the full city brings no match, the town alone is typed; the entry picked must still be the
 * full city, never the same town in another state.
 */
export async function setStoreLocation(tab: Page, city: string, deps: LocationDeps & { logger?: Logger }): Promise<void> {
  // #374 (live 2026-12-09, two creates stopped TimeoutError before Publish): a field or suggestion that never takes the
  // click or the keys is a Location control the step could not use, STORE_LOCATION_NOT_FOUND like no control at all, so
  // the AI fallback (D60) may try and the stop names the step.
  const usable = async (act: () => Promise<unknown>): Promise<void> => {
    try {
      await act();
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') fail(STORE_LOCATION_NOT_FOUND);
      throw err;
    }
  };
  const inputs = await tab.evaluateHandle(LOCATION_INPUTS_SRC);
  try {
    if ((await inputs.evaluate((a) => (a as unknown[]).length)) !== 1) fail(STORE_LOCATION_NOT_FOUND);
    const input = (await inputs.evaluateHandle((a) => (a as unknown[])[0])).asElement() as ElementHandle<HTMLInputElement> | null;
    if (!input) fail(STORE_LOCATION_NOT_FOUND);
    // Key by key, as a person types, so the field's own suggestion search runs.
    const type = async (text: string): Promise<void> => {
      await usable(() => input.click({ timeout: deps.locationMs }));
      await usable(() => input.fill('', { timeout: deps.locationMs }));
      await usable(() => input.type(text, { delay: 40, timeout: deps.locationMs }));
    };
    const readLines = async (): Promise<string[]> => (await tab.evaluate(`${SUGGESTIONS_SRC}.map(function (o) { return ${FIRST_LINE_SRC}; })`)) as string[];
    // #423: how the try under way stands, kept only for the log line of a try that ends without a click.
    let end: { reason: LocationPickEnd; lines: string[]; error?: string; afterMs?: number } = { reason: 'no-options', lines: [] };
    const notClicked = (lines: string[], error: string): undefined => {
      end = { reason: 'click-failed', lines, error };
      return undefined;
    };
    const ended = (typed: string): void => {
      const { reason, lines, ...more } = end;
      deps.logger?.log('info', 'store form: location pick ended', { city, typed, reason, ...more, options: lines.length, firstLines: locationLinesForLog(lines) });
    };
    /** One try at the pick for the text just typed. `last`: no other try follows, so a list that comes late is looked for. */
    const pick = async (typed: string, last: boolean): Promise<boolean> => {
      end = { reason: 'no-options', lines: [] };
      const clicked = await until(
        async () => {
          const lines = await readLines();
          const at = pickLocationSuggestion(lines, city);
          if (at === undefined) {
            const fits = lines.filter((l) => locationMatches(l, city)).length;
            end = { reason: lines.length === 0 ? 'no-options' : fits === 0 ? 'no-match' : 'two-matches', lines };
            return undefined;
          }
          const option = (await tab.evaluateHandle(`${SUGGESTIONS_SRC}[${at}]`)).asElement() as ElementHandle<HTMLElement> | null;
          if (!option) return notClicked(lines, 'option-gone');
          // The list may have changed between the read and now: the option clicked must still be the city.
          const first = await option.evaluate((o) => (o.innerText || '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '');
          if (!locationMatches(first, city)) return notClicked(lines, 'option-changed');
          let clicked = false;
          await usable(async () => {
            try {
              clicked = await clickOption(option, deps.locationMs);
            } catch (err) {
              // The click's own failure ends the whole step here: say so before it does.
              notClicked(lines, err instanceof Error ? err.name : 'unknown');
              ended(typed);
              throw err;
            }
          });
          return clicked ? (true as const) : notClicked(lines, 'detached');
        },
        deps.locationMs,
        deps.pollMs,
      );
      if (clicked) return true;
      if (last && end.reason !== 'click-failed') {
        // Nothing is clicked any more. This look only tells a list that came after the wait from one that never came.
        const waited = Date.now();
        const late = await until(
          async () => {
            const lines = await readLines();
            return pickLocationSuggestion(lines, city) === undefined ? undefined : lines;
          },
          Math.min(deps.locationMs, PICK_LATE_MS),
          deps.pollMs,
        );
        if (late) end = { reason: 'late-list', lines: late, afterMs: Date.now() - waited };
      }
      ended(typed);
      return false;
    };
    const town = (city.split(',')[0] ?? '').trim();
    const byTown = town !== '' && town !== city.trim();
    await type(city.trim());
    if (!(await pick(city.trim(), !byTown))) {
      if (!byTown) fail(STORE_LOCATION_NOT_FOUND);
      await type(town);
      if (!(await pick(town, true))) fail(STORE_LOCATION_NOT_FOUND);
      deps.logger?.log('info', 'store form: location found by the town', { city });
    }
    // A moment for the field to show the pick; the pre-publish check decides either way.
    await until(
      async () => {
        const shown = await readLocationValues(tab);
        return shown.length === 1 && locationMatches(shown[0] ?? '', city) ? true : undefined;
      },
      Math.min(deps.locationMs, 2_000),
      deps.pollMs,
    );
  } finally {
    await inputs.dispose().catch(() => undefined);
  }
}

/**
 * #374: the dealer's color names of one queued car, from the Store's own queue entry ('vehicleQueue', queue-*.js Jl
 * @0d14a5c). Read only, and only that key: the licence is another key and is never asked for here. Empty on any doubt.
 */
export async function queuedColors(panel: Page, vin: string): Promise<{ exterior?: string; interior?: string }> {
  try {
    return await panel.evaluate(async (v: string) => {
      const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
      const queue = (await c.storage.local.get('vehicleQueue'))['vehicleQueue'] as Record<string, { vehicle?: Record<string, unknown> } | undefined> | undefined;
      const car = queue?.[v]?.vehicle;
      const out: { exterior?: string; interior?: string } = {};
      if (typeof car?.['exteriorColor'] === 'string') out.exterior = car['exteriorColor'];
      if (typeof car?.['interiorColor'] === 'string') out.interior = car['interiorColor'];
      return out;
    }, vin);
  } catch {
    return {};
  }
}

/** The most a row's price may be under the approved one and still be the same price without the dealership's fee. */
export const STORE_FEE_MAX_USD = 500;
/** The Store did not save the approved price in its row: refused before Fill. */
export const STORE_PRICE_NOT_SET = 'STORE_PRICE_NOT_SET';

/**
 * #374, D79: the approved price includes the documentary fee, and the Store 1.3.0 prices a used car without it (its
 * dealer.com reader takes askingPrice for a used car, internetPrice for a new one), so every used car stopped at the form
 * check (live 2026-12-04: form $57,856, approved $58,081). The row's own price box ("The listing uses this number") gets
 * the approved price before Fill, when the website's price (the queue entry's, read fresh from the page) is the approved
 * one less at most a fee. Any other price is left for the form check to refuse, because the website's price then moved
 * since the package was approved. The Store keeps a typed price when the same car is sent again, so one left over from a
 * create that stopped is replaced: by the approved price, or by the website's own when that is the one to be judged.
 */
export async function setRowPrice(panel: Page, vin: string, price: number, timing: Pick<StoreUiTiming, 'uiMs' | 'pollMs'>, logger: Logger): Promise<void> {
  const row = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"]`).filter({ has: panel.locator('[data-action="fill"]') });
  const box = row.locator('input[data-field="manualPrice"]');
  if ((await box.count()) !== 1) return;
  // A queue that cannot be read changes nothing: the form check judges the price as it is.
  const queued = async (): Promise<{ site?: unknown; typed?: unknown }> => {
    try {
      return await panel.evaluate(async (v: string) => {
        const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
        const queue = (await c.storage.local.get('vehicleQueue'))['vehicleQueue'] as Record<string, { vehicle?: { price?: unknown }; manualPrice?: unknown } | undefined> | undefined;
        return { site: queue?.[v]?.vehicle?.price, typed: queue?.[v]?.manualPrice };
      }, vin);
    } catch {
      return {};
    }
  };
  const { site, typed } = await queued();
  if (typeof site !== 'number' || !Number.isInteger(site) || site <= 0) return;
  const target = site <= price && price - site <= STORE_FEE_MAX_USD ? price : site;
  if ((typed ?? site) === target) return;
  await box.fill(String(target), { timeout: timing.uiMs });
  // Leaving the box makes the Store draw the row again; done here, so it does not happen under the click on Fill.
  await box.blur({ timeout: timing.uiMs });
  const saved = await until(
    async () => {
      const now = await queued();
      return (now.typed ?? now.site) === target ? true : undefined;
    },
    timing.uiMs,
    timing.pollMs,
  );
  if (!saved) fail(STORE_PRICE_NOT_SET);
  logger.log('info', 'store row: price set', { site_price: site, price: target });
}

const COLOR_FIELDS: readonly (readonly [label: string, part: CarPart])[] = [
  ['Exterior color', 'exterior'],
  ['Interior color', 'interior'],
];
/** No color could be given for these fields and Facebook keeps Next disabled: refused before Publish. */
export const STORE_COLOR_NOT_KNOWN = 'STORE_COLOR_NOT_KNOWN';

/**
 * #374: fills the color dropdowns the Store left empty (src/shared/vehicle-colors.ts). A dropdown that shows a color is never
 * touched, and a form without the dropdown is left as it is. Answers the fields still empty: a name that is not known, or
 * a dropdown that did not take the color. Whether Facebook lets the form go on without them is judged at Next.
 */
export async function fillMissingColors(
  tab: Page,
  car: { make: string; exterior?: string | undefined; interior?: string | undefined },
  deps: Pick<FormCheckDeps, 'logger' | 'screenshotMs'> & { pollMs: number },
): Promise<string[]> {
  const left: string[] = [];
  for (const [label, part] of COLOR_FIELDS) {
    // The Store's own rule for a field: a <label> holding a <span> whose trimmed text is exactly the label.
    const read = async (): Promise<string[]> =>
      tab.evaluate(
        (f: string) =>
          [...document.querySelectorAll('label')]
            .filter((l) => [...l.querySelectorAll('span')].some((s) => (s.textContent ?? '').trim() === f))
            .map((l) => ((l.getAttribute('role') === 'combobox' ? l : l.querySelector('[role=combobox]'))?.textContent ?? '').replace(/\s+/g, ' ').trim()),
        label,
      );
    const hits = await read();
    if (hits.length === 0) continue;
    if (hits.length === 1 && hits[0] !== '' && hits[0] !== label) continue;
    const name = car[part];
    const color = hits.length === 1 ? facebookColor(car.make, part, name) : undefined;
    if (color === undefined) {
      deps.logger.log('warn', 'store form: color not known', { field: label, name: (name ?? '').slice(0, READ_MAX) });
      left.push(label);
      continue;
    }
    const box = tab.locator('label').filter({ has: tab.locator(`span:text-is("${label}")`) });
    await box.first().click({ timeout: deps.screenshotMs });
    const picked = await until(
      async () => {
        const lines = (await tab.evaluate(`${SUGGESTIONS_SRC}.map(function (o) { return ${FIRST_LINE_SRC}; })`)) as string[];
        const n = lines.findIndex((l) => l.toLowerCase() === color.toLowerCase());
        if (n < 0) return undefined;
        const option = (await tab.evaluateHandle(`${SUGGESTIONS_SRC}[${n}]`)).asElement() as ElementHandle<HTMLElement> | null;
        // The list may have changed between the read and now: the option clicked must still be the color.
        if (!option || collapseWhitespace(await option.evaluate((o) => o.innerText || '')).toLowerCase() !== color.toLowerCase()) return undefined;
        return (await clickOption(option, deps.screenshotMs)) ? true : undefined;
      },
      deps.screenshotMs,
      deps.pollMs,
    );
    const shows = picked
      ? await until(async () => {
          const now = await read();
          return now.length === 1 && comboMatches(now[0] ?? '', label, color, true) ? true : undefined;
        }, deps.screenshotMs, deps.pollMs)
      : undefined;
    if (shows) deps.logger.log('info', 'store form: color set', { field: label, name: (name ?? '').slice(0, READ_MAX), color });
    else {
      deps.logger.log('warn', 'store form: color not taken', { field: label, color, offered: picked === true });
      left.push(label);
    }
  }
  return left;
}

/**
 * Presses Next. With a color still missing (fillMissingColors) and Next kept disabled, the refusal names the color
 * fields instead of a bare timeout; a form that lets Next through without them goes on.
 */
export async function pressNext(tab: Page, colorsLeft: readonly string[], timing: Pick<StoreUiTiming, 'uiMs' | 'pollMs'>): Promise<void> {
  const next = tab.locator('[role="button"][aria-label="Next"]');
  if ((await next.count()) !== 1) fail('STORE_PUBLISH_NOT_AVAILABLE');
  if (colorsLeft.length > 0) {
    const open = await until(async () => ((await next.getAttribute('aria-disabled')) === 'true' ? undefined : true), timing.uiMs, timing.pollMs);
    if (!open) fail(`${STORE_COLOR_NOT_KNOWN}:${colorsLeft.join(',')}`);
  }
  await next.click({ timeout: timing.uiMs });
}

/**
 * Everything between the Store's fill and the Publish click: with a city in the package the Location step
 * (setStoreLocation), then the pre-publish check (checkStoreForm, with Location when a city is set). Without a city,
 * Location is never touched: exactly checkStoreForm as before.
 */
export async function prepareFormForPublish(tab: Page, pkg: ListingPackage, deps: FormCheckDeps & LocationDeps): Promise<void> {
  if (pkg.location !== undefined) {
    if (!isLocationLabel(pkg.location)) fail('STORE_LOCATION_INVALID');
    try {
      await setStoreLocation(tab, pkg.location, deps);
    } catch (err) {
      // D60: the scripted step found no Location control or no suggestion. With the AI fallback on, ask it; when it
      // does not finish (off, refused, unsure), stop exactly as before. checkStoreForm still judges the result.
      if (!(err instanceof ActionDefiniteFailureError) || err.reason !== STORE_LOCATION_NOT_FOUND || deps.assistAccountId === undefined) throw err;
      const assisted = await assistSetLocation(tab, pkg.location, { accountId: deps.assistAccountId, evidenceDir: deps.evidenceDir, logger: deps.logger, uiMs: deps.screenshotMs });
      if (!assisted) throw err;
    }
  }
  await checkStoreForm(tab, pkg, deps);
}

/** Where a selling-page read without a match is recorded (task str-8); `redact` names texts (the account's handle) never written. */
export interface SellingEvidenceDeps extends FormCheckDeps {
  redact?: readonly string[];
  /** Task str-9: called once when a read of the selling page shows Facebook's identity hold (identityHold). */
  onIdentityHold?: () => void;
}

/**
 * Task str-10: what the lookup of a listing id on the account's own profile page saw (profileListingId): whether the
 * selling page linked exactly one own profile, the profile read's state, its item links and its matching cards. Never
 * the profile's path or number.
 */
export interface ProfileLookupNote {
  link_found: boolean;
  state?: string;
  item_links?: number;
  matches?: number;
  /** What the profile's item cards showed (title and price, never an id), at most 30: why nothing matched. */
  cards?: { title: string; price: number | null }[];
  /** Task fix-listing-id-from-opened-card: what opening the account's own card on the selling page showed. */
  opened?: OpenedCardNote;
}

/** What the selling page showed after the one matching card was opened. Shapes and counts only, never an id. */
export interface OpenedCardNote {
  state: 'no_card' | 'click_failed' | 'no_id' | 'several_ids' | 'item_unreadable' | 'item_differs' | 'ok';
  path_shape?: string;
  query_keys?: string[];
  dialogs?: number;
  item_links?: number;
  /** Which fields the item page showed (names only). */
  item_fields?: string[];
}

/** What else a selling-page read saw, written into its report (task str-9; the profile lookup since task str-10). */
export interface SellingReadNotes {
  identity_hold?: boolean;
  profile?: ProfileLookupNote;
}

/** At most this many cards are reported, each with at most SELLING_TEXT_MAX characters of its text. */
const SELLING_EVIDENCE_CARDS = 20;
const SELLING_TEXT_MAX = 120;
/** Task str-10: at most this many price-anchored cards are reported, each with at most SELLING_PRICE_CARD_LINES lines. */
const SELLING_PRICE_CARDS = 3;
const SELLING_PRICE_CARD_LINES = 8;

/**
 * What the page held, read the way readSellingCards reads it (facebook_page_read.ts), for the evidence only: the counts
 * of the selectors it uses, and for each item link (at most `max`) the card it climbs to, with the lines, prices and
 * title it would parse and the first characters of the card's text. Links are reported as path shapes only (no
 * origin, no query, digits as '#'). Nothing outside [role="main"] (or the body without one) is read. The region is the
 * cards' box, else the main region's, inside the viewport. Plain JavaScript, like SNAPSHOT_SRC.
 *
 * Task str-10, price_cards: for at most `priceCards` price lines, the card readSellingCards' second shape climbs to
 * (the highest ancestor holding exactly one price line) as a sanitized skeleton, from the price line up to that card:
 * per element its tag, role, aria-label (at most 40 characters, digit runs masked), attribute NAMES only (no value) and
 * for a link its path shape; then at most `priceLines` of the card's lines around its price (at most `text` characters
 * each, runs of six or more digits masked) and whether a "Listed on" line is among them. When no item-link card has a
 * box, the region is these cards' box.
 */
const SELLING_EVIDENCE_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/ /g, ' ').replace(/\s+/g, ' ').trim(); };
  var shape = function (href) {
    var p = '';
    try { p = new URL(href, location.href).pathname; } catch (e) { p = ''; }
    return p.replace(/\d/g, '#').slice(0, 200);
  };
  var ITEM = 'a[href*="/marketplace/item/"]';
  var ITEM_HREF_RE = /\/marketplace\/item\/(\d{5,30})\//;
  var main = document.querySelector('[role="main"]');
  var root = main || document.body;
  var count = function (r, sel) { return r ? r.querySelectorAll(sel).length : 0; };
  var selectors = {};
  selectors['[role="main"]'] = count(document, '[role="main"]');
  selectors['input[type="password"]'] = count(document, 'input[type="password"]');
  selectors['span[dir="auto"]'] = count(root, 'span[dir="auto"]');
  selectors[ITEM] = count(root, ITEM);
  var extra = {};
  var EXTRA = ['a[href]', 'a[href*="/marketplace/"]', '[role="listitem"]', '[role="article"]', '[role="row"]', '[role="button"]', '[aria-label]', 'img', 'h1', 'h2'];
  for (var e = 0; e < EXTRA.length; e++) extra[EXTRA[e]] = count(root, EXTRA[e]);
  var hrefId = function (a) { var m = ITEM_HREF_RE.exec(a.getAttribute('href') || ''); return m ? m[1] : null; };
  var keyOf = function (a) { var id = hrefId(a); return id !== null ? 'id:' + id : 'shape:' + shape(a.getAttribute('href') || ''); };
  var holdsOther = function (el, key, byId) {
    var as = el.querySelectorAll(ITEM);
    for (var k = 0; k < as.length; k++) {
      if (byId && hrefId(as[k]) === null) continue;
      if (keyOf(as[k]) !== key) return true;
    }
    return false;
  };
  var lines = function (r) {
    var out = [];
    var els = r.querySelectorAll('span[dir="auto"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var outer = el.parentElement ? el.parentElement.closest('span[dir="auto"]') : null;
      if (outer && r.contains(outer)) continue;
      var t = clean(el.textContent);
      if (t) out.push(t);
    }
    return out;
  };
  var PRICE_RE = /^\$\s?(\d{1,3}(?:,\d{3})+|\d+)$/;
  var cards = [];
  var rects = [];
  var seen = {};
  var anchors = root ? root.querySelectorAll(ITEM) : [];
  for (var i = 0; i < anchors.length && cards.length < arg.max; i++) {
    var a = anchors[i];
    var key = keyOf(a);
    if (seen[key]) continue;
    seen[key] = true;
    var id = hrefId(a);
    var card = a;
    var up = card.parentElement;
    while (up && up !== root && root.contains(up) && !holdsOther(up, key, id !== null)) { card = up; up = up.parentElement; }
    var ls = lines(card);
    var prices = [];
    var rest = [];
    for (var j = 0; j < ls.length; j++) {
      var m = PRICE_RE.exec(ls[j]);
      if (!m) rest.push(ls[j]);
      else { var pr = Number(m[1].replace(/,/g, '')); if (prices.indexOf(pr) < 0) prices.push(pr); }
    }
    cards.push({
      href_shape: shape(a.getAttribute('href') || ''),
      id_shape: id === null ? null : id.replace(/\d/g, '#'),
      lines: ls.length,
      prices: prices.slice(0, 5),
      title: rest.length > 0 ? rest[0].slice(0, arg.text) : null,
      kept: id !== null && prices.length === 1 && rest.length > 0,
      text: clean(card.innerText).slice(0, arg.text)
    });
    var r = card.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) rects.push(r);
  }
  var mask = function (s) { return s.replace(/\d{6,}/g, '#'); };
  var lineEls = function (r) {
    var out = [];
    var els = r.querySelectorAll('span[dir="auto"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var outer = el.parentElement ? el.parentElement.closest('span[dir="auto"]') : null;
      if (outer && r.contains(outer)) continue;
      if (clean(el.textContent)) out.push(el);
    }
    return out;
  };
  var skeleton = function (el) {
    var names = [];
    for (var n = 0; n < el.attributes.length && names.length < 12; n++) names.push(String(el.attributes[n].name).slice(0, 40));
    names.sort();
    var d = { tag: el.tagName.toLowerCase(), attrs: names };
    var role = el.getAttribute('role');
    if (role) d.role = clean(role).slice(0, 40);
    var label = el.getAttribute('aria-label');
    if (label) d.aria_label = mask(clean(label)).replace(/\d/g, '#').slice(0, 40);
    if (el.tagName === 'A' && el.getAttribute('href')) d.href_shape = shape(el.getAttribute('href') || '');
    return d;
  };
  var priceEls = [];
  var allLines = root ? lineEls(root) : [];
  for (var pl = 0; pl < allLines.length; pl++) if (PRICE_RE.test(clean(allLines[pl].textContent))) priceEls.push(allLines[pl]);
  var priceLinesIn = function (el) { var n = 0; for (var k = 0; k < priceEls.length; k++) if (el.contains(priceEls[k])) n++; return n; };
  var priceCards = [];
  var priceRects = [];
  for (var pc = 0; pc < priceEls.length && priceCards.length < arg.priceCards; pc++) {
    var box = priceEls[pc];
    var chain = [skeleton(box)];
    var above = box.parentElement;
    while (above && above !== root && root.contains(above) && priceLinesIn(above) === 1) { box = above; if (chain.length < 30) chain.push(skeleton(box)); above = above.parentElement; }
    var bl = lineEls(box);
    var at = bl.indexOf(priceEls[pc]);
    var start = Math.max(0, at - 4);
    var shown = [];
    var listed = false;
    for (var b = 0; b < bl.length; b++) {
      var bt = clean(bl[b].textContent);
      if (/listed on/i.test(bt)) listed = true;
      if (b >= start && shown.length < arg.priceLines) shown.push(mask(bt).slice(0, arg.text));
    }
    priceCards.push({ chain: chain, lines: shown, price_line: at - start, listed_on: listed });
    var pr2 = box.getBoundingClientRect();
    if (pr2.width > 0 && pr2.height > 0) priceRects.push(pr2);
  }
  var links = [];
  var mk = root ? root.querySelectorAll('a[href*="/marketplace/"]') : [];
  for (var l = 0; l < mk.length && links.length < arg.max; l++) {
    var s = shape(mk[l].getAttribute('href') || '');
    if (links.indexOf(s) < 0) links.push(s);
  }
  var from = null;
  if (rects.length > 0) from = 'cards';
  else if (priceRects.length > 0) { rects = priceRects; from = 'price_cards'; }
  else if (main) { var mr = main.getBoundingClientRect(); if (mr.width > 0 && mr.height > 0) { rects.push(mr); from = 'main'; } }
  var region = null;
  if (rects.length > 0) {
    var x0 = Math.max(0, Math.min.apply(null, rects.map(function (q) { return q.left; })));
    var y0 = Math.max(0, Math.min.apply(null, rects.map(function (q) { return q.top; })));
    var x1 = Math.min(window.innerWidth, Math.max.apply(null, rects.map(function (q) { return q.right; })));
    var y1 = Math.min(window.innerHeight, Math.max.apply(null, rects.map(function (q) { return q.bottom; })));
    if (x1 - x0 >= 1 && y1 - y0 >= 1) region = { x: Math.floor(x0), y: Math.floor(y0), width: Math.ceil(x1 - x0), height: Math.ceil(y1 - y0) };
  }
  if (region === null) from = null;
  return {
    path_shape: location.pathname.replace(/\d/g, '#').slice(0, 200),
    main_found: main !== null,
    selectors: selectors,
    extra_counts: extra,
    item_links: count(document, ITEM),
    cards: cards,
    price_cards: priceCards,
    marketplace_link_shapes: links,
    region_from: from,
    region: region
  };
})`;

/** Page regions that may hold the account's name or messages: painted over in the screenshot even inside the clip. */
const SELLING_EVIDENCE_MASK = '[role="banner"], [role="navigation"], [role="complementary"], [role="dialog"]';

/** Every string in `v` with each redacted text (any case) replaced by '[account]'. */
function scrubTexts<T>(v: T, redact: readonly string[]): T {
  const words = redact.map((w) => w.trim()).filter((w) => w.length >= 2);
  if (words.length === 0) return v;
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return x.replace(re, '[account]');
    if (Array.isArray(x)) return x.map(walk);
    if (isRecord(x)) return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    return x;
  };
  return walk(v) as T;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A promise's value, or undefined once `ms` passed or it failed. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  const ac = new AbortController();
  try {
    return await Promise.race([p.catch(() => undefined), sleep(ms, undefined, { signal: ac.signal }).catch(() => undefined)]);
  } finally {
    ac.abort();
  }
}

/** What captureSellingPage saw: SELLING_EVIDENCE_SRC's answer and the clipped, masked screenshot, or why there is none. */
export interface SellingCapture {
  seen: Record<string, unknown> | null;
  png: Buffer | null;
  note?: string;
}

/**
 * The selling page as recordSellingRead reports it, read now (task str-10: before a profile lookup leaves the page).
 * Read only; never throws.
 */
export async function captureSellingPage(page: Page, deps: Pick<SellingEvidenceDeps, 'screenshotMs'>): Promise<SellingCapture> {
  try {
    const seen = page.isClosed()
      ? undefined
      : await within(
          page.evaluate(
            `(${SELLING_EVIDENCE_SRC})(${JSON.stringify({ max: SELLING_EVIDENCE_CARDS, text: SELLING_TEXT_MAX, priceCards: SELLING_PRICE_CARDS, priceLines: SELLING_PRICE_CARD_LINES })})`,
          ),
          deps.screenshotMs,
        );
    const pageSeen = isRecord(seen) ? seen : null;
    const region = pageSeen && isRecord(pageSeen['region']) ? (pageSeen['region'] as { x: number; y: number; width: number; height: number }) : null;
    if (!region) return { seen: pageSeen, png: null, note: pageSeen ? 'no listing region on screen' : 'page not readable' };
    const png = await page
      .screenshot({ clip: region, type: 'png', timeout: deps.screenshotMs, mask: [page.locator(SELLING_EVIDENCE_MASK)], maskColor: '#808080' })
      .catch(() => null);
    return png ? { seen: pageSeen, png } : { seen: pageSeen, png: null, note: 'screenshot failed' };
  } catch {
    return { seen: null, png: null, note: 'page not readable' };
  }
}

/**
 * Task str-8: records what a selling-page read saw when it ended without a match (identifyPublishedListing, findListing):
 * <evidenceDir>/selling-read-<time>/ (0700) with report.json (0600), readSellingCards' answer (state, reason, number of
 * cards, and for at most 20 of them the parsed title, price and id shape) and the page as SELLING_EVIDENCE_SRC reads it,
 * and selling-page.png (0600), a screenshot of the account's own page clipped to its listing region, with the header,
 * navigation, side panels and dialogs painted over. No cookie, URL query, listing id or handle is written. Logs one line
 * naming the folder. Never throws: the caller's outcome is the same with or without it. Answers the folder's name.
 * `captured` (task str-10) is the selling page as captureSellingPage read it earlier; without it the current page is
 * read. `notes.profile` adds the profile lookup (profile_lookup).
 */
export async function recordSellingRead(
  page: Page,
  outcome: string,
  read: SellingRead,
  deps: SellingEvidenceDeps,
  notes: SellingReadNotes = {},
  captured?: SellingCapture,
): Promise<string | undefined> {
  const at = new Date();
  const name = `selling-read-${at.toISOString().replace(/[:.]/g, '')}`;
  const dir = path.join(deps.evidenceDir, name);
  try {
    mkdirSync(deps.evidenceDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const cap = captured ?? (await captureSellingPage(page, deps));
    const pageSeen = cap.seen;
    let screenshot: string | null = null;
    const screenshot_note = cap.png ? undefined : (cap.note ?? 'screenshot failed');
    if (cap.png) {
      writeFileSync(path.join(dir, 'selling-page.png'), cap.png, { mode: 0o600 });
      screenshot = 'selling-page.png';
    }
    const cards = read.state === 'ok' ? read.cards : [];
    const report = scrubTexts(
      {
        kind: 'selling_read_no_match',
        at: at.toISOString(),
        outcome,
        ...(notes.identity_hold ? { identity_hold: true } : {}),
        ...(notes.profile ? { profile_lookup: notes.profile } : {}),
        read: {
          state: read.state,
          ...(read.state === 'unavailable' ? { reason: read.reason } : {}),
          cards: cards.length,
          parsed: cards.slice(0, SELLING_EVIDENCE_CARDS).map((c) => ({ id_shape: c.id === null ? null : c.id.replace(/\d/g, '#'), title: c.title.slice(0, SELLING_TEXT_MAX), price: c.price })),
        },
        page: pageSeen ? Object.fromEntries(Object.entries(pageSeen).filter(([k]) => k !== 'region')) : null,
        screenshot,
        ...(screenshot_note ? { screenshot_note } : {}),
      },
      deps.redact ?? [],
    );
    writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    deps.logger.log('warn', 'selling page read found no matching listing; evidence written', { outcome, folder: dir });
    return name;
  } catch {
    deps.logger.log('warn', 'selling page read found no matching listing; evidence could not be written', { outcome, folder: dir });
    return undefined;
  }
}

/** Task str-10: a listing id from the account's own profile page, with what the lookup saw (never the profile's path). */
interface ProfileLookup {
  id: string | null;
  note: ProfileLookupNote;
  blocked?: PageBlockState;
}

/**
 * Task str-10: the id of the one listing on the account's own profile page that matches `q` (cardMatches). The page
 * must be the selling page: it takes the one own profile link there (ownProfilePath), navigates to it and reads its
 * item-link cards (read only, nothing clicked). No link, no match, several matches or an unreadable profile is no id;
 * a login, checkpoint or restriction page is `blocked`. Leaves the page on the profile.
 */
async function profileListingId(page: Page, q: { year: number; make: string; model: string; price_usd: number }, pageRead: PageReadTiming): Promise<ProfileLookup> {
  const where = await ownProfilePath(page).catch(() => null);
  if (where === null) return { id: null, note: { link_found: false } };
  try {
    await page.goto(`${FACEBOOK_BASE_URL}${where}`, NAV);
  } catch {
    return { id: null, note: { link_found: true, state: 'navigation_failed' } };
  }
  const read = await readProfileCards(page, where, pageRead).catch((): ProfileRead => ({ state: 'unavailable', reason: 'page_error' }));
  if (read.state === 'ok') {
    const hits = read.cards.filter((c) => cardMatches(c, q));
    const [hit] = hits;
    const id = hits.length === 1 && hit && hit.id !== null && LISTING_ID.test(hit.id) ? hit.id : null;
    return { id, note: { link_found: true, state: 'ok', item_links: read.links, matches: hits.length, cards: read.cards.slice(0, 30).map((c) => ({ title: c.title.slice(0, 120), price: c.price })) } };
  }
  if (isBlocked(read.state)) return { id: null, note: { link_found: true, state: read.state }, blocked: read.state };
  return { id: null, note: { link_found: true, state: `unavailable:${read.state === 'unavailable' ? read.reason : 'unknown'}` } };
}

/**
 * The centre of the title line of the one selling-page card that shows `title` and `price` (the card rule of the
 * selling read: one price line, a "Listed on" line), or null. Plain JavaScript, read only.
 */
const CARD_POINT_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/ /g, ' ').replace(/\s+/g, ' ').trim(); };
  var root = document.querySelector('[role="main"]');
  if (!root) return null;
  var PRICE_RE = /^\$\s?(\d{1,3}(?:,\d{3})+|\d+)$/;
  var price = function (l) { var m = PRICE_RE.exec(l); return m ? Number(m[1].replace(/,/g, '')) : null; };
  var lineEls = function (r) {
    var out = [];
    var els = r.querySelectorAll('span[dir="auto"]');
    for (var i = 0; i < els.length; i++) {
      var outer = els[i].parentElement ? els[i].parentElement.closest('span[dir="auto"]') : null;
      if (outer && r.contains(outer)) continue;
      if (clean(els[i].textContent)) out.push(els[i]);
    }
    return out;
  };
  var all = lineEls(root);
  var priceEls = [];
  for (var q = 0; q < all.length; q++) if (price(clean(all[q].textContent)) !== null) priceEls.push(all[q]);
  var pricesIn = function (el) { var n = 0; for (var k = 0; k < priceEls.length; k++) if (el.contains(priceEls[k])) n++; return n; };
  var found = [];
  for (var e = 0; e < priceEls.length; e++) {
    if (price(clean(priceEls[e].textContent)) !== arg.price) continue;
    var box = priceEls[e];
    var above = box.parentElement;
    while (above && above !== root && root.contains(above) && pricesIn(above) === 1) { box = above; above = above.parentElement; }
    var bl = lineEls(box);
    var listed = false;
    var titleEl = null;
    for (var b = 0; b < bl.length; b++) {
      var t = clean(bl[b].textContent);
      if (/listed on/i.test(t)) listed = true;
      if (t === arg.title && titleEl === null) titleEl = bl[b];
    }
    if (listed && titleEl) found.push(titleEl);
  }
  if (found.length !== 1) return null;
  found[0].scrollIntoView({ block: 'center' });
  var r = found[0].getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  return { x: Math.round(r.left + Math.min(r.width / 2, 40)), y: Math.round(r.top + r.height / 2) };
})`;

/** After the card was opened: the listing ids the address and any dialog name, with shapes for the evidence. */
const OPENED_IDS_SRC = String.raw`(function () {
  var ids = [];
  var add = function (v) { if (/^\d{8,30}$/.test(v) && ids.indexOf(v) < 0) ids.push(v); };
  var pm = /\/marketplace\/item\/(\d{5,30})(\/|$)/.exec(location.pathname);
  if (pm) add(pm[1]);
  var keys = [];
  new URLSearchParams(location.search).forEach(function (v, k) { if (keys.length < 10) keys.push(String(k).slice(0, 40)); add(v); });
  var links = 0;
  var dialogs = document.querySelectorAll('[role="dialog"]');
  for (var d = 0; d < dialogs.length; d++) {
    var as = dialogs[d].querySelectorAll('a[href*="/marketplace/item/"]');
    for (var i = 0; i < as.length; i++) { links++; var m = /\/marketplace\/item\/(\d{5,30})(\/|\?|$)/.exec(as[i].getAttribute('href') || ''); if (m) add(m[1]); }
  }
  return { ids: ids, path_shape: location.pathname.replace(/\d/g, '#').slice(0, 200), query_keys: keys, dialogs: dialogs.length, item_links: links };
})`;

/**
 * Task fix-listing-id-from-opened-card (seen live 2026-12-04: a card with no item link and a profile page that lists
 * other sellers' items): open the account's own matching card on the selling page, as its owner does, and take the
 * listing id the page then names (its address or the opened dialog). The id counts only when its item page shows the
 * same year and price. Clicks nothing else; leaves the page on the item or the selling page.
 */
async function openedCardListingId(
  page: Page,
  card: { title: string; price: number | null },
  q: { year: number; price_usd: number },
  pageRead: PageReadTiming,
): Promise<{ id: string | null; note: OpenedCardNote; blocked?: PageBlockState }> {
  try {
    await page.goto(SELLING_URL, NAV);
  } catch {
    return { id: null, note: { state: 'no_card' } };
  }
  const read = await readSellingCards(page, pageRead).catch((): SellingRead => ({ state: 'unavailable', reason: 'page_error' }));
  if (isBlocked(read.state)) return { id: null, note: { state: 'no_card' }, blocked: read.state };
  const point = (await page.evaluate(`${CARD_POINT_SRC}(${JSON.stringify({ title: card.title, price: card.price })})`).catch(() => null)) as { x: number; y: number } | null;
  if (read.state !== 'ok' || point === null) return { id: null, note: { state: 'no_card' } };
  try {
    await page.mouse.click(point.x, point.y);
  } catch {
    return { id: null, note: { state: 'click_failed' } };
  }
  type Seen = { ids: string[]; path_shape: string; query_keys: string[]; dialogs: number; item_links: number };
  let seen: Seen | null = null;
  const end = Date.now() + Math.max(pageRead.capMs, 1);
  for (;;) {
    seen = (await page.evaluate(`${OPENED_IDS_SRC}()`).catch(() => null)) as Seen | null;
    if ((seen && seen.ids.length > 0) || Date.now() + pageRead.pollMs > end) break;
    await sleep(pageRead.pollMs);
  }
  const shapes = seen ? { path_shape: seen.path_shape, query_keys: seen.query_keys, dialogs: seen.dialogs, item_links: seen.item_links } : {};
  if (!seen || seen.ids.length === 0) return { id: null, note: { state: 'no_id', ...shapes } };
  const [id] = seen.ids;
  if (seen.ids.length !== 1 || !id || !LISTING_ID.test(id)) return { id: null, note: { state: 'several_ids', ...shapes } };
  try {
    await page.goto(itemUrl(id), NAV);
  } catch {
    return { id: null, note: { state: 'item_unreadable', ...shapes } };
  }
  const item = await observeItem(page, id, pageRead).catch((): ItemRead => ({ state: 'unavailable', reason: 'page_error' }));
  if (isBlocked(item.state)) return { id: null, note: { state: 'item_unreadable', ...shapes }, blocked: item.state as PageBlockState };
  if (item.state !== 'ok') return { id: null, note: { state: 'item_unreadable', ...shapes } };
  // The own item page does not always show both (seen live 2026-12-04): what it shows must agree, and nothing it
  // shows may differ. The card itself already matched the exact title and price on the account's own selling page.
  const o = item.observed;
  const fields = { item_fields: Object.keys(o).filter((k) => k !== 'description').sort() };
  if ((o.year !== undefined && o.year !== q.year) || (o.price_usd !== undefined && o.price_usd !== q.price_usd)) {
    return { id: null, note: { state: 'item_differs', ...shapes, ...fields } };
  }
  return { id, note: { state: 'ok', ...shapes, ...fields } };
}

/** The id of a selling-page card that has no item link: the own profile first (str-10), then the opened card. */
async function linklessListingId(
  page: Page,
  card: { title: string; price: number | null },
  q: { year: number; make: string; model: string; price_usd: number },
  pageRead: PageReadTiming,
): Promise<ProfileLookup> {
  const prof = await profileListingId(page, q, pageRead);
  if (prof.blocked || prof.id !== null) return prof;
  const opened = await openedCardListingId(page, card, q, pageRead);
  return { id: opened.id, note: { ...prof.note, opened: opened.note }, ...(opened.blocked ? { blocked: opened.blocked } : {}) };
}

/** How long identifyPublishedListing looks, and how often it reloads the selling page (StoreUiTiming's fields). */
export type IdentifyTiming = Pick<StoreUiTiming, 'publishMs' | 'sellingReloadMs' | 'pageRead'>;

/**
 * After our Publish click: the new listing on the selling page, found by year, make, model and price. Every doubt is
 * ActionOutcomeUnknownError (reconcile, never resend); this only reads and reloads the selling page. When it ends
 * without one match (STORE_PUBLISHED_LISTING_NOT_IDENTIFIED, STORE_PUBLISHED_LISTING_AMBIGUOUS) it first records the
 * last read (recordSellingRead, task str-8); the outcome is the same either way. A read that shows Facebook's identity
 * hold (task str-9) calls evidence.onIdentityHold once and notes identity_hold:true in that record; it changes no outcome.
 *
 * Task str-10: a matching card without an item link (the page seen live) takes its id from the one matching card of the
 * account's own profile page (profileListingId). Still without an id when the time is up, it is UNKNOWN
 * STORE_PUBLISHED_LISTING_ID_UNAVAILABLE, recorded with the selling page as read before the profile lookup.
 */
export async function identifyPublishedListing(page: Page, pkg: ListingPackage, timing: IdentifyTiming, evidence: SellingEvidenceDeps): Promise<string> {
  const end = Date.now() + timing.publishMs;
  let held = false;
  const unknown = async (code: string, read: SellingRead, extra: { captured?: SellingCapture; profile?: ProfileLookupNote } = {}): Promise<never> => {
    try {
      await recordSellingRead(page, code, read, evidence, { identity_hold: held, ...(extra.profile ? { profile: extra.profile } : {}) }, extra.captured);
    } catch {
      // recordSellingRead never throws; the outcome stands either way.
    }
    throw new ActionOutcomeUnknownError(code);
  };
  for (;;) {
    const started = Date.now();
    let noId: { captured?: SellingCapture; profile: ProfileLookupNote } | null = null;
    await page.goto(SELLING_URL, NAV).catch(() => undefined);
    let read: SellingRead;
    try {
      read = await readSellingCards(page, timing.pageRead);
    } catch {
      read = { state: 'unavailable', reason: 'page_error' };
    }
    if (isBlocked(read.state)) throw new ActionOutcomeUnknownError(`STORE_SESSION_${read.state.toUpperCase()}`);
    if (!held && (await pageShowsIdentityHold(page))) {
      held = true;
      try {
        evidence.onIdentityHold?.();
      } catch {
        // A note only: the outcome rules stay as they are.
      }
    }
    if (read.state === 'ok') {
      const hits = read.cards.filter((c) => cardMatches(c, pkg));
      if (hits.length > 1) return unknown('STORE_PUBLISHED_LISTING_AMBIGUOUS', read);
      const [hit] = hits;
      if (hit && hit.id !== null) {
        if (!LISTING_ID.test(hit.id)) throw new ActionOutcomeUnknownError('STORE_PUBLISHED_LISTING_ID_INVALID');
        return hit.id;
      }
      if (hit) {
        const captured = await captureSellingPage(page, evidence).catch(() => undefined);
        const prof = await linklessListingId(page, hit, pkg, timing.pageRead);
        if (prof.blocked) throw new ActionOutcomeUnknownError(`STORE_SESSION_${prof.blocked.toUpperCase()}`);
        if (prof.id !== null) return prof.id;
        noId = { ...(captured ? { captured } : {}), profile: prof.note };
      }
    }
    if (Date.now() >= end) {
      if (noId) return unknown('STORE_PUBLISHED_LISTING_ID_UNAVAILABLE', read, noId);
      return unknown('STORE_PUBLISHED_LISTING_NOT_IDENTIFIED', read);
    }
    await sleep(Math.max(0, Math.min(timing.sellingReloadMs - (Date.now() - started), end - Date.now())));
  }
}

function blockedError(state: PageBlockState): Error {
  if (state === 'logged_out') return new SessionLostError('LOGGED_OUT');
  if (state === 'challenged') return new SessionLostError('CHALLENGED');
  return new PreconditionError('FACEBOOK_ACCOUNT_RESTRICTED');
}

const isBlocked = (s: string): s is PageBlockState => s === 'logged_out' || s === 'challenged' || s === 'restricted';

function isCreateTab(p: Page): boolean {
  try {
    const u = new URL(p.url());
    return u.origin === FACEBOOK_BASE_URL && u.pathname.startsWith('/marketplace/create');
  } catch {
    return false;
  }
}

async function readBanner(banner: Locator): Promise<{ text: string; cls: string } | null> {
  try {
    if ((await banner.count()) !== 1) return null;
    return await banner.evaluate((e) => ({ text: e.textContent ?? '', cls: e.className }));
  } catch {
    return null;
  }
}

const errName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

/** A module's own fixed code (upper case, digits, _ and :), else `fallback`: page text never reaches the ledger. */
const fixedCode = (message: string, fallback: string) => (/^[A-Z][A-Z0-9_:]{0,120}$/.test(message) ? message : fallback);

/** What an item page showed, as a FoundListing (observed_fields names exactly the fields read). */
function foundFromObserved(id: string, observed: Partial<Record<'year' | 'price_usd' | 'mileage' | 'make' | 'model' | 'description', unknown>>, status: FoundListing['status']): FoundListing {
  const fields: ListingFields = { title: '', year: 0, make: '', model: '', trim: '', mileage: 0, price_usd: 0, vin: '', stock_number: '', description: '', photo_sha256s: [] };
  const seen: (keyof ListingFields)[] = [];
  for (const k of ['year', 'price_usd', 'mileage'] as const) {
    const v = observed[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      fields[k] = v;
      seen.push(k);
    }
  }
  for (const k of ['make', 'model', 'description'] as const) {
    const v = observed[k];
    if (typeof v === 'string') {
      fields[k] = v;
      seen.push(k);
    }
  }
  return { external_listing_id: id, external_url: itemUrl(id), status, version: null, fields, observed_fields: seen };
}

type Region = { x: number; y: number; width: number; height: number };

/** The Store's photo limit per listing (tiles past it are pick-cell--over). */
export const STORE_UI_PHOTO_CAP = 20;

/**
 * What previewBackgrounds saw, for the owner to look at before approving the job. The preview never opens Facebook,
 * never clicks Fill picked and never publishes; its one Generate is cached by the edge, so the job's fill reuses it.
 */
export interface StoreUiPreview {
  vin: string;
  scene: string;
  sealed_indexes: number[];
  tiles: { num: number | null; kind: string; scene: boolean; off: boolean; over: boolean }[];
  /** Sealed tiles that ended ready (made). */
  edited: number;
  /** The picker grid only (no Facebook page, no other tab), or null when Chrome could not capture it. */
  picker_png: Buffer | null;
  description: { text: string; sha256: string; length: number; tag: string };
  price: { shown: string; usd: number };
  photos: { uploads: number; cap: number };
}

/** The Store 1.3.0 panel's copy-box tags (assets/index.html: the own per-car copy, else its standard text). */
export const STORE_WRITTEN_TAG = 'Written for this car';
export const STORE_STANDARD_TAG = 'Standard text';

/** A text the row showed, without a sha256 (task str-11): shown to the owner, never offered for approval. */
export interface StoreUiShownText {
  tag: string;
  text: string;
  length: number;
}

/**
 * What previewDescription read from the Store's queue row (task str-3): the description the Store will type (its own
 * text, not the dealer's) with the sha256 the owner approves as the vehicle's store_description_sha256, and the price.
 *
 * Task str-11: the Store fills its 'Written for this car' text when it has one, else its 'Standard text', and at Fill
 * it asks for a written text again (waiting up to 4 s) when the row has none. So only a written text that holds still
 * is the text Fill will type (kind 'Written for this car', description with its sha256). A row still on Standard text
 * at the bound, or one that keeps changing, may yet change at Fill: kind 'undetermined', description null, and the
 * texts it showed in `texts` with no sha256, so nobody approves the wrong one.
 */
export interface StoreUiDescriptionPreview {
  vin: string;
  kind: typeof STORE_WRITTEN_TAG | 'undetermined';
  description: { text: string; sha256: string; length: number; tag: string } | null;
  /** The last text the row showed under each tag (any tag other than the written one counts as standard). */
  texts: { standard: StoreUiShownText | null; written: StoreUiShownText | null };
  /** How long the preview watched the row after its first text. */
  waited_ms: number;
  price: { shown: string; usd: number };
}

export interface StoreUiAdapter extends MarketplaceAdapter {
  previewBackgrounds(ctx: AdapterContext, screen: AccountScreen, pkg: ListingPackage): Promise<StoreUiPreview>;
  previewDescription(ctx: AdapterContext, screen: AccountScreen, pkg: ListingPackage): Promise<StoreUiDescriptionPreview>;
  revokeExtraGrants(ctx: AdapterContext): Promise<StoreUiRevokedGrants>;
  diagnoseStore(ctx: AdapterContext): Promise<StoreUiDiagnosis>;
  resetStoreServiceWorker(ctx: AdapterContext, relaunch: () => Promise<Page>): Promise<StoreUiSwReset>;
}

/** A service-worker registration of the Store's own scope (chrome-extension://<id>/), as CDP reported it (task str-6). */
export interface StoreUiSwRegistration {
  registration_id: string;
  scope_url: string;
  deleted: boolean;
}

/** A service-worker version of that scope or with a script of the Store's extension id (task str-6). */
export interface StoreUiSwVersion {
  version_id: string;
  registration_id: string;
  script_url: string;
  running_status: string;
  status: string;
}

/** The CDP record of the Store's own scope: registrations, versions and reported errors (redacted, cut). */
export interface StoreUiSwState {
  registrations: StoreUiSwRegistration[];
  workers: StoreUiSwVersion[];
  errors: string[];
}

/**
 * What resetStoreServiceWorker did (task str-6): the record before, whether the one unregister of the Store's scope
 * was accepted and the deletion seen before the relaunch, and after the relaunch the same record, whether the Store's
 * service-worker-loader.js worker was seen, and the read-only panel reading (scripts, origins, version, licence
 * summary, '[market-lister]' lines), or read_error when that reading failed.
 */
export interface StoreUiSwReset {
  before: StoreUiSwState;
  unregistered: boolean;
  deleted_before_relaunch: boolean;
  after: StoreUiSwState & {
    store_worker_seen: boolean;
    registered_scripts: StoreUiDiagnosis['registered_scripts'];
    granted_origins: string[];
    extension_version: string | null;
    licence: StoreUiLicenceSummary | null;
    console: string[];
    read_error: string | null;
  };
}

/** What revokeExtraGrants removed (task str-4): the optional host grants the Store manifest does not declare. */
export interface StoreUiRevokedGrants {
  removed: string[];
  remaining: string[];
}

/**
 * What diagnoseStore read (task str-5), read-only: the Store's stored licence without its key, rep, dealer or any other
 * personal field; the extension's granted origins; its registered content scripts; its manifest version; and its own
 * '[market-lister]' console lines (service worker and panel) with keys, tokens and emails redacted.
 */
export interface StoreUiDiagnosis {
  licence: StoreUiLicenceSummary;
  granted_origins: string[];
  registered_scripts: { id: string; matches: string[]; js: string[] }[];
  extension_version: string | null;
  console: string[];
}

export interface StoreUiLicenceSummary {
  /** A 'license' object is stored at all. */
  present: boolean;
  has_key: boolean;
  ok: boolean | null;
  /** Only when the stored licence carries it. */
  stale?: boolean;
  /** Seconds since the Store last checked the key (checkedAt), or null. */
  checked_age_s: number | null;
  /** The Store's refusal code (payment_failed, awaiting_payment, ended, free_car_used), or null. */
  refusal: string | null;
  sites: { origin: string | null; platform: string | null }[];
  lot: boolean | null;
  bgPerCar: number | null;
}

/** The licence fields diagnoseStore lets out of the panel page: no key, rep, dealer or other text field. */
interface RawLicenceSummary {
  has_key: boolean;
  ok: unknown;
  stale: unknown;
  checkedAt: unknown;
  refusal: unknown;
  sites: { origin: unknown; platform: unknown }[];
  lot: unknown;
  bgPerCar: unknown;
}

const shortText = (v: unknown, max = 200): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
const textList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 300)) : []);

function licenceSummary(raw: RawLicenceSummary | null, nowMs: number): StoreUiLicenceSummary {
  if (!raw) return { present: false, has_key: false, ok: null, checked_age_s: null, refusal: null, sites: [], lot: null, bgPerCar: null };
  return {
    present: true,
    has_key: raw.has_key === true,
    ok: typeof raw.ok === 'boolean' ? raw.ok : null,
    ...(typeof raw.stale === 'boolean' ? { stale: raw.stale } : {}),
    checked_age_s: typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? Math.max(0, Math.round((nowMs - raw.checkedAt) / 1000)) : null,
    refusal: typeof raw.refusal === 'string' && /^[a-z_]{1,40}$/.test(raw.refusal) ? raw.refusal : null,
    sites: (Array.isArray(raw.sites) ? raw.sites : []).slice(0, 50).map((s) => ({ origin: shortText(s.origin), platform: shortText(s.platform, 40) })),
    lot: typeof raw.lot === 'boolean' ? raw.lot : null,
    bgPerCar: typeof raw.bgPerCar === 'number' && Number.isInteger(raw.bgPerCar) ? raw.bgPerCar : null,
  };
}

export function createStoreUiFacebookAdapter(options: StoreUiOptions): StoreUiAdapter {
  const { extensionId } = options;
  const pilots = pilotAccountSet(options);
  if (typeof extensionId !== 'string' || !EXTENSION_ID.test(extensionId)) throw new Error('extensionId must be a Chrome extension id');
  const dealerOrigins = [...options.dealerOrigins];
  if (dealerOrigins.length === 0) throw new Error('dealerOrigins must name at least one dealer site');
  for (const o of dealerOrigins) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new Error('a dealer origin is not a URL');
    }
    if (u.protocol !== 'https:' || u.origin !== o) throw new Error('every dealer origin must be an https origin');
  }
  const timing: StoreUiTiming = { ...DEFAULT_STORE_UI_TIMING, ...options.timing };
  const bgScenePin = options.bgScenePin ?? 'off';
  if (!isStoreBgScene(bgScenePin)) throw new Error('bgScenePin must be a Store scene id');
  const logger = options.logger ?? createLogger({ svc: 'worker', component: 'store-ui' });
  const connectScreen = options.connectScreen ?? ((s: AccountScreen) => X11Input.connect(s.display, s.xauthorityPath));
  const panelUrl = `chrome-extension://${extensionId}/src/panel/index.html`;
  const isPanel = (p: Page) => p.url().startsWith(panelUrl);

  const requirePilot = (ctx: AdapterContext): void => {
    if (!pilots.has(ctx.account.account_id)) throw new PreconditionError(FACEBOOK_NOT_PILOT_MESSAGE);
  };

  /**
   * The package alone, before anything is sent. Returns the dealer site's origin. Only previewDescription passes
   * requireDescriptionSha false: it exists to show the text whose hash the owner has not approved yet.
   */
  function checkPackage(pkg: ListingPackage, requireDescriptionSha = true): string {
    if (typeof pkg.source_url !== 'string') throw new PreconditionError('STORE_SOURCE_URL_MISSING');
    let u: URL;
    try {
      u = new URL(pkg.source_url);
    } catch {
      throw new PreconditionError('STORE_SOURCE_NOT_ALLOWED');
    }
    if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || !dealerOrigins.includes(u.origin)) {
      throw new PreconditionError('STORE_SOURCE_NOT_ALLOWED');
    }
    // D47: an unattended create (description_check UNATTENDED_V1, no hash) guards the Store's text at Fill instead
    // (createListing). A hash that is present is always checked, whatever the marker says.
    const hashNeeded = requireDescriptionSha && !unattendedWithoutHash(pkg);
    if (hashNeeded && (typeof pkg.expected_description_sha256 !== 'string' || !SHA256.test(pkg.expected_description_sha256))) {
      throw new PreconditionError('STORE_DESCRIPTION_SHA_MISSING');
    }
    if (!VIN.test(pkg.vin)) throw new PreconditionError('STORE_VIN_INVALID');
    if (!Number.isInteger(pkg.price_usd) || pkg.price_usd <= 0) throw new PreconditionError('STORE_PRICE_INVALID');
    if (!Number.isInteger(pkg.year) || pkg.make.trim() === '' || pkg.model.trim() === '') throw new PreconditionError('FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE');
    if (pkg.location !== undefined && !isLocationLabel(pkg.location)) throw new PreconditionError('STORE_LOCATION_INVALID');
    if ((pkg.bg_scene === undefined) !== (pkg.bg_photo_indexes === undefined)) throw new PreconditionError('STORE_BG_FIELDS_INCOMPLETE');
    if (pkg.bg_scene !== undefined) {
      if (typeof pkg.bg_scene !== 'string' || pkg.bg_scene === 'off' || !isStoreBgScene(pkg.bg_scene)) throw new PreconditionError('STORE_BG_SCENE_INVALID');
      if (!isBgPhotoIndexes(pkg.bg_photo_indexes)) throw new PreconditionError('STORE_BG_PHOTO_INDEXES_INVALID');
    }
    if (pkg.omit_photo_indexes !== undefined) {
      // Photos are left out in the Store's picker, which opens only with a background setting.
      if (pkg.bg_scene === undefined || !isOmitPhotoIndexes(pkg.omit_photo_indexes) || pkg.omit_photo_indexes.some((n) => pkg.bg_photo_indexes!.includes(n))) {
        throw new PreconditionError('STORE_OMIT_PHOTO_INDEXES_INVALID');
      }
    }
    return u.origin;
  }

  const waitForPage = (context: BrowserContext, pred: (p: Page) => boolean, timeoutMs: number, exclude: readonly Page[] = []) =>
    until(async () => context.pages().find((p) => !exclude.includes(p) && !p.isClosed() && pred(p)), timeoutMs, timing.pollMs);

  /** The Store's side panel in this account's window: reused when open, otherwise opened with chrome.sidePanel.open. */
  async function openPanel(page: Page, context: BrowserContext, opened: Page[]): Promise<Page> {
    let panel = context.pages().find((p) => !p.isClosed() && isPanel(p));
    if (!panel) {
      await page.bringToFront().catch(() => undefined);
      const helper = await context.newPage();
      opened.push(helper);
      try {
        await helper.goto(panelUrl, NAV);
      } catch {
        fail('STORE_PANEL_NOT_OPENED');
      }
      const r = await helper.evaluate(async () => {
        const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
        try {
          const w = await c.windows.getCurrent();
          if (typeof w.id !== 'number') return 'no-window';
          await c.sidePanel.open({ windowId: w.id });
          return 'opened';
        } catch {
          return 'error';
        }
      });
      if (r !== 'opened') fail('STORE_PANEL_NOT_OPENED');
      panel = await waitForPage(context, isPanel, timing.panelMs, [helper]);
      if (!panel) fail('STORE_PANEL_NOT_OPENED');
      await helper.close().catch(() => undefined);
    }
    await panel.waitForLoadState('domcontentloaded', { timeout: timing.panelMs }).catch(() => fail('STORE_PANEL_NOT_READY'));
    // Playwright's viewport emulation would size the side panel like a tab.
    const cdp = await context.newCDPSession(panel).catch(() => undefined);
    if (cdp) {
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
    return panel;
  }

  /** Licensed: the license footer shows. The key screen counts only when it stays up (it can flash while loading). */
  async function requireLicensed(panel: Page): Promise<void> {
    let lockedSince: number | undefined;
    const state = await until(
      async () => {
        if ((await panel.locator('.license-footer').count()) > 0) return 'licensed' as const;
        if ((await panel.locator('.key-screen').count()) > 0) {
          lockedSince ??= Date.now();
          if (Date.now() - lockedSince >= 2_000) return 'locked' as const;
        } else {
          lockedSince = undefined;
        }
        return undefined;
      },
      timing.panelMs,
      timing.pollMs,
    );
    if (state === 'locked' || (state === undefined && lockedSince !== undefined)) fail('STORE_LICENSE_NOT_ACTIVE');
    if (state !== 'licensed') fail('STORE_PANEL_NOT_READY');
  }

  /** pickPhotos off; bgScene = the package's sealed scene, which must be the pin ('off' when the package has none). */
  async function requireSettings(panel: Page, pkg: ListingPackage): Promise<void> {
    const expected = pkg.bg_scene ?? 'off';
    if (expected !== 'off' && expected !== bgScenePin) fail('STORE_BG_SCENE_NOT_PINNED');
    if (expected !== 'off' && expectedBackgroundsSentence(1, expected) === undefined) fail('STORE_BG_SCENE_UNSUPPORTED');
    const pick = panel.locator('input[type=checkbox][data-setting="pickPhotos"]');
    const bg = panel.locator('select[data-setting="bgScene"]');
    if ((await pick.count()) !== 1 || (await bg.count()) !== 1) fail('STORE_SETTINGS_UNREADABLE');
    if (await pick.isChecked()) fail('STORE_PHOTO_PICKER_ON');
    if ((await bg.inputValue()) !== expected) fail('STORE_BG_SCENE_MISMATCH');
  }

  /** A fill report left from an earlier fill would answer for this one: close it first. */
  async function dismissFillReport(panel: Page): Promise<void> {
    const report = panel.locator('div.fill-report');
    if ((await report.count()) === 0) return;
    const dismiss = panel.locator('div.fill-report button.fill-report-dismiss[data-action="dismiss-fill-report"]');
    if ((await dismiss.count()) !== 1) fail('STORE_FILL_REPORT_STALE');
    await dismiss.click({ timeout: timing.uiMs });
    const gone = await until(async () => ((await report.count()) === 0 ? true : undefined), timing.uiMs, timing.pollMs);
    if (!gone) fail('STORE_FILL_REPORT_STALE');
  }

  /** The picker's tiles as the Store drew them. */
  async function readCells(panel: Page): Promise<PickerCell[]> {
    return panel.evaluate(() =>
      Array.from(document.querySelectorAll('div.picker-grid div.pick-cell')).map((cell) => {
        const numText = cell.querySelector('span.pick-num')?.textContent?.trim() ?? '';
        const thumb = cell.querySelector('button.pick-thumb');
        return {
          num: /^\d+$/.test(numText) ? Number(numText) : null,
          off: cell.classList.contains('pick-cell--off'),
          over: cell.classList.contains('pick-cell--over'),
          busy: cell.classList.contains('pick-cell--busy') || thumb?.getAttribute('aria-busy') === 'true',
          kind: /(?:^|\s)pick-cell--(plain|checking|to-make|working|ready|kept|failed)(?:\s|$)/.exec(cell.className)?.[1] ?? 'plain',
          hasScene: cell.querySelector('.pick-scene') !== null,
          originalPressed: cell.querySelector('.pick-original[aria-pressed="true"]') !== null,
          note: cell.querySelector('.pick-note') !== null,
        };
      }),
    );
  }

  /**
   * Paints exactly the sealed photos with the scene and makes them with one Generate. Before that, exactly the photos
   * the package leaves out are unticked (the tile's own tick, "Leave this photo out of the listing"), and a photo an
   * earlier job left unticked is ticked again. Never clicks Zoom, Original, Try another, Fill anyway or a second Generate. Every failure is definite (nothing reached Facebook).
   */
  async function drivePicker(panel: Page, scene: string, sealed: readonly number[], omit: readonly number[] = [], at: (step: CreateStep) => void = () => undefined): Promise<void> {
    // The ticks first: the Store keeps them per car, so they are set to what this package says, both ways.
    at('picker-ticks');
    for (const c of await readCells(panel)) {
      if (c.num === null) fail('STORE_PICKER_UNREADABLE');
      const want = omit.includes(c.num);
      if (c.off === want) continue;
      const cell = panel.locator('div.picker-grid div.pick-cell').filter({ has: panel.locator('span.pick-num', { hasText: new RegExp(`^\\s*${c.num}\\s*$`) }) });
      const tick = cell.locator('button.pick-keep[data-action="toggle-photo"]');
      if ((await cell.count()) !== 1 || (await tick.count()) !== 1) fail('STORE_PICKER_UNREADABLE');
      await tick.click({ timeout: timing.uiMs });
      const set = await until(async () => ((await cell.evaluate((el) => el.classList.contains('pick-cell--off'))) === want ? true : undefined), timing.pickerMs, timing.pollMs);
      if (!set) fail('STORE_PICKER_TICK_NOT_SET');
    }

    at('picker-reset');
    if ((await panel.locator('div.picker-grid .pick-scene').count()) > 0) {
      const reset = panel.locator('div.picker button.picker-reset[data-action="reset-choices"]');
      if ((await reset.count()) !== 1) fail('STORE_PICKER_RESET_FAILED');
      await reset.click({ timeout: timing.uiMs });
      const clear = await until(async () => ((await panel.locator('div.picker-grid .pick-scene').count()) === 0 ? true : undefined), timing.pickerMs, timing.pollMs);
      if (!clear) fail('STORE_PICKER_RESET_FAILED');
    }

    at('picker-brush');
    const brush = panel.locator(`div.picker-brushes button.brush[data-action="set-brush"][data-brush="${scene}"]`);
    if ((await brush.count()) !== 1) fail('STORE_PICKER_BRUSH_MISSING');
    if ((await brush.getAttribute('aria-pressed')) !== 'true') {
      await brush.click({ timeout: timing.uiMs });
      const set = await until(async () => ((await brush.getAttribute('aria-pressed')) === 'true' ? true : undefined), timing.pickerMs, timing.pollMs);
      if (!set) fail('STORE_PICKER_BRUSH_NOT_SET');
    }

    const unavailable = pickerUnavailable(await readCells(panel), sealed, omit);
    if (unavailable) fail(unavailable);

    at('picker-paint');
    for (const n of sealed) {
      const cell = panel.locator('div.picker-grid div.pick-cell').filter({ has: panel.locator('span.pick-num', { hasText: new RegExp(`^\\s*${n}\\s*$`) }) });
      if ((await cell.count()) !== 1) fail('STORE_PICKER_UNREADABLE');
      const thumb = cell.locator('button.pick-thumb[data-action="paint-photo"]');
      if ((await thumb.count()) !== 1) fail('STORE_PICKER_UNREADABLE');
      await thumb.click({ timeout: timing.uiMs });
      const painted = await until(async () => ((await cell.locator('.pick-scene').count()) > 0 ? true : undefined), timing.pickerMs, timing.pollMs);
      if (!painted) fail((await panel.locator('div.picker p.picker-hint').count()) > 0 ? 'STORE_PICKER_LIMIT' : 'STORE_PICKER_SELECTION_MISMATCH');
    }
    if (!pickerSelectionMatches(await readCells(panel), sealed)) fail('STORE_PICKER_SELECTION_MISMATCH');

    // One Generate for whatever the Store still has to make; photos it already made come from its cache, free.
    at('picker-generate');
    const deadline = Date.now() + timing.generateMs;
    let generated = false;
    for (;;) {
      const cells = await readCells(panel);
      const state = pickerEditsState(cells, sealed);
      if (state === 'ready') break;
      if (state !== 'pending') fail(state);
      const mine = cells.filter((c) => c.num !== null && sealed.includes(c.num));
      const settled = mine.every((c) => !c.busy && c.kind !== 'checking' && c.kind !== 'working');
      if (settled && !generated && mine.some((c) => c.kind === 'to-make')) {
        const generate = panel.locator('div.picker div.picker-generate--top button[data-action="generate"]');
        if ((await generate.count()) !== 1) fail('STORE_PICKER_GENERATE_MISSING');
        if (!(await generate.isEnabled())) {
          // grid.ts: a disabled btn--generate means the edit slots are used up; without the class the car is busy.
          fail((await generate.evaluate((b) => b.classList.contains('btn--generate'))) ? 'STORE_PICKER_SLOTS_FULL' : 'STORE_PICKER_BUSY');
        }
        await generate.click({ timeout: timing.uiMs });
        generated = true;
      }
      // A photo still to make after the one Generate waits for the deadline: Generate is never pressed twice.
      if (Date.now() >= deadline) fail('STORE_PICKER_GENERATE_TIMEOUT');
      await sleep(timing.pollMs);
    }
    const final = await readCells(panel);
    if (!pickerSelectionMatches(final, sealed)) fail('STORE_PICKER_SELECTION_MISMATCH');
    if (final.filter((c) => c.kind === 'ready').length !== sealed.length) fail('STORE_PICKER_EDIT_COUNT');
    const leftOut = pickerUnavailable(final, sealed, omit);
    if (leftOut) fail(leftOut);
  }

  /** Optional host grants beyond what the manifest declares, read inside the Store's own panel page. */
  const extraGrants = (panel: Page): Promise<string[]> =>
    panel.evaluate(async () => {
      const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
      const m = c.runtime.getManifest();
      const declared = new Set([...(m.host_permissions ?? []), ...(m.content_scripts ?? []).flatMap((s) => s.matches ?? [])]);
      const all = await c.permissions.getAll();
      return (all.origins ?? []).filter((o) => !declared.has(o)).sort();
    });

  /** Every one of these patterns is granted. */
  const hasGrants = (panel: Page, patterns: readonly string[]): Promise<boolean> =>
    panel.evaluate(async (origins) => (globalThis as unknown as { chrome: PanelChrome }).chrome.permissions.contains({ origins }), [...patterns]);

  /**
   * #446: the platform the Store's stored licence gives this dealer site, read inside the Store's panel page. Only that
   * one word leaves the page, never the key, rep or dealer. null when no licence is stored, the site is not on it, it is
   * listed with two platforms, or on any doubt: then the site alone is the site's grant, as before.
   */
  const sitePlatform = (panel: Page, site: string): Promise<string | null> =>
    panel.evaluate(async (origin) => {
      try {
        const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
        const stored: unknown = (await c.storage.local.get('license'))['license'];
        const sites: unknown = stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>)['sites'] : undefined;
        if (!Array.isArray(sites)) return null;
        const platforms = new Set<unknown>();
        for (const s of sites) {
          if (s !== null && typeof s === 'object' && (s as Record<string, unknown>)['origin'] === origin) platforms.add((s as Record<string, unknown>)['platform']);
        }
        const [platform] = [...platforms];
        return platforms.size === 1 && typeof platform === 'string' ? platform : null;
      } catch {
        return null;
      }
    }, site);

  /** #446: the patterns the Store asks for when this site's Enable is pressed (storeSitePatterns). */
  const siteGrantPatterns = async (panel: Page, site: string): Promise<string[]> => storeSitePatterns(site, await sitePlatform(panel, site));

  const hasScript = (panel: Page, id: string): Promise<boolean> =>
    panel.evaluate(
      async (want) => (await (globalThis as unknown as { chrome: PanelChrome }).chrome.scripting.getRegisteredContentScripts()).some((s) => s.id === want),
      id,
    );

  const plausibleDialog = (w: X11Window) => w.viewable && w.width >= 200 && w.width <= 900 && w.height >= 100 && w.height <= 700;

  /** The trailing button (Allow on Linux) of a two-button row: in the new dialog window, else in what changed on screen. */
  async function allowTarget(x: StoreUiScreenInput, dialog: X11Window | undefined, screenBefore: Rgba): Promise<{ point: { x: number; y: number }; region: Region } | undefined> {
    if (dialog) {
      const cx = Math.max(0, dialog.x);
      const cy = Math.max(0, dialog.y);
      const cw = Math.min(dialog.width, x.screenWidth - cx);
      const ch = Math.min(dialog.height, x.screenHeight - cy);
      if (cw > 0 && ch > 0) {
        const img = await x.capture(cx, cy, cw, ch);
        const half = Math.floor(ch / 2);
        const row = twoButtonRow(dialogButtons(img, { x: 0, y: half, width: cw, height: ch - half }));
        if (row) {
          const b = row[1];
          return { point: { x: cx + b.x + Math.floor(b.width / 2), y: cy + b.y + Math.floor(b.height / 2) }, region: { x: cx, y: cy, width: cw, height: ch } };
        }
      }
    }
    const after = await x.capture();
    const box = diffBox(screenBefore, after);
    if (!box) return undefined;
    const row = twoButtonRow(dialogButtons(after, box));
    if (!row) return undefined;
    const b = row[1];
    return { point: { x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) }, region: box };
  }

  /** Click the panel's Enable button, then Allow in the dialog that appeared on THIS account's display. */
  async function clickAllowOnOwnScreen(button: Locator, screen: AccountScreen): Promise<void> {
    let x: StoreUiScreenInput;
    try {
      x = await connectScreen(screen);
    } catch {
      fail('SCREEN_CONNECT_FAILED');
    }
    try {
      if (x.screenWidth !== screen.width || x.screenHeight !== screen.height) fail('SCREEN_MISMATCH');
      const winsBefore = await x.topLevelWindows();
      if (!winsBefore.some((w) => w.viewable && w.width >= 400 && w.height >= 300)) fail('STORE_BROWSER_WINDOW_NOT_ON_DISPLAY');
      const known = new Set(winsBefore.map((w) => String(w.id)));
      const screenBefore = await x.capture();
      await button.click({ timeout: timing.uiMs });
      const dialog = await until(async () => (await x.topLevelWindows()).find((w) => !known.has(String(w.id)) && plausibleDialog(w)), timing.dialogMs, timing.pollMs);
      await sleep(timing.dialogSettleMs);
      const target = await allowTarget(x, dialog, screenBefore);
      if (!target) fail('STORE_PERMISSION_DIALOG_NOT_FOUND');
      const { point: p, region: r } = target;
      const inRegion = p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
      if (!inRegion || p.x < 0 || p.y < 0 || p.x >= x.screenWidth || p.y >= x.screenHeight) fail('STORE_DIALOG_TARGET_OUTSIDE_WINDOW');
      await x.click(p.x, p.y);
    } finally {
      x.close();
    }
  }

  /**
   * The job's dealer site granted, with the photo hosts the Store asks for beside it (#446: a DealerInspire site also
   * asks for its photo host), and its Store content script registered; no other optional grant, before or after. When
   * any of those patterns is missing, the site's Enable asks for all of them again in one Store dialog.
   */
  async function ensureSiteGrant(panel: Page, site: string, screen: AccountScreen): Promise<void> {
    const patterns = await siteGrantPatterns(panel, site);
    const before = await extraGrants(panel);
    if (!onlySiteGrants(before, patterns)) fail('STORE_UNEXPECTED_HOST_GRANTS');
    if (!(await hasGrants(panel, patterns))) {
      const button = panel.locator(`[data-action="enable-site"][data-origin="${site}"]`);
      if ((await button.count()) !== 1) fail('STORE_SITE_NOT_LISTED');
      await clickAllowOnOwnScreen(button, screen);
      const granted = await until(async () => ((await hasGrants(panel, patterns)) ? true : undefined), timing.grantMs, timing.pollMs);
      if (!granted) fail('STORE_SITE_GRANT_FAILED');
    }
    const registered = await until(async () => ((await hasScript(panel, `dealer:${site}`)) ? true : undefined), timing.grantMs, timing.pollMs);
    if (!registered) fail('STORE_SITE_SCRIPT_MISSING');
    const after = await extraGrants(panel);
    if (!after.includes(`${site}/*`) || !onlySiteGrants(after, patterns)) fail('STORE_UNEXPECTED_HOST_GRANTS');
  }

  /** Send to Market Lister on the dealer's own vehicle page. "Already queued" is a success: the queue row is reused. */
  async function sendFromVdp(context: BrowserContext, sourceUrl: string, opened: Page[], at: (step: CreateStep) => void = () => undefined): Promise<void> {
    at('vdp-open');
    const vdp = await context.newPage();
    opened.push(vdp);
    try {
      await vdp.goto(sourceUrl, NAV);
    } catch {
      fail('STORE_VDP_NAVIGATION_FAILED');
    }
    const button = vdp.locator('button.dreidas-vdp-btn');
    at('vdp-button');
    try {
      await button.first().waitFor({ state: 'visible', timeout: timing.uiMs });
    } catch {
      fail('STORE_SEND_BUTTON_MISSING');
    }
    if ((await button.count()) !== 1) fail('STORE_SEND_BUTTON_AMBIGUOUS');
    await button.click({ timeout: timing.uiMs });
    at('vdp-send');
    const outcome = await until(
      async () => {
        const cls = (await button.getAttribute('class')) ?? '';
        if (/\bdreidas-ok\b/.test(cls)) return 'ok' as const;
        if (/\bdreidas-err\b/.test(cls)) return 'err' as const;
        return undefined;
      },
      timing.sendMs,
      timing.pollMs,
    );
    if (outcome !== 'ok') fail('STORE_SEND_FAILED');
    await vdp.close().catch(() => undefined);
  }

  /** Where a selling-page read without a match writes its evidence (task str-8); the account's handle is never written. */
  const sellingEvidence = (ctx: AdapterContext): SellingEvidenceDeps => ({
    evidenceDir: options.evidenceDir ?? defaultEvidenceDir(),
    logger,
    screenshotMs: timing.uiMs,
    redact: [ctx.account.expected_handle ?? ''],
  });

  /**
   * The Store's own '[market-lister]' console lines (tasks str-5, str-6): from its service worker (also one that
   * starts later) and from its panel page, each message once, at most STORE_DIAGNOSE_LINES_MAX. stop() removes every
   * listener it added.
   */
  function listenStoreConsole(context: BrowserContext): { lines: string[]; watchWorker: (w: Worker) => void; stop: () => void } {
    const lines: string[] = [];
    const seen = new WeakSet<object>();
    const watched = new Set<Worker>();
    const take = (m: ConsoleMessage): void => {
      if (seen.has(m)) return;
      seen.add(m);
      let text: unknown;
      try {
        text = m.text();
      } catch {
        return;
      }
      if (typeof text !== 'string' || !text.startsWith(STORE_LOG_PREFIX) || lines.length >= STORE_DIAGNOSE_LINES_MAX) return;
      lines.push(text.slice(0, 4_000));
    };
    const isOurWorker = (w: Worker): boolean => extensionHost(w.url()) === extensionId;
    const watchWorker = (w: Worker): void => {
      if (watched.has(w) || !isOurWorker(w)) return;
      watched.add(w);
      w.on('console', take);
    };
    const fromContext = (m: ConsoleMessage): void => {
      const w = m.worker();
      if (w) {
        if (isOurWorker(w)) take(m);
        return;
      }
      const p = m.page();
      if (p && isPanel(p)) take(m);
    };
    context.on('serviceworker', watchWorker);
    context.on('console', fromContext);
    for (const w of context.serviceWorkers()) watchWorker(w);
    return {
      lines,
      watchWorker,
      stop: () => {
        context.off('serviceworker', watchWorker);
        context.off('console', fromContext);
        for (const w of watched) w.off('console', take);
      },
    };
  }

  /**
   * Read-only, inside the Store's panel page (tasks str-5, str-6): the stored licence (only has_key, ok, stale,
   * checkedAt, refusal, sites, lot and bgPerCar leave the page; the exact text values of the licence, among them the
   * key, rep and dealer, are cut out of the console lines there), chrome.permissions.getAll(), the registered content
   * scripts and the manifest version. Then every console line is redacted and cut.
   */
  async function readPanelDiagnosis(panel: Page, lines: readonly string[]): Promise<StoreUiDiagnosis> {
    // Self-contained: Playwright runs this function inside the panel page.
    const read = await panel.evaluate(async (raw: string[]) => {
      const c = (globalThis as unknown as { chrome: PanelChrome }).chrome;
      const stored: unknown = (await c.storage.local.get('license'))['license'];
      const lic = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : null;
      const secrets = lic
        ? Object.values(lic)
            .filter((v): v is string => typeof v === 'string' && v.length >= 3)
            .sort((a, b) => b.length - a.length)
        : [];
      const scrubbed = raw.map((l) => secrets.reduce((acc, s) => acc.split(s).join('[redacted]'), l));
      const sites = lic && Array.isArray(lic['sites']) ? (lic['sites'] as unknown[]) : [];
      const all = await c.permissions.getAll();
      const scripts = await c.scripting.getRegisteredContentScripts();
      return {
        licence: lic
          ? {
              has_key: typeof lic['key'] === 'string' && lic['key'] !== '',
              ok: lic['ok'],
              stale: lic['stale'],
              checkedAt: lic['checkedAt'],
              refusal: lic['refusal'],
              sites: sites.map((s) => {
                const o = s !== null && typeof s === 'object' ? (s as Record<string, unknown>) : {};
                return { origin: o['origin'], platform: o['platform'] };
              }),
              lot: lic['lot'],
              bgPerCar: lic['bgPerCar'],
            }
          : null,
        origins: all.origins ?? [],
        scripts: scripts.map((s) => ({ id: s.id, matches: s.matches ?? [], js: s.js ?? [] })),
        version: c.runtime.getManifest().version,
        lines: scrubbed,
      };
    }, [...lines]);
    return {
      licence: licenceSummary(read.licence, Date.now()),
      granted_origins: textList(read.origins).sort(),
      registered_scripts: (Array.isArray(read.scripts) ? read.scripts : []).map((s) => ({ id: shortText(s.id, 300) ?? '', matches: textList(s.matches), js: textList(s.js) })),
      extension_version: shortText(read.version, 40),
      // Redacted before the cut, so a cut never leaves part of a token unrecognised.
      console: (Array.isArray(read.lines) ? read.lines : [])
        .filter((l): l is string => typeof l === 'string')
        .slice(0, STORE_DIAGNOSE_LINES_MAX)
        .map((l) => redactDiagnosticText(l.slice(0, 4_000)).slice(0, STORE_DIAGNOSE_LINE_MAX)),
    };
  }

  /**
   * Task str-6: a CDP session on `page` with the ServiceWorker domain on, keeping only what belongs to this extension's
   * own scope (chrome-extension://<id>/): its registrations, the versions of those registrations or with a script of
   * this extension, and their reported errors (redacted, cut). Another origin's or extension's registration is never
   * recorded. Throws STORE_SW_CDP_UNAVAILABLE (definite) when no session opens or the domain cannot be enabled.
   */
  async function watchStoreServiceWorker(page: Page) {
    const scope = `chrome-extension://${extensionId}/`;
    const regs = new Map<string, StoreUiSwRegistration>();
    const versions = new Map<string, StoreUiSwVersion>();
    const errors: string[] = [];
    let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>>;
    try {
      cdp = await page.context().newCDPSession(page);
    } catch {
      fail('STORE_SW_CDP_UNAVAILABLE');
    }
    const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.slice(0, max) : '');
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => {
      for (const r of Array.isArray(e?.registrations) ? e.registrations : []) {
        if (r?.scopeURL !== scope) continue;
        regs.set(str(r.registrationId, 40), { registration_id: str(r.registrationId, 40), scope_url: scope, deleted: r.isDeleted === true });
      }
    });
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => {
      for (const v of Array.isArray(e?.versions) ? e.versions : []) {
        if (!regs.has(str(v?.registrationId, 40)) && extensionHost(str(v?.scriptURL, 2_000)) !== extensionId) continue;
        versions.set(str(v.versionId, 40), {
          version_id: str(v.versionId, 40),
          registration_id: str(v.registrationId, 40),
          script_url: str(v.scriptURL),
          running_status: str(v.runningStatus, 40),
          status: str(v.status, 40),
        });
      }
    });
    cdp.on('ServiceWorker.workerErrorReported', (e) => {
      const m = e?.errorMessage;
      if (!m || errors.length >= STORE_SW_ERRORS_MAX) return;
      if (!regs.has(str(m.registrationId, 40)) && extensionHost(str(m.sourceURL, 2_000)) !== extensionId) return;
      const text = `${str(m.sourceURL, 500)}:${Number(m.lineNumber) || 0}:${Number(m.columnNumber) || 0} ${str(m.errorMessage, 4_000)}`;
      errors.push(redactDiagnosticText(text).slice(0, STORE_DIAGNOSE_LINE_MAX));
    });
    const detach = () => cdp.detach().catch(() => undefined);
    try {
      await cdp.send('ServiceWorker.enable');
    } catch {
      await detach();
      fail('STORE_SW_CDP_UNAVAILABLE');
    }
    return {
      scope,
      registrations: () => [...regs.values()],
      state: (): StoreUiSwState => ({ registrations: [...regs.values()].map((r) => ({ ...r })), workers: [...versions.values()].map((v) => ({ ...v })), errors: [...errors] }),
      hasLoader: () => [...versions.values()].some((v) => v.script_url === `${scope}service-worker-loader.js` && v.status !== 'redundant'),
      /** One unregister of this extension's own scope; a refusal is false, never retried. */
      unregister: () =>
        cdp.send('ServiceWorker.unregister', { scopeURL: scope }).then(
          () => true,
          () => false,
        ),
      detach,
    };
  }

  // #374: one chat memory per account, kept for the worker's life (the reader writes it, the reply sender reads it).
  const memories = new Map<string, ChatMemory>();
  const memoryOf = (account_id: string): ChatMemory => {
    let m = memories.get(account_id);
    if (!m) {
      m = options.chatMemory ? options.chatMemory(account_id) : fileChatMemory(chatMemoryFile(path.resolve(process.env['META_LISTER_DATA_DIR'] ?? 'data/worker'), account_id));
      memories.set(account_id, m);
    }
    return m;
  };
  const reply = facebookReplyFunctions(
    timing.reply,
    (note) => logger.log('warn', 'reply composer refused', note),
    // #374: whether the chat box was closed after the send or check (an open box hides the buyer's next message).
    (closed) => logger.log(closed ? 'info' : 'warn', 'reply chat box closed', { closed }),
    (ctx) => memoryOf(ctx.account.account_id),
  );

  /**
   * Task str-9: the accounts whose selling page showed Facebook's identity hold. Each one's session check answers
   * CHALLENGED (the cloud pauses the account for its salesperson) and its creates refuse before anything is filled, until
   * a read of its selling page no longer shows the notice. In memory only: after a restart the next create's precheck
   * reads the hold again.
   */
  const held = new Set<string>();
  const flagIdentityHold = (ctx: AdapterContext, where: string): void => {
    held.add(ctx.account.account_id);
    logger.log('warn', 'facebook identity hold on the selling page; the account waits for its salesperson', {
      reason: FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED,
      account_id: ctx.account.account_id,
      where,
    });
  };
  /** (Re)loads the selling page and waits until it has rendered (read only, nothing clicked). */
  const readSellingPage = async (page: Page): Promise<SellingRead> => {
    await page.goto(SELLING_URL, NAV);
    return readSellingCards(page, timing.pageRead).catch((): SellingRead => ({ state: 'unavailable', reason: 'page_error' }));
  };

  return {
    platform: 'facebook_marketplace',
    absenceIsDefinitive: false,
    requiresScreenInput: true,
    definiteFailureBeforeEffectIsNotSent: true,

    /** Task str-9: an account flagged with the identity hold answers CHALLENGED while its selling page shows the notice. */
    async checkSession(ctx: AdapterContext) {
      const id = ctx.account.account_id;
      if (held.has(id)) {
        let shown = true;
        try {
          const read = await readSellingPage(ctx.page);
          if (isBlocked(read.state)) return facebookAdapter.checkSession(ctx);
          shown = await pageShowsIdentityHold(ctx.page);
        } catch {
          // The page could not be read: the account stays held.
        }
        if (shown) {
          logger.log('warn', 'session check: the identity hold is still shown', { reason: FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED, account_id: id });
          return 'CHALLENGED';
        }
        held.delete(id);
      }
      return facebookAdapter.checkSession(ctx);
    },

    preflightCreate(pkg) {
      checkPackage(pkg);
    },

    /** Read-only, on the precheck context (no screen, nothing clicked): every refusal is a final NOT_SENT. */
    async preflightCreateUi(ctx: AdapterContext, pkg: ListingPackage): Promise<void> {
      const opened: Page[] = [];
      try {
        requirePilot(ctx);
        const site = checkPackage(pkg);
        // Task str-9: Facebook's identity hold refuses before anything opens (the checkpoint path: CHALLENGED pauses the
        // account). Read only; the notice is never clicked.
        let read: SellingRead;
        try {
          read = await readSellingPage(ctx.page);
        } catch {
          fail('STORE_SELLING_PAGE_UNAVAILABLE');
        }
        if (isBlocked(read.state)) throw blockedError(read.state);
        if (await pageShowsIdentityHold(ctx.page)) {
          flagIdentityHold(ctx, 'before_create');
          throw new IdentityHoldError();
        }
        held.delete(ctx.account.account_id);
        // Task str-10: the vehicle already shows on the selling page (either card shape): never list it twice. Read only.
        if (read.state === 'ok' && read.cards.some((c) => cardMatches(c, pkg))) fail('STORE_VEHICLE_ALREADY_ON_SELLING_PAGE');
        const context = ctx.page.context();
        try {
          await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs });
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        const panel = await openPanel(ctx.page, context, opened);
        await requireLicensed(panel);
        await requireSettings(panel, pkg);
        const extra = await extraGrants(panel);
        if (!onlySiteGrants(extra, await siteGrantPatterns(panel, site))) fail('STORE_UNEXPECTED_HOST_GRANTS');
        if ((await panel.locator(`li.row--posted[data-vin="${pkg.vin}"]`).count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        if ((await panel.locator('div.picker').count()) > 0) fail('STORE_PICKER_ALREADY_OPEN');
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_PREFLIGHT_FAILED:${errName(err)}`);
      } finally {
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    async findListing(ctx: AdapterContext, ref: ListingRef): Promise<FoundListing | null> {
      requirePilot(ctx);
      const { year, make, model, price_usd } = ref;
      if (typeof year !== 'number' || typeof make !== 'string' || typeof model !== 'string' || typeof price_usd !== 'number') {
        throw new PreconditionError('FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE');
      }
      try {
        await ctx.page.goto(SELLING_URL, NAV);
      } catch {
        throw new Error('STORE_UI_FIND_NAVIGATION_FAILED');
      }
      const read = await readSellingCards(ctx.page, timing.pageRead);
      // Task str-9: the identity hold is noted and flags the account for a person; the answer stays the same.
      const holdShown = !isBlocked(read.state) && (await pageShowsIdentityHold(ctx.page));
      if (holdShown) flagIdentityHold(ctx, 'reconcile');
      // Task str-8: a read that ends without one match records what it saw; the answer below is the same either way.
      const record = (outcome: string, extra: { captured?: SellingCapture; profile?: ProfileLookupNote } = {}) =>
        recordSellingRead(ctx.page, outcome, read, sellingEvidence(ctx), { identity_hold: holdShown, ...(extra.profile ? { profile: extra.profile } : {}) }, extra.captured).catch(
          () => undefined,
        );
      if (read.state !== 'ok') {
        if (isBlocked(read.state)) throw blockedError(read.state);
        await record('FIND_UNAVAILABLE');
        throw new Error(`STORE_UI_FIND_UNAVAILABLE:${read.state === 'unavailable' ? read.reason : 'unknown'}`);
      }
      const hits = read.cards.filter((c) => cardMatches(c, { year, make, model, price_usd }));
      if (hits.length > 1) {
        await record('FIND_AMBIGUOUS');
        throw new AmbiguousListingError('more than one active facebook listing matches this vehicle');
      }
      const [hit] = hits;
      if (!hit) {
        await record('FIND_NO_MATCH');
        return null;
      }
      // Task str-10: a card without an item link takes its id from the account's own profile page. One match there and
      // still no id is no answer: a PreconditionError, a final refusal in a create's precheck (nothing sent) and
      // non-definitive in a reconcile or verify (the job stays UNKNOWN, never resent).
      let id = hit.id;
      if (id === null) {
        const captured = await captureSellingPage(ctx.page, sellingEvidence(ctx)).catch(() => undefined);
        const prof = await linklessListingId(ctx.page, hit, { year, make, model, price_usd }, timing.pageRead);
        if (prof.blocked) throw blockedError(prof.blocked);
        if (prof.id === null) {
          await record('FIND_LISTING_ID_UNAVAILABLE', { ...(captured ? { captured } : {}), profile: prof.note });
          throw new PreconditionError('STORE_UI_FIND_LISTING_ID_UNAVAILABLE');
        }
        id = prof.id;
      }
      if (!LISTING_ID.test(id)) throw new Error('STORE_UI_LISTING_ID_INVALID');
      try {
        await ctx.page.goto(itemUrl(id), NAV);
      } catch {
        throw new Error('STORE_UI_OBSERVE_NAVIGATION_FAILED');
      }
      const item = await observeItem(ctx.page, id, timing.pageRead);
      if (item.state === 'not_found') throw new Error('STORE_UI_OBSERVE_NOT_FOUND');
      if (item.state !== 'ok') {
        if (isBlocked(item.state)) throw blockedError(item.state);
        throw new Error(`STORE_UI_OBSERVE_UNAVAILABLE:${item.state === 'unavailable' ? item.reason : 'unknown'}`);
      }
      // Seen live 2026-12-04: the real item page shows neither Make and Model lines nor one single price. The account's
      // own selling-page card did show them (cardMatches: the exact price, and the make and model as words of its
      // title), so what the item page leaves out is taken from that card. Nothing the item page shows is replaced.
      const observed: typeof item.observed = { ...item.observed };
      if (observed.price_usd === undefined && hit.price === price_usd) observed.price_usd = hit.price;
      if (observed.make === undefined) observed.make = make;
      if (observed.model === undefined) observed.model = model;
      // The Store writes at least STORE_MIN_MILEAGE miles (storeMileage): that figure on the page is the package's own.
      const wantMiles = (ref as { mileage?: unknown }).mileage;
      if (typeof wantMiles === 'number' && observed.mileage === storeMileage(wantMiles)) observed.mileage = wantMiles;
      const found = foundFromObserved(id, observed, 'ACTIVE');
      const { fields, observed_fields: seen = [] } = found;
      // The Store writes "model trim" into Model and Facebook may change letter case; compare as the form check does.
      if (seen.includes('model') && modelMatches(fields.model, model)) fields.model = model;
      if (seen.includes('make') && fields.make.trim().toLowerCase() === make.trim().toLowerCase()) fields.make = make;
      return found;
    },

    /**
     * Read only (task fbw-1): the item page, then the seller's list when the item page cannot tell (verifyFacebookRetired).
     * Its answer is the listing's STATUS and nothing else:
     * - sold on the item page: status SOLD; "no longer available" on the item page: null (gone);
     * - still offered on the item page: ACTIVE with no observed field (observed_fields []), so listingMatches is always
     *   insufficient_observation: an UPDATE_LISTING is never "already done" from the few fields the page shows (trim,
     *   title, photos, VIN and stock are not among them), and reaches updateListing, which refuses it before any click;
     * - the item page cannot tell and the id is merely not on the selling list (OFF_LIST): throws. The list may be paged,
     *   so that is no proof of retirement (findRetireTarget fails closed on the same evidence);
     * - anything else unclear: throws.
     * So a precheck never reads "already retired" and a verify never reads "retired" from doubt. A login page or security
     * check throws SessionLostError (the executor pauses the account).
     */
    async getListing(ctx: AdapterContext, externalId: string): Promise<FoundListing | null> {
      requirePilot(ctx);
      const v = await verifyFacebookRetired(ctx.page, { external_listing_id: externalId }, timing.retire);
      if (v.state === 'unknown') throw new Error(`STORE_UI_LISTING_UNREADABLE:${fixedCode(v.reason, 'unclear')}`);
      if (v.state === 'absent') {
        if (v.observed_status === 'SOLD') return foundFromObserved(externalId, {}, 'SOLD');
        if (v.observed_status === 'GONE') return null;
        throw new Error('STORE_UI_LISTING_UNREADABLE:off_list_only');
      }
      return foundFromObserved(externalId, {}, 'ACTIVE');
    },

    /** Not built for the Store-UI operator: refused before anything is clicked, so the executor ends it NOT_SENT. */
    async updateListing(ctx: AdapterContext): Promise<void> {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('STORE_UI_NOT_PILOT');
      throw new ActionDefiniteFailureError(STORE_UI_UPDATE_NOT_SUPPORTED);
    },

    /**
     * RETIRE_LISTING (task fbw-1): Mark as sold on this account's own item page, only for the vehicle retireTarget names.
     * Every failure before the first click is a definite failure with a fixed code (nothing changed); the attempt scope
     * is consumed by retireFacebookListing just before that click, and every doubt after it is ActionOutcomeUnknownError,
     * passed on as it is (the executor reconciles by reading, never clicks again).
     */
    async retireListing(ctx: AdapterContext, externalId: string, payload?: RetireListingPayload): Promise<void> {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('STORE_UI_NOT_PILOT');
      const scope = ctx.screen?.scope;
      if (!scope || scopeKind(scope) !== 'attempt') throw new ActionDefiniteFailureError('STORE_UI_ATTEMPT_SCOPE_MISSING');
      let target: RetireTarget | null = null;
      try {
        target = (await options.retireTarget?.(ctx.account.account_id, externalId, payload)) ?? null;
      } catch {
        target = null;
      }
      if (!target || target.external_listing_id !== externalId) throw new ActionDefiniteFailureError('STORE_UI_RETIRE_TARGET_UNAVAILABLE');
      try {
        await retireFacebookListing(ctx.page, target, { scope, mode: 'mark_sold', timing: timing.retire });
      } catch (err) {
        if (err instanceof ActionOutcomeUnknownError) throw err;
        // retireFacebookListing throws anything else only before its first click.
        if (err instanceof SessionLostError) throw new ActionDefiniteFailureError(`STORE_UI_RETIRE_SESSION_${err.state}`);
        if (err instanceof PreconditionError || err instanceof AmbiguousListingError || err instanceof RetireReadError) {
          throw new ActionDefiniteFailureError(fixedCode(err.message, 'STORE_UI_RETIRE_REFUSED'));
        }
        throw new ActionDefiniteFailureError(`STORE_UI_RETIRE_FAILED:${errName(err)}`);
      }
    },

    /** SYNC_INBOX (task fbw-1): read only, on this account's own page. */
    async readInbox(ctx: AdapterContext): Promise<InboxThread[]> {
      requirePilot(ctx);
      const read = await readFacebookInbox(ctx.page, timing.inbox, memoryOf(ctx.account.account_id)).catch(async (err: unknown) => {
        // A read stopped by an open dialog keeps one picture of the page on the box (0600), so a person can see what
        // the dialog is. The file is overwritten each time; nothing of it is logged or sent.
        // The same for a read stopped by Facebook's restriction words (seen live 2026-12-04 16:40Z with no record of
        // which words or where): one picture, so a person can tell a real restriction from a banner that only uses the words.
        const restrictedStop = err instanceof Error && /ACCOUNT_RESTRICTED/.test(`${err.message} ${(err as { code?: string }).code ?? ''}`);
        if (restrictedStop || (err instanceof Error && /DIALOG_OPEN/i.test(`${err.message} ${(err as { code?: string }).code ?? ''} ${(err as { reason?: string }).reason ?? ''}`))) {
          const dir = options.evidenceDir ?? defaultEvidenceDir();
          const png = await ctx.page.screenshot({ type: 'png', timeout: 5_000 }).catch(() => null);
          if (png) {
            try {
              mkdirSync(dir, { recursive: true, mode: 0o700 });
              writeFileSync(path.join(dir, restrictedStop ? 'inbox-restricted.png' : 'inbox-dialog-open.png'), png, { mode: 0o600 });
            } catch {
              // The picture is a help only.
            }
          }
        }
        throw err;
      });
      // Seen live 2026-12-04: a read that left every conversation out reported "0 threads" and nothing else. The fixed
      // codes of what was left out (never a name or a message) say why.
      const skipped: Record<string, number> = {};
      for (const code of read.skipped) skipped[code] = (skipped[code] ?? 0) + 1;
      logger.log(read.skipped.length > 0 ? 'warn' : 'info', 'inbox read', { threads: read.threads.length, skipped, ...inboxReadNotes(read) });
      return threadsWithListingFacts(read);
    },

    /**
     * SEND_REPLY (task fbw-1): one reply, one Enter, read back (sendFacebookReply). This attempt's scope is used once,
     * before anything is typed. A refusal or a session stop before the Enter is a definite failure with a fixed code
     * (nothing was sent); a send that is not read back is ActionOutcomeUnknownError (REPLY_<observed>).
     */
    async sendReply(ctx: AdapterContext, threadId: string, text: string): Promise<void> {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('STORE_UI_NOT_PILOT');
      const scope = ctx.screen?.scope;
      if (!scope || scopeKind(scope) !== 'attempt') throw new ActionDefiniteFailureError('STORE_UI_ATTEMPT_SCOPE_MISSING');
      if (!consumeAttemptScope(scope)) throw new ActionDefiniteFailureError('STORE_UI_ATTEMPT_SCOPE_USED');
      try {
        await reply.sendReply(ctx, threadId, text);
      } catch (err) {
        if (err instanceof ActionOutcomeUnknownError || err instanceof ActionDefiniteFailureError) throw err;
        // sendFacebookReply throws anything else only before the Enter.
        if (err instanceof SessionLostError) throw new ActionDefiniteFailureError(`REPLY_SESSION_${err.state}`);
        if (err instanceof PreconditionError) throw new ActionDefiniteFailureError(fixedCode(err.message, 'REPLY_REFUSED'));
        throw new ActionDefiniteFailureError(`REPLY_FAILED:${errName(err)}`);
      }
    },

    /** Read only: our reply after the buyer's message, null only for a thread read in full without it (never on doubt). */
    async findReply(ctx: AdapterContext, threadId: string, afterMessageId: string | null, text: string): Promise<{ external_message_id: string } | null> {
      requirePilot(ctx);
      return reply.findReply(ctx, threadId, afterMessageId, text);
    },

    async createListing(ctx: AdapterContext, pkg: ListingPackage): Promise<CreatedListing> {
      const attention: string[] = [];
      const opened: Page[] = [];
      let createTab: Page | undefined;
      let publishClicked = false;
      let succeeded = false;
      /** The side panel, once this job opened the Store's picker in it (closed again on a failure before Publish). */
      let pickerPanel: Page | undefined;
      /** #374: the step this create is in, and its Store panel once open (both for recordCreateError). */
      let step: CreateStep = 'extension';
      const at = (s: CreateStep) => {
        step = s;
      };
      let storePanel: Page | undefined;
      try {
        requirePilot(ctx);
        // Task str-9: an account flagged with the identity hold refuses before the screen or the scope is used.
        if (held.has(ctx.account.account_id)) fail(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED);
        const sc = ctx.screen;
        if (!sc || scopeKind(sc.scope) !== 'attempt') fail('SCREEN_CONTEXT_MISSING');
        if (!consumeAttemptScope(sc.scope)) fail('SCOPE_ALREADY_USED');
        const site = checkPackage(pkg);
        const sourceUrl = pkg.source_url as string;
        const vin = pkg.vin;
        const context = ctx.page.context();
        try {
          await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs });
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        at('panel');
        const panel = await openPanel(ctx.page, context, opened);
        storePanel = panel;
        at('license');
        await requireLicensed(panel);
        at('site-grant');
        await ensureSiteGrant(panel, site, sc.screen);

        const postedRows = panel.locator(`li.row--posted[data-vin="${vin}"]`);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        await sendFromVdp(context, sourceUrl, opened, at);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        at('settings');
        await requireSettings(panel, pkg);
        at('fill-row');

        // The hero unit leaves the list, and the fill report's "Fill next" also carries a VIN: exactly one Fill here.
        const fillButton = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"] [data-action="fill"]`);
        const count = await until(async () => {
          const n = await fillButton.count();
          return n > 0 ? n : undefined;
        }, timing.uiMs, timing.pollMs);
        if (count === undefined) fail((await panel.locator('div.error').count()) > 0 ? 'STORE_PANEL_ERROR' : 'STORE_ROW_NOT_FOUND');
        if (count !== 1) fail('STORE_ROW_AMBIGUOUS');
        if (context.pages().some((p) => !p.isClosed() && isCreateTab(p))) fail('STORE_CREATE_TAB_ALREADY_OPEN');

        at('price');
        await setRowPrice(panel, vin, pkg.price_usd, timing, logger);

        // D47 unattended create, no approved hash: the text Fill will type is the row's written text once it holds still
        // (str-11). Guarded here, before Fill; the pre-publish check then requires the typed text to hash to it.
        let formPkg = pkg;
        let typedSha: string | undefined;
        if (unattendedWithoutHash(pkg)) {
          at('description');
          const row = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"]`).filter({ has: panel.locator('[data-action="fill"]') });
          if ((await row.count()) !== 1) fail('STORE_ROW_UNREADABLE');
          const copy = row.locator('p.copy-text');
          if ((await copy.count()) !== 1) fail('STORE_ROW_UNREADABLE');
          const tagBox = row.locator('span.copy-tag').first();
          let last: { text: string; tag: string } | undefined;
          const written = await until(async () => {
            const c = { text: (await copy.textContent()) ?? '', tag: ((await tagBox.textContent().catch(() => null)) ?? '').trim() };
            const prev = last;
            last = c;
            return c.tag === STORE_WRITTEN_TAG && c.text.trim() !== '' && prev?.tag === c.tag && prev.text === c.text ? c.text : undefined;
          }, timing.describeMs, timing.pollMs);
          if (written === undefined) fail('STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN');
          const problem = unattendedDescriptionProblem(written, pkg);
          if (problem) fail(problem);
          typedSha = descriptionSha256(written);
          formPkg = { ...pkg, expected_description_sha256: typedSha };
        }

        const bg = pkg.bg_scene !== undefined ? { scene: pkg.bg_scene, indexes: pkg.bg_photo_indexes as readonly number[] } : undefined;
        if ((await panel.locator('div.picker').count()) > 0) fail('STORE_PICKER_ALREADY_OPEN');
        at('fill-report-dismiss');
        if (bg) await dismissFillReport(panel);
        const pagesBefore = new Set(context.pages());
        const keepNew = () => {
          for (const p of context.pages()) if (!pagesBefore.has(p) && !opened.includes(p)) opened.push(p);
        };
        at('fill-click');
        await fillButton.click({ timeout: timing.uiMs });
        if (bg) {
          at('picker-open');
          // With a background setting the Store opens its picker instead of Facebook (main.ts 'fill' @0d14a5c).
          const seen = await until(async () => {
            if ((await panel.locator('div.picker').count()) > 0) return 'picker' as const;
            if (context.pages().some((p) => !pagesBefore.has(p) && !p.isClosed() && isCreateTab(p))) return 'tab' as const;
            return undefined;
          }, timing.pickerMs, timing.pollMs);
          if (seen !== 'picker') {
            keepNew();
            fail('STORE_PICKER_NOT_OPENED');
          }
          pickerPanel = panel;
          await drivePicker(panel, bg.scene, bg.indexes, pkg.omit_photo_indexes ?? [], at);
          at('fill-picked');
          const fillPicked = panel.locator('div.picker div.picker-footer button[data-action="fill-picked"]');
          if ((await fillPicked.count()) !== 1) fail('STORE_PICKER_FILL_MISSING');
          const enabled = await until(async () => ((await fillPicked.isEnabled()) ? true : undefined), timing.uiMs, timing.pollMs);
          if (!enabled) fail('STORE_PICKER_FILL_DISABLED');
          await fillPicked.click({ timeout: timing.uiMs });
        }
        at('fill-tab');
        const next = await until(async (): Promise<{ tab?: Page; code?: string } | undefined> => {
          const t = context.pages().find((p) => !pagesBefore.has(p) && !p.isClosed() && isCreateTab(p));
          if (t) return { tab: t };
          if (bg && (await panel.locator('div.picker-pause').count()) > 0) return { code: 'STORE_PICKER_PAUSED' };
          if (!bg && (await panel.locator('div.picker').count()) > 0) return { code: 'STORE_PICKER_UNEXPECTED' };
          return undefined;
        }, timing.uiMs, timing.pollMs);
        if (!next?.tab) {
          keepNew();
          fail(next?.code ?? 'STORE_FILL_TAB_NOT_OPENED');
        }
        createTab = next.tab;
        const tab = createTab;
        const banner = tab.locator('#dreidas-fb-status');
        at('fill-banner');
        const filled = await until(
          async (): Promise<FillBanner | undefined> => {
            if (tab.isClosed()) return { state: 'failed', code: 'STORE_FILL_TAB_CLOSED' };
            const b = await readBanner(banner);
            const c = classifyFillBanner(b?.text ?? null, b?.cls ?? '');
            return c.state === 'pending' ? undefined : c;
          },
          bg ? timing.bgFillMs : timing.fillMs,
          timing.pollMs,
        );
        if (!filled) fail('STORE_FILL_TIMEOUT');
        if (filled.state === 'failed') fail(filled.code);
        if (filled.state === 'filled') attention.push(...filled.attention);

        if (bg) {
          at('fill-report');
          // The Store's own account of the photos it uploaded: every sealed photo with the scene, none kept.
          const want = expectedBackgroundsSentence(bg.indexes.length, bg.scene);
          const text = panel.locator('div.fill-report span.fill-report-text');
          const report = await until(async () => {
            if ((await text.count()) !== 1) return undefined;
            const t = (await text.textContent()) ?? '';
            return want !== undefined && t.includes(want) ? ('applied' as const) : t.includes('Backgrounds:') ? ('other' as const) : undefined;
          }, timing.fillReportMs, timing.pollMs);
          if (report === 'other') fail('STORE_BACKGROUNDS_NOT_APPLIED');
          if (report !== 'applied') fail((await text.count()) === 1 ? 'STORE_BACKGROUNDS_NOT_APPLIED' : 'STORE_FILL_REPORT_MISSING');
        }
        // #374: Facebook opens Next only with both colors; the Store skips a dealer color name it cannot translate.
        at('colors');
        const colorsLeft = await fillMissingColors(tab, { make: pkg.make, ...(await queuedColors(panel, vin)) }, { logger, screenshotMs: timing.uiMs, pollMs: timing.pollMs });
        // cty-2: with a city in the package, the Location step first; then the pre-publish check (Location included).
        at('location-and-form-check');
        await prepareFormForPublish(tab, formPkg, {
          evidenceDir: options.evidenceDir ?? defaultEvidenceDir(),
          logger,
          screenshotMs: timing.uiMs,
          locationMs: timing.locationMs,
          pollMs: timing.pollMs,
          assistAccountId: ctx.account.account_id,
        });

        const publish = tab.locator('[role="button"][aria-label="Publish"]');
        if (!(await publish.first().isVisible())) {
          at('next');
          await pressNext(tab, colorsLeft, timing);
          try {
            await publish.first().waitFor({ state: 'visible', timeout: timing.uiMs });
          } catch {
            fail('STORE_PUBLISH_NOT_AVAILABLE');
          }
        }
        at('publish-button');
        if ((await publish.count()) !== 1) fail('STORE_PUBLISH_NOT_AVAILABLE');

        // From here on the outcome may be a real listing: every failure is UNKNOWN, never a reason to resend.
        publishClicked = true;
        await publish.click({ timeout: timing.uiMs });

        const posted = await until(
          async () => {
            if (tab.isClosed()) return 'closed' as const;
            const s = classifyPublishBanner((await readBanner(banner))?.text ?? null);
            return s === 'pending' ? undefined : s;
          },
          timing.publishMs,
          timing.pollMs,
        );
        if (posted === 'posted_not_told') attention.push('STORE_COLLEAGUES_NOT_TOLD');
        else if (posted !== 'posted') attention.push('STORE_PUBLISH_NOT_SEEN_BY_EXTENSION');

        // Task str-9: the identity hold after Publish changes no outcome; it is an attention note and flags the account.
        const id = await identifyPublishedListing(ctx.page, pkg, timing, {
          ...sellingEvidence(ctx),
          onIdentityHold: () => {
            flagIdentityHold(ctx, 'after_publish');
            if (!attention.includes(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED)) attention.push(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED);
          },
        });
        succeeded = true;
        // The listing is identified; the panel's Posted mark is a note, never a reason to doubt it.
        try {
          const marked = await until(async () => ((await postedRows.count()) > 0 ? true : undefined), timing.postedRowMs, timing.pollMs);
          if (!marked) attention.push('STORE_QUEUE_NOT_MARKED_POSTED');
        } catch {
          attention.push('STORE_QUEUE_NOT_MARKED_POSTED');
        }
        return { external_listing_id: id, ...(attention.length > 0 ? { attention } : {}), ...(typedSha ? { description_sha256: typedSha } : {}) };
      } catch (err) {
        if (publishClicked) throw err instanceof ActionOutcomeUnknownError ? err : new ActionOutcomeUnknownError('STORE_UI_ERROR_AFTER_PUBLISH');
        if (err instanceof ActionDefiniteFailureError) throw err;
        if (err instanceof PreconditionError) throw new ActionDefiniteFailureError(err.message);
        // #374: the stop names its step (a fixed name, safe for the ledger); what the page showed stays on the box.
        await recordCreateError(step, err, { panel: storePanel, createTab }, { ...sellingEvidence(ctx), screenshotMs: Math.min(timing.uiMs, 5_000) });
        throw new ActionDefiniteFailureError('STORE_UI_ERROR_BEFORE_PUBLISH', `${errName(err)}@${step}`);
      } finally {
        // The side panel outlives the job: a picker this job left open would refuse the next one (STORE_PICKER_ALREADY_OPEN).
        // Its Cancel only forgets the open picker (main.ts 'close-picker' @0d14a5c); the scene choices stay and the next
        // job's Reset clears them. Best effort; never after Publish.
        if (pickerPanel && !publishClicked && !pickerPanel.isClosed()) {
          const cancel = pickerPanel.locator('div.picker div.picker-footer button[data-action="close-picker"]');
          if ((await cancel.count().catch(() => 0)) === 1) await cancel.click({ timeout: timing.uiMs }).catch(() => undefined);
        }
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
        // An unknown outcome leaves the create tab alone: closing it could cut off a publish still in flight.
        if (createTab && !createTab.isClosed() && (!publishClicked || succeeded)) await createTab.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    /**
     * The owner's look before approval (worker stopped, owner-approved window): Send to Market Lister, the row's
     * description and price checked against the sealed package, Fill on Facebook up to the picker, the sealed tiles
     * painted with the pinned scene and ONE real Generate. Refused before Generate when the description or the price
     * differs. Never clicks Fill picked, so no Facebook tab opens and nothing is published; the picker is cancelled at
     * the end. Consumes no attempt scope.
     */
    async previewBackgrounds(ctx: AdapterContext, screen: AccountScreen, pkg: ListingPackage): Promise<StoreUiPreview> {
      const opened: Page[] = [];
      let pickerPanel: Page | undefined;
      try {
        requirePilot(ctx);
        const site = checkPackage(pkg);
        if (pkg.bg_scene === undefined || pkg.bg_photo_indexes === undefined) throw new PreconditionError('STORE_PREVIEW_NEEDS_BACKGROUND');
        const scene = pkg.bg_scene;
        const sealed = [...pkg.bg_photo_indexes];
        const vin = pkg.vin;
        const context = ctx.page.context();
        try {
          await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs });
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        const panel = await openPanel(ctx.page, context, opened);
        await requireLicensed(panel);
        await requireSettings(panel, pkg);
        await ensureSiteGrant(panel, site, screen);
        const postedRows = panel.locator(`li.row--posted[data-vin="${vin}"]`);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        await sendFromVdp(context, pkg.source_url as string, opened);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        await requireSettings(panel, pkg);
        const fillButton = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"] [data-action="fill"]`);
        const count = await until(async () => {
          const n = await fillButton.count();
          return n > 0 ? n : undefined;
        }, timing.uiMs, timing.pollMs);
        if (count === undefined) fail((await panel.locator('div.error').count()) > 0 ? 'STORE_PANEL_ERROR' : 'STORE_ROW_NOT_FOUND');
        if (count !== 1) fail('STORE_ROW_AMBIGUOUS');

        // What the fill will type and price, read from the row (the copy box is a <details>; textContent reads it closed).
        const row = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"]`).filter({ has: panel.locator('[data-action="fill"]') });
        if ((await row.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const copy = row.locator('p.copy-text');
        if ((await copy.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const text = await until(async () => {
          const t = (await copy.textContent()) ?? '';
          return descriptionSha256(t) === pkg.expected_description_sha256 ? t : undefined;
        }, timing.sendMs, timing.pollMs);
        if (text === undefined) fail('STORE_PREVIEW_DESCRIPTION_MISMATCH');
        const tag = ((await row.locator('span.copy-tag').first().textContent().catch(() => null)) ?? '').trim();
        const priceBox = row.locator('input[data-field="manualPrice"]');
        if ((await priceBox.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const shown = await priceBox.inputValue();
        const usd = Math.round(Number(shown.replace(/[^\d.]/g, '')));
        if (usd !== pkg.price_usd) fail('STORE_PREVIEW_PRICE_MISMATCH');

        if (context.pages().some((p) => !p.isClosed() && isCreateTab(p))) fail('STORE_CREATE_TAB_ALREADY_OPEN');
        if ((await panel.locator('div.picker').count()) > 0) fail('STORE_PICKER_ALREADY_OPEN');
        await dismissFillReport(panel);
        const pagesBefore = new Set(context.pages());
        const keepNew = () => {
          for (const p of context.pages()) if (!pagesBefore.has(p) && !opened.includes(p)) opened.push(p);
        };
        await fillButton.click({ timeout: timing.uiMs });
        const seen = await until(async () => {
          if ((await panel.locator('div.picker').count()) > 0) return 'picker' as const;
          if (context.pages().some((p) => !pagesBefore.has(p) && !p.isClosed() && isCreateTab(p))) return 'tab' as const;
          return undefined;
        }, timing.pickerMs, timing.pollMs);
        if (seen !== 'picker') {
          keepNew();
          fail('STORE_PICKER_NOT_OPENED');
        }
        pickerPanel = panel;
        await drivePicker(panel, scene, sealed, pkg.omit_photo_indexes ?? []);
        keepNew();
        const cells = await readCells(panel);
        const picker_png = await panel.locator('div.picker div.picker-grid').screenshot({ timeout: timing.uiMs }).catch(() => null);
        const inSealed = new Set(sealed);
        return {
          vin,
          scene,
          sealed_indexes: sealed,
          tiles: cells.map((c) => ({ num: c.num, kind: c.kind, scene: c.hasScene, off: c.off, over: c.over })),
          edited: cells.filter((c) => c.num !== null && inSealed.has(c.num) && c.kind === 'ready').length,
          picker_png,
          description: { text, sha256: descriptionSha256(text), length: text.replace(/\r\n/g, '\n').trim().length, tag },
          price: { shown, usd },
          photos: { uploads: cells.filter((c) => !c.off && !c.over).length, cap: STORE_UI_PHOTO_CAP },
        };
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_PREVIEW_FAILED:${errName(err)}`);
      } finally {
        // Cancel, never Fill picked: the edits stay cached at the edge for the approved job.
        if (pickerPanel && !pickerPanel.isClosed()) {
          const cancel = pickerPanel.locator('div.picker div.picker-footer button[data-action="close-picker"]');
          if ((await cancel.count().catch(() => 0)) === 1) await cancel.click({ timeout: timing.uiMs }).catch(() => undefined);
        }
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    /**
     * Task str-3: the owner's look at the Store's own description and price before approval (worker stopped). The same
     * steps as previewBackgrounds up to reading the row: the package checks except the approved description hash (it
     * may be absent or anything: this is how the owner gets the text to approve), the panel, licence, settings and
     * site grant, Send to Market Lister, exactly one row with a fill button, then its description once the Store has
     * written one, and its price. Never clicks Fill, never opens the picker, Generate or Facebook, never contacts the
     * cloud and consumes no attempt scope. Every page it opened is closed on every path.
     */
    async previewDescription(ctx: AdapterContext, screen: AccountScreen, pkg: ListingPackage): Promise<StoreUiDescriptionPreview> {
      const opened: Page[] = [];
      try {
        requirePilot(ctx);
        const site = checkPackage(pkg, false);
        const vin = pkg.vin;
        const context = ctx.page.context();
        try {
          await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs });
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        const panel = await openPanel(ctx.page, context, opened);
        await requireLicensed(panel);
        await requireSettings(panel, pkg);
        await ensureSiteGrant(panel, site, screen);
        const postedRows = panel.locator(`li.row--posted[data-vin="${vin}"]`);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        await sendFromVdp(context, pkg.source_url as string, opened);
        if ((await postedRows.count()) > 0) fail('STORE_ROW_ALREADY_POSTED');
        await requireSettings(panel, pkg);
        const fillButton = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"] [data-action="fill"]`);
        const count = await until(async () => {
          const n = await fillButton.count();
          return n > 0 ? n : undefined;
        }, timing.uiMs, timing.pollMs);
        if (count === undefined) fail((await panel.locator('div.error').count()) > 0 ? 'STORE_PANEL_ERROR' : 'STORE_ROW_NOT_FOUND');
        if (count !== 1) fail('STORE_ROW_AMBIGUOUS');

        // Read exactly as previewBackgrounds reads it (the copy box is a <details>; textContent reads it closed).
        const row = panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"]`).filter({ has: panel.locator('[data-action="fill"]') });
        if ((await row.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const copy = row.locator('p.copy-text');
        if ((await copy.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const tagBox = row.locator('span.copy-tag').first();
        const readCopy = async () => ({
          text: (await copy.textContent()) ?? '',
          tag: ((await tagBox.textContent().catch(() => null)) ?? '').trim(),
        });
        const first = await until(async () => {
          const c = await readCopy();
          return c.text.trim() !== '' ? c : undefined;
        }, timing.sendMs, timing.pollMs);
        if (first === undefined) fail('STORE_PREVIEW_DESCRIPTION_EMPTY');

        // Task str-11: wait, bounded, until the row shows its written text and it holds still for one more read.
        // Only reads the panel: no message to the Store, so no describe call and no storage write of ours.
        const texts: StoreUiDescriptionPreview['texts'] = { standard: null, written: null };
        const note = (c: { text: string; tag: string }) => {
          if (c.text.trim() === '') return;
          const seen = { tag: c.tag, text: c.text, length: descriptionLength(c.text) };
          if (c.tag === STORE_WRITTEN_TAG) texts.written = seen;
          else texts.standard = seen;
        };
        note(first);
        const watchFrom = Date.now();
        let last = first;
        const settled = await until(async () => {
          const c = await readCopy();
          note(c);
          const prev = last;
          last = c;
          return c.tag === STORE_WRITTEN_TAG && c.text.trim() !== '' && prev.tag === c.tag && prev.text === c.text ? c : undefined;
        }, timing.describeMs, timing.pollMs);
        const waited_ms = Date.now() - watchFrom;

        const priceBox = row.locator('input[data-field="manualPrice"]');
        if ((await priceBox.count()) !== 1) fail('STORE_PREVIEW_ROW_UNREADABLE');
        const shown = await priceBox.inputValue();
        const usd = Math.round(Number(shown.replace(/[^\d.]/g, '')));
        if (settled === undefined) return { vin, kind: 'undetermined', description: null, texts, waited_ms, price: { shown, usd } };
        const text = settled.text;
        return {
          vin,
          kind: STORE_WRITTEN_TAG,
          description: { text, sha256: descriptionSha256(text), length: descriptionLength(text), tag: settled.tag },
          texts,
          waited_ms,
          price: { shown, usd },
        };
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_PREVIEW_FAILED:${errName(err)}`);
      } finally {
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    /**
     * Task str-4: removes every optional host grant the Store manifest does not declare (extraGrants), one origin at a
     * time with chrome.permissions.remove inside the Store's own panel page, then reads them again and fails
     * STORE_EXTRA_GRANTS_REMAIN if any is left. The bridge build 1.4.3 (same extension id) left the Facebook site grant (FACEBOOK_BASE_URL/*)
     * granted, which the Store never asks for, so ensureSiteGrant rightly refuses STORE_UNEXPECTED_HOST_GRANTS. A
     * dealer-site grant, and the photo host the Store asks for beside it (#446), is optional too and goes the same way;
     * ensureSiteGrant asks for them again through the Store's allow dialog. Opens no dealer page, no Facebook page and no cloud connection; never touches queue rows,
     * settings, the licence or the picker, and consumes no attempt scope. Every page it opened is closed on every path.
     */
    async revokeExtraGrants(ctx: AdapterContext): Promise<StoreUiRevokedGrants> {
      const opened: Page[] = [];
      try {
        requirePilot(ctx);
        const context = ctx.page.context();
        try {
          await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs });
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        const panel = await openPanel(ctx.page, context, opened);
        const before = await extraGrants(panel);
        for (const origin of before) {
          // A refusal (Chrome throws for a required grant) is read back below as a grant that remains.
          await panel.evaluate(async (o) => {
            try {
              return await (globalThis as unknown as { chrome: PanelChrome }).chrome.permissions.remove({ origins: [o] });
            } catch {
              return false;
            }
          }, origin);
        }
        const remaining = await extraGrants(panel);
        if (remaining.length > 0) fail('STORE_EXTRA_GRANTS_REMAIN');
        return { removed: before.filter((o) => !remaining.includes(o)), remaining };
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_REVOKE_FAILED:${errName(err)}`);
      } finally {
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    /**
     * Task str-5: a read-only look at why the Store does not register 'dealer:<origin>' (STORE_SITE_SCRIPT_MISSING).
     * It listens to the console of the Store's service worker (also one that starts later) and of its panel page,
     * keeping only the Store's own '[market-lister]' lines, opens the panel, waits diagnoseWaitMs so the worker's
     * startup reconcile can log, then reads inside the panel page: the stored licence (only has_key, ok, stale,
     * checkedAt, refusal, sites, lot and bgPerCar leave the page; the exact text values of the licence, among them the
     * key, rep and dealer, are cut out of the console lines there), chrome.permissions.getAll(), the registered content
     * scripts and the manifest version. Never clicks, never sends, never writes storage, permissions or scripts, never
     * opens a dealer, Facebook or cloud page and consumes no attempt scope. Every page it opened is closed and every
     * listener removed on every path.
     */
    async diagnoseStore(ctx: AdapterContext): Promise<StoreUiDiagnosis> {
      const opened: Page[] = [];
      let stopListening = (): void => undefined;
      try {
        requirePilot(ctx);
        const context = ctx.page.context();
        const listen = listenStoreConsole(context);
        stopListening = listen.stop;
        try {
          listen.watchWorker(await acquireExtensionWorker(context, { expectedId: extensionId, serviceWorkerTimeoutMs: timing.serviceWorkerMs }));
        } catch {
          fail('STORE_EXTENSION_NOT_LOADED');
        }
        const panel = await openPanel(ctx.page, context, opened);
        await sleep(timing.diagnoseWaitMs);
        return await readPanelDiagnosis(panel, listen.lines);
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_DIAGNOSE_FAILED:${errName(err)}`);
      } finally {
        stopListening();
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },
    /**
     * Task str-6: the profile still carries the bridge build 1.4.3's service-worker registration under the Store's
     * extension id, so the Store 1.3.0 worker (whose reconcile registers 'dealer:<origin>') never took over and
     * store-diagnose shows registered_scripts [] beside a granted, licensed site. Through a CDP session on this
     * account's page it records the extension scope's registrations, versions and errors, unregisters that one scope
     * (ServiceWorker.unregister, once, never retried) and waits (swDeleteMs) for the deletion. It then detaches and
     * calls relaunch() exactly once: the caller closes this account's browser through its BrowserSupervisor and opens it
     * again, the normal launch, and answers that browser's page. There it waits (swRestartMs) for the Store's own
     * chrome-extension://<id>/service-worker-loader.js, opens the panel and reads, read-only as diagnoseStore does, the
     * registered content scripts, the granted origins and the '[market-lister]' console lines (redacted), plus the
     * same CDP record again. A failure of that read is reported as after.read_error, so the before record is kept.
     * Never touches another origin's or extension's data, cookies, storage or service workers (no Storage.* or
     * Network.* call), never opens a dealer, Facebook or cloud page, never clicks, never writes extension storage,
     * permissions or scripts, and consumes no attempt scope. Every page it opened is closed, every CDP session
     * detached and every listener removed on every path. UNVERIFIED on the G10 until an owner-run reset.
     */
    async resetStoreServiceWorker(ctx: AdapterContext, relaunch: () => Promise<Page>): Promise<StoreUiSwReset> {
      const opened: Page[] = [];
      const cleanups: (() => Promise<unknown> | void)[] = [];
      try {
        requirePilot(ctx);
        const before = await watchStoreServiceWorker(ctx.page);
        cleanups.push(before.detach);
        await until(async () => (before.registrations().length > 0 && before.state().workers.length > 0 ? true : undefined), timing.swReadMs, timing.pollMs);
        const beforeState = before.state();
        let unregistered = false;
        let deleted = false;
        if (beforeState.registrations.some((r) => !r.deleted)) {
          unregistered = await before.unregister();
          if (unregistered) {
            deleted = (await until(async () => (before.registrations().every((r) => r.deleted) ? true : undefined), timing.swDeleteMs, timing.pollMs)) === true;
          }
        }
        await before.detach();
        let page: Page;
        try {
          page = await relaunch();
        } catch (err) {
          fail(`STORE_SW_RELAUNCH_FAILED:${errName(err)}`);
        }
        const context = page.context();
        const listen = listenStoreConsole(context);
        cleanups.push(listen.stop);
        const after = await watchStoreServiceWorker(page);
        cleanups.push(after.detach);
        const loaderUrl = `chrome-extension://${extensionId}/service-worker-loader.js`;
        const loaderSeen = (): boolean => after.hasLoader() || context.serviceWorkers().some((w) => w.url() === loaderUrl);
        await until(async () => (loaderSeen() ? true : undefined), timing.swRestartMs, timing.pollMs);
        let diagnosis: StoreUiDiagnosis | null = null;
        let readError: string | null = null;
        try {
          const panel = await openPanel(page, context, opened);
          await sleep(timing.diagnoseWaitMs);
          diagnosis = await readPanelDiagnosis(panel, listen.lines);
        } catch (err) {
          readError = err instanceof ActionDefiniteFailureError ? err.reason : `STORE_UI_DIAGNOSE_FAILED:${errName(err)}`;
        }
        return {
          before: beforeState,
          unregistered,
          deleted_before_relaunch: deleted,
          after: {
            ...after.state(),
            store_worker_seen: loaderSeen(),
            registered_scripts: diagnosis?.registered_scripts ?? [],
            granted_origins: diagnosis?.granted_origins ?? [],
            extension_version: diagnosis?.extension_version ?? null,
            licence: diagnosis?.licence ?? null,
            console: diagnosis?.console ?? listen.lines.slice(0, STORE_DIAGNOSE_LINES_MAX).map((l) => redactDiagnosticText(l).slice(0, STORE_DIAGNOSE_LINE_MAX)),
            read_error: readError,
          },
        };
      } catch (err) {
        if (err instanceof ActionDefiniteFailureError) throw new PreconditionError(err.reason);
        if (err instanceof PreconditionError || err instanceof SessionLostError) throw err;
        throw new PreconditionError(`STORE_UI_RESET_FAILED:${errName(err)}`);
      } finally {
        for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => undefined);
        for (const p of opened) if (!p.isClosed()) await p.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    },

    // D49 Phase 1 (task wkr-phase1-saves-groups-operator): plain page reads and one allowlisted press on this account's
    // own page (facebook_phase1.ts). The reads stop at once on a login, checkpoint or identity hold (the hold also flags
    // the account, as for creates); the acts throw ActionDefiniteFailureError only before the press.

    async chooseSaveListing(ctx: AdapterContext, opts: { location: string; exclude: readonly string[] }): Promise<string> {
      requirePilot(ctx);
      try {
        return await chooseListingToSave(ctx.page, opts, timing.phase1);
      } catch (err) {
        if (err instanceof Phase1IdentityError) flagIdentityHold(ctx, 'phase1_save');
        throw err;
      }
    },

    async listingSaveState(ctx: AdapterContext, id: string) {
      requirePilot(ctx);
      return listingSaveState(ctx.page, id, timing.phase1);
    },

    async saveListing(ctx: AdapterContext, id: string): Promise<void> {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('STORE_UI_NOT_PILOT');
      const scope = ctx.screen?.scope;
      if (!scope || scopeKind(scope) !== 'attempt') throw new ActionDefiniteFailureError('STORE_UI_ATTEMPT_SCOPE_MISSING');
      try {
        await saveFacebookListing(ctx.page, id, { scope, timing: timing.phase1 });
      } catch (err) {
        throw phase1ActError(err, 'STORE_UI_SAVE');
      }
    },

    async readGroupJoin(ctx: AdapterContext, key: string) {
      requirePilot(ctx);
      return readGroupJoinState(ctx.page, key, timing.phase1);
    },

    async joinGroup(ctx: AdapterContext, key: string) {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('STORE_UI_NOT_PILOT');
      const scope = ctx.screen?.scope;
      if (!scope || scopeKind(scope) !== 'attempt') throw new ActionDefiniteFailureError('STORE_UI_ATTEMPT_SCOPE_MISSING');
      try {
        return await joinFacebookGroup(ctx.page, key, { scope, timing: timing.phase1 });
      } catch (err) {
        throw phase1ActError(err, 'STORE_UI_JOIN');
      }
    },
  };
}
