import type { Page } from 'playwright';
import type { ExtensionBridge } from '../extension/bridge.js';
import type { AttemptScope } from '../operator/scopes.js';
import { DESCRIPTION_CHECK_UNATTENDED, type AccountTarget, type InboxThread, type JoinGroupState, type ListingPackage, type PhotoRef, type Platform, type RetireListingPayload, type SessionState } from '../../shared/protocol.js';
import { sha256Hex } from '../../shared/crypto.js';

/**
 * The adapter boundary (blueprint "replaceable external adapter"). Everything platform-specific lives behind this
 * interface. Only the testmarket adapter exists; a Marketplace adapter is an unpassed external gate (O01/O02).
 */

export interface AdapterContext {
  page: Page;
  account: AccountTarget;
  photoBytes(photo: PhotoRef): Promise<Buffer>;
  /** Only the explicitly constructed extension adapter uses this: the bridge and this attempt's single-use scope. */
  extension?: { bridge: ExtensionBridge; scope: AttemptScope };
  /** Read-only bridge: no AttemptScope, so it can never act. Set for SYNC_INBOX when the adapter reads its inbox through the extension (readsInboxViaExtension), and for VERIFY_OPERATION, there for extensionAttemptsSettledWithoutEffect only. Never set for a side-effect job. */
  extensionRead?: { bridge: ExtensionBridge };
  /**
   * Only for an adapter with requiresScreenInput (the Store-UI operator, D35), and only on the act context after
   * MAYBE_SENT: THIS account's own Xvfb display (never a guessed one) and this attempt's single-use scope. Native
   * browser UI (Chrome's permission dialog) is answered on this display and nowhere else.
   */
  screen?: { screen: AccountScreen; scope: AttemptScope };
}

/** An account's own headed display, from BrowserSupervisor.screenFor. The Xauthority path is a file path, never the cookie. */
export interface AccountScreen {
  display: string;
  xauthorityPath: string;
  width: number;
  height: number;
}

export interface ListingFields {
  title: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  mileage: number;
  price_usd: number;
  vin: string;
  stock_number: string;
  description: string;
  photo_sha256s: string[];
}

export interface FoundListing {
  external_listing_id: string;
  external_url: string;
  status: string;
  version: number | null;
  fields: ListingFields;
  /**
   * Adapters that can read only part of a listing (Facebook shows year, make, model, price and little else) name the
   * fields they really observed; the values of the others are placeholders and are never compared. Absent means every
   * field was observed (testmarket).
   */
  observed_fields?: readonly (keyof ListingFields)[];
}

/** What findListing may be given. Facebook cannot be searched by VIN, so it also gets the vehicle's description fields. */
export type ListingRef = { vin: string; stock_number: string } & Partial<Pick<ListingFields, 'year' | 'make' | 'model' | 'price_usd'>>;

/** Fields that must be observed before a partial observation can count as verification. */
export const REQUIRED_OBSERVED_FIELDS: readonly (keyof ListingFields)[] = ['year', 'make', 'model', 'price_usd'];

/**
 * Fields that tell two vehicles with the same year, make, model and price apart. Mileage is not one: two new vehicles can
 * share it.
 */
export const IDENTIFYING_FIELDS: readonly ('vin' | 'stock_number')[] = ['vin', 'stock_number'];

/**
 * What a createListing that saw its own publish reports: the platform's id for the new listing, and optional attention
 * codes (fixed strings, never page text) for the operator on an otherwise successful action.
 */
export interface CreatedListing {
  external_listing_id: string;
  attention?: string[];
  /** sha256 (descriptionSha256) of the description the adapter typed, when it chose the text itself (D47 unattended). */
  description_sha256?: string;
}

export interface MarketplaceAdapter {
  readonly platform: Platform;
  /** True when "not found" proves the effect did not happen (a consistent store), so reconciliation may retry. */
  readonly absenceIsDefinitive: boolean;
  /** True when the writes need ctx.extension (bridge + attempt scope); the executor gets the bridge from deps.extensionBridgeFor (production: the provider, which also gates on the license key) and refuses to run it without one. */
  readonly requiresExtension?: true;
  /** True when readInbox goes through the extension bridge (ctx.extensionRead); the executor then obtains a bridge for SYNC_INBOX too. Absent means the inbox is read from the page. */
  readonly readsInboxViaExtension?: true;
  /** True when findListing/getListing/findReply read through the extension (ctx.extensionRead); the executor then gives precheck, verify and reconciliation a read-only bridge. Testmarket reads its pages directly and never sets this. */
  readonly readsListingsViaExtension?: true;
  /** True when the writes need ctx.screen (the account's own display + attempt scope, D35). The executor resolves the display before MAYBE_SENT and refuses the job without one. Never combined with requiresExtension. */
  readonly requiresScreenInput?: true;
  checkSession(ctx: AdapterContext): Promise<SessionState>;
  /**
   * Optional check of the package alone, run in the create precheck before anything is sent: a package this adapter
   * can never publish (missing source address, missing description hash, bad VIN) throws PreconditionError there, so it
   * ends PRECONDITION_FAILED with nothing sent instead of UNKNOWN after MAYBE_SENT. No page, no network.
   */
  preflightCreate?(pkg: ListingPackage): void;
  /**
   * Optional read-only check of this account's own UI, run in the create precheck after findListing found nothing and
   * before beginSend (the Store-UI operator: extension loaded, licensed, panel settings equal to the sealed package,
   * no unexpected host grant, no row already posted). It never clicks or types. It throws PreconditionError (or
   * SessionLostError) for a job that cannot go ahead, which ends final NOT_SENT with nothing sent.
   */
  preflightCreateUi?(ctx: AdapterContext, pkg: ListingPackage): Promise<void>;
  /**
   * True when every ActionDefiniteFailureError the act throws is raised before any external effect (the Store-UI
   * operator throws it only before it clicks Publish). The executor then ends such a failure FAILED_NOT_SENT
   * PRECONDITION_FAILED with after_maybe_sent: true instead of UNKNOWN. Any other error after MAYBE_SENT stays UNKNOWN.
   */
  readonly definiteFailureBeforeEffectIsNotSent?: true;
  /**
   * The single ACTIVE listing for this vehicle on this account, or null. Throws AmbiguousListingError on duplicates.
   * The create precheck takes null as "go ahead and create", so null must mean a read that worked and found nothing:
   * an adapter that cannot read throws instead (the extension Facebook adapter does; testmarket reads its own store).
   */
  findListing(ctx: AdapterContext, ref: ListingRef): Promise<FoundListing | null>;
  getListing(ctx: AdapterContext, externalId: string): Promise<FoundListing | null>;
  /**
   * Resolves with the new listing's id when the adapter saw it (the extension Facebook adapter does); the executor then
   * verifies that exact listing. Resolving with nothing leaves verification to findListing plus listingIdentified.
   */
  createListing(ctx: AdapterContext, pkg: ListingPackage): Promise<CreatedListing | void>;
  updateListing(ctx: AdapterContext, externalId: string, pkg: ListingPackage): Promise<void>;
  /** `payload` (lst-3) is the whole job payload, for an adapter that must check the target before it acts. */
  retireListing(ctx: AdapterContext, externalId: string, payload?: RetireListingPayload): Promise<void>;
  readInbox(ctx: AdapterContext): Promise<InboxThread[]>;
  sendReply(ctx: AdapterContext, threadId: string, text: string): Promise<void>;
  /** Our OUT message with this exact text after the anchor, or null. The send precheck takes null as "go ahead and send": an unclear read throws. */
  findReply(ctx: AdapterContext, threadId: string, afterMessageId: string | null, text: string): Promise<{ external_message_id: string } | null>;
  /**
   * Extension adapters only, used by VERIFY_OPERATION through ctx.extensionRead. True only when every listed attempt
   * is proven settled with no external effect; any doubt (unreadable, unknown, still running) is false. Read-only.
   */
  extensionAttemptsSettledWithoutEffect?(ctx: AdapterContext, attempts: ReadonlyArray<{ job_id: string; attempt_no: number }>): Promise<boolean>;
  /**
   * D49 Phase 1 (task wkr-phase1-saves-groups-operator), Facebook adapters only; an adapter without them refuses
   * SAVE_LISTING and JOIN_GROUP (UNSUPPORTED_JOB). Reads never press anything; they throw SessionLostError on a login,
   * checkpoint or identity hold and PreconditionError on a restriction or a refusal. The acts press only the Phase 1
   * allowlist (facebook_phase1.ts) and throw ActionDefiniteFailureError only before any press.
   */
  /** Read only: a vehicle listing near `location` this account may save (not its own, not in `exclude`, not saved). */
  chooseSaveListing?(ctx: AdapterContext, opts: { location: string; exclude: readonly string[] }): Promise<string>;
  /** Read only: whether this account has saved listing `id`. */
  listingSaveState?(ctx: AdapterContext, id: string): Promise<'saved' | 'not_saved' | 'unknown'>;
  /** Presses Save once on listing `id` (no press when already saved) and reads it back. */
  saveListing?(ctx: AdapterContext, id: string): Promise<void>;
  /** Read only: this account's membership of group `key`. */
  readGroupJoin?(ctx: AdapterContext, key: string): Promise<'member' | 'requested' | 'joinable' | 'not_available' | 'unclear'>;
  /** Joins group `key` per D49 Phase 1 (never answers questions or rules: NEEDS_PERSON). */
  joinGroup?(ctx: AdapterContext, key: string): Promise<JoinGroupState>;
}

/** The world is not as the job expects, found before any external action: a precondition failure, never retried blindly. Messages never carry credentials, session data or buyer content. */
export class PreconditionError extends Error {}

/** The platform showed a login page, a security check or another account. The worker must stop, never work around it. */
export class SessionLostError extends Error {
  constructor(readonly state: SessionState) {
    super(`account session is ${state}`);
  }
}

export class AmbiguousListingError extends Error {}

/** We submitted but never saw the platform's confirmation page. The effect may or may not have happened. */
export class ActionNotConfirmedError extends Error {}

const normalizeText = (s: string) => s.replace(/\r\n/g, '\n').trim();

/**
 * The hash of a description as the Store-UI operator (D35) compares it: CRLF to LF, trimmed, then SHA-256 hex. The
 * Store extension writes its own description, so the package carries the owner-approved text's hash
 * (expected_description_sha256) instead of the text.
 */
export const descriptionSha256 = (text: string): string => sha256Hex(normalizeText(text));

/**
 * Proof that what the platform shows is exactly the package we meant to publish (blueprint E08). A package with
 * expected_description_sha256 compares the observed description by that hash and never by pkg.description.
 */
/**
 * An unattended create (D47) whose description nobody approved: the Store writes the text, so there is nothing to
 * compare it with until the operator reports the typed text's sha256 (the executor then sets it as the expected hash).
 */
export const unattendedWithoutHash = (pkg: ListingPackage): boolean =>
  pkg.expected_description_sha256 === undefined && pkg.description_check === DESCRIPTION_CHECK_UNATTENDED;

export function listingMatches(found: FoundListing, pkg: ListingPackage): { matches: boolean; diffs: string[] } {
  const f = found.fields;
  const checks: [string, boolean][] = [
    ['title', f.title === pkg.title],
    ['year', f.year === pkg.year],
    ['make', f.make === pkg.make],
    ['model', f.model === pkg.model],
    ['trim', f.trim === pkg.trim],
    ['mileage', f.mileage === pkg.mileage],
    ['price_usd', f.price_usd === pkg.price_usd],
    ['vin', f.vin === pkg.vin],
    ['stock_number', f.stock_number === pkg.stock_number],
    [
      'description',
      pkg.expected_description_sha256 !== undefined
        ? descriptionSha256(f.description) === pkg.expected_description_sha256
        : normalizeText(f.description) === normalizeText(pkg.description),
    ],
    ['photos', f.photo_sha256s.join(',') === pkg.photos.map((p) => p.sha256).join(',')],
  ];
  // Not comparable (see unattendedWithoutHash): the other fields decide; identity stays listingIdentified's or the id's.
  if (unattendedWithoutHash(pkg)) checks.splice(checks.findIndex(([n]) => n === 'description'), 1);
  if (found.observed_fields) {
    const seen = new Set<string>(found.observed_fields);
    if (!REQUIRED_OBSERVED_FIELDS.every((n) => seen.has(n))) return { matches: false, diffs: ['insufficient_observation'] };
    const diffs = checks.filter(([name, ok]) => seen.has(name) && !ok).map(([name]) => name);
    return { matches: diffs.length === 0, diffs };
  }
  const diffs = checks.filter(([, ok]) => !ok).map(([name]) => name);
  return { matches: diffs.length === 0, diffs };
}

const tokens = (s: string) => new Set(s.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean));

/**
 * Whether a found listing is this vehicle and not a look-alike with the same year, make, model and price. Facebook is
 * searched by those four fields, so a match on them alone proves nothing about which vehicle it is. A full observation
 * compares vin and stock_number, so it always identifies. A partial one identifies only when it saw vin or stock_number,
 * or saw a description that names the package's VIN or stock number as a whole word (the cloud writes both into every
 * description, src/cloud/services/vehicles.ts buildListingPackage).
 * Meaningful only together with listingMatches(found, pkg).matches, which proves the seen values are equal.
 */
export function listingIdentified(found: FoundListing, pkg: ListingPackage): boolean {
  if (!found.observed_fields) return true;
  const seen = new Set<string>(found.observed_fields);
  // A seen identifier counts only when the package has a value for it: a blank vin would "match" another blank vin.
  if (IDENTIFYING_FIELDS.some((n) => seen.has(n) && pkg[n].trim() !== '')) return true;
  if (!seen.has('description')) return false;
  const words = tokens(found.fields.description);
  return [pkg.vin, pkg.stock_number].some((id) => id.trim() !== '' && words.has(id.trim().toUpperCase()));
}

/** The account's web address is not our own test app (src/shared/test-hosts.ts): nothing may open it. */
export class AddressNotApprovedError extends Error {}
