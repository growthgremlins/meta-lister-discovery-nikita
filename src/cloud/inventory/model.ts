import { z } from 'zod';

/**
 * The inventory model shared by every source adapter (decision D24: the dealership's own website first, feeds such as
 * vAuto, a DMS export or a CSV file later).
 *
 * An adapter reads one source and returns NormalizedVehicle records. Sync and listing code only ever sees
 * NormalizedVehicle, so a later feed adapter returns the same shape and needs no change to sync or listing code.
 * Every field says where its value came from (provenance), so nothing guessed passes as dealer-supplied.
 *
 * Cloud-side only: this code never runs on the dealership worker.
 */

/**
 * Where a field's value came from.
 * - observed: read from the source as published (a page, a structured-data block, a feed column).
 * - inferred: derived from observed data by a stated rule, for example the model year from a decoded VIN.
 * - missing: the source did not provide it. Never fill a missing field with a made-up value.
 */
export type Provenance = 'observed' | 'inferred' | 'missing';

/** What a field's value was read from. All parts are optional; an adapter records what it has. */
export interface FieldEvidence {
  /** The page or feed address the value was read from. */
  url?: string;
  /** A short excerpt of the source text around the value (no personal data). */
  snippet?: string;
  /** The CSS selector, JSON path, structured-data property or feed column that produced the value. */
  locator?: string;
  /** For inferred values: the rule that produced it. */
  rule?: string;
}

/** A field the source provided, as is (observed) or by a stated rule (inferred). */
export interface PresentField<T> {
  value: T;
  provenance: 'observed' | 'inferred';
  evidence?: FieldEvidence;
}

/** A field the source did not provide. The value is always null. */
export interface MissingField {
  value: null;
  provenance: 'missing';
  evidence?: FieldEvidence;
}

/** One normalized field with its provenance and optional evidence. */
export type Field<T> = PresentField<T> | MissingField;

export type VehicleCondition = 'NEW' | 'USED' | 'CERTIFIED' | 'UNKNOWN';

/**
 * What the source says about availability. The sync maps SOLD and IN_TRANSIT onto vehicles.status; IN_TRANSIT (a
 * vehicle the dealership has ordered that is not on the lot yet) only ever comes from a source's own value map
 * (website_json availabilityValues), never from the generic availability words.
 */
export type Availability = 'AVAILABLE' | 'PENDING_SALE' | 'SOLD' | 'IN_TRANSIT' | 'UNKNOWN';
/** The availabilities a source's value map may name (UNKNOWN is what any text outside the map reads as). */
export const MAPPED_AVAILABILITIES = ['AVAILABLE', 'PENDING_SALE', 'SOLD', 'IN_TRANSIT'] as const;
export type MappedAvailability = (typeof MAPPED_AVAILABILITIES)[number];

/** A photo as the source lists it: its address and its order on the source (0 first). Bytes are fetched later. */
export interface NormalizedPhoto {
  url: string;
  position: number;
}

/**
 * One vehicle as a source presents it, independent of the kind of source. Money is in whole cents and mileage in
 * miles. The VIN is upper-case. Text fields are plain text, with no markup.
 */
export interface NormalizedVehicle {
  vin: Field<string>;
  stockNumber: Field<string>;
  year: Field<number>;
  make: Field<string>;
  model: Field<string>;
  trim: Field<string>;
  condition: Field<VehicleCondition>;
  mileage: Field<number>;
  priceCents: Field<number>;
  features: Field<string[]>;
  description: Field<string>;
  exteriorColor: Field<string>;
  interiorColor: Field<string>;
  photos: Field<NormalizedPhoto[]>;
  /** The vehicle's own page on the source, when it has one. */
  sourceUrl: Field<string>;
  availability: Field<Availability>;
  /** When the adapter read this record (ISO 8601). */
  observedAt: string;
}

/** The fields of NormalizedVehicle that carry a Field<T>: the keys an adapter's field map may name. */
export const VEHICLE_FIELDS = [
  'vin',
  'stockNumber',
  'year',
  'make',
  'model',
  'trim',
  'condition',
  'mileage',
  'priceCents',
  'features',
  'description',
  'exteriorColor',
  'interiorColor',
  'photos',
  'sourceUrl',
  'availability',
] as const satisfies readonly (keyof NormalizedVehicle)[];
export type VehicleFieldName = (typeof VEHICLE_FIELDS)[number];

/** A field read from the source. */
export function observed<T extends string | number | boolean | object>(value: T, evidence?: FieldEvidence): PresentField<T> {
  return evidence ? { value, provenance: 'observed', evidence } : { value, provenance: 'observed' };
}

/** A field derived from observed data. Name the rule in evidence.rule. */
export function inferred<T extends string | number | boolean | object>(value: T, evidence?: FieldEvidence): PresentField<T> {
  return evidence ? { value, provenance: 'inferred', evidence } : { value, provenance: 'inferred' };
}

/** A field the source did not provide. */
export function missing(evidence?: FieldEvidence): MissingField {
  return evidence ? { value: null, provenance: 'missing', evidence } : { value: null, provenance: 'missing' };
}

/** What a record was read from, stored with the observation (inventory_observations.raw_evidence). */
export interface RawEvidence {
  /** Every page or feed address that contributed to the record (listing page, detail page, feed file). Empty when the record came from a delivered file. */
  urls: string[];
  /** The delivered file the record came from (SourceDelivery.deliveryId), for a feed read from a delivery. */
  deliveryId?: string;
  /** sha256 of the page or feed body the record came from. */
  pageSha256?: string;
  /** Short source excerpts by field name (no personal data). */
  snippets?: Partial<Record<VehicleFieldName, string>>;
}

/** One record an adapter extracted. */
export interface ExtractedVehicle {
  /**
   * The source's own stable identity for the record, the same on every run: for example its VIN, its stock number or
   * its detail-page path. Sync matches runs on (source_id, source_key).
   */
  sourceKey: string;
  vehicle: NormalizedVehicle;
  evidence: RawEvidence;
}

/** Why part of a source could not be read. A run with errors may still return the vehicles it did read. */
export type ExtractionErrorCode =
  | 'FETCH_FAILED' // network error or timeout
  | 'HTTP_STATUS' // the source answered with a non-success status
  | 'NOT_ALLOWED_BY_ROBOTS' // the site's crawl policy disallows this page; never overridden
  | 'AUTH_REQUIRED' // a login wall; never bypassed
  | 'CHALLENGE_PAGE' // a CAPTCHA or bot challenge; never bypassed or solved
  | 'PARSE_FAILED' // the page or feed did not have the expected structure
  | 'PAGE_LIMIT' // stopped at the source's maxPages
  | 'RECORD_INVALID'; // one record could not be normalized at all

export interface ExtractionError {
  code: ExtractionErrorCode;
  url?: string;
  /** Plain-language detail for staff. No page bodies, cookies or credentials. */
  detail?: string;
}

/** The result of one adapter run over one source. */
export interface ExtractionResult {
  vehicles: ExtractedVehicle[];
  errors: ExtractionError[];
  pagesFetched: number;
  /**
   * True only when the adapter traversed the whole source (every listing page, no fetch error that hid records).
   * It describes the traversal, not the run's outcome: record-level problems (RECORD_INVALID errors, records that
   * become candidates) leave it true. Sync stores it as inventory_sync_runs.complete and marks vehicles missing only
   * from a complete run it reconciled (state SUCCEEDED or PARTIAL), so a half-read site never takes cars offline.
   */
  complete: boolean;
  /** Set when the adapter cannot read this source at all (UNSUPPORTED_SOURCE), with the reason for staff. */
  unsupportedReason?: string;
}

/** A page as the run's fetcher returned it. */
export interface FetchedPage {
  /** The final address after redirects (redirects stay on the source's origin). */
  url: string;
  status: number;
  contentType: string | null;
  body: string;
  sha256: string;
}

/** A file delivered for a source: a CSV upload, a vAuto file drop or a DMS export. */
export interface SourceDelivery {
  deliveryId: string;
  /** When the cloud received the file (ISO 8601). */
  receivedAt: string;
  fileName: string | null;
  contentType: string | null;
  bytes: Uint8Array;
  sha256: string;
}

/**
 * What a run gives an adapter: its two inputs are pages (fetchPage) and delivered files (latestDelivery). The fetcher
 * enforces the network rules, so an adapter never fetches by itself.
 */
export interface InventoryRunContext<C> {
  source: { sourceId: string; tenantId: string; dealershipId: string; kind: SourceKind; baseUrl: string };
  runId: string;
  /** The source's config, already checked by the adapter's validateConfig. */
  config: C;
  /** Fetches a page on the source's origin, honouring its crawl policy, the delay between requests and the size limits. */
  fetchPage(url: string, init?: { accept?: string }): Promise<FetchedPage>;
  /**
   * The newest file delivered for this source (CSV upload, vAuto file drop, DMS export), or null when none has arrived.
   * Website sources always get null. Feed adapters read their input here, so adding a feed needs no change to this
   * context; only the delivery store behind the call is new, and it arrives with the first feed adapter.
   */
  latestDelivery(): Promise<SourceDelivery | null>;
  /** Waits `ms`, or until the run is cancelled, whichever comes first. */
  pause(ms: number): Promise<void>;
  /** Aborted when the run is cancelled or overruns its time budget. */
  signal: AbortSignal;
  now(): Date;
  /** Keeps the run's heartbeat fresh during long runs, so it is not taken for an abandoned run. */
  heartbeat(): Promise<void>;
}

export type ConfigCheck<C> = { ok: true; config: C } | { ok: false; problem: string };

/**
 * A source adapter: website structured data, website HTML, a website JSON endpoint, or later a vAuto, DMS or CSV
 * feed. A website adapter reads pages through ctx.fetchPage, a feed adapter its file through ctx.latestDelivery. It
 * returns NormalizedVehicle records and never writes to the database; sync does that.
 */
export interface InventorySource<C = unknown> {
  readonly kind: SourceKind;
  /** Checks a stored config before a run, with the kind's schema in source-config.ts (the one the source service uses). */
  validateConfig(raw: unknown): ConfigCheck<C>;
  run(ctx: InventoryRunContext<C>): Promise<ExtractionResult>;
}

/** Every kind the schema accepts (inventory_sources_kind_check). */
export const SOURCE_KINDS = ['website_structured', 'website_html', 'website_json', 'feed_vauto', 'feed_csv'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Kinds a source may be created with today. Feed kinds wait for their adapters (D24: website first). */
export const AVAILABLE_SOURCE_KINDS = ['website_structured', 'website_html', 'website_json'] as const;
export type AvailableSourceKind = (typeof AVAILABLE_SOURCE_KINDS)[number];

export function isAvailableSourceKind(kind: string): kind is AvailableSourceKind {
  return (AVAILABLE_SOURCE_KINDS as readonly string[]).includes(kind);
}

/** Why a record became a candidate instead of a vehicle (inventory_candidates.issues). */
export const CANDIDATE_ISSUE_CODES = [
  'MISSING_VIN',
  'INVALID_VIN',
  'MISSING_PRICE',
  'MISSING_MILEAGE',
  'IDENTITY_CONFLICT',
  'DUPLICATE_IN_SOURCE',
] as const;
export type CandidateIssueCode = (typeof CANDIDATE_ISSUE_CODES)[number];

/** Presence of a linked vehicle on its source (inventory_vehicle_state.state). */
export type VehiclePresence = 'PRESENT' | 'MISSING' | 'GONE';

// The website_structured source config, stored in inventory_sources.config. Strict: an unknown key is an error, not
// ignored. The website_html and website_json configs are their adapters' own schemas
// (extract/adapters/html/config.ts, extract/adapters/json/config.ts); source-config.ts maps each kind to its schema.
// A path is relative to the source's base address and must stay on its origin: it starts with one "/", and
// "//host" or "/\host" (another origin to a URL parser) is refused.
// Every website config kind uses this rule for its addresses (listing paths, search URL, endpoint URL).
export const SOURCE_PATH = /^\/(?![/\\])[^\s\\]*$/;
export const SOURCE_PATH_PROBLEM = 'a path starts with a single / and has no spaces or backslashes';
const sourcePath = z.string().max(500).regex(SOURCE_PATH, SOURCE_PATH_PROBLEM);

const common = {
  /** Listing pages to start from, relative to the base address. */
  listingPaths: z.array(sourcePath).min(1).max(20).default(['/']),
  /** Upper bound on pages per run; reaching it makes the run incomplete. */
  maxPages: z.number().int().min(1).max(1000).default(200),
  /** Polite delay between two requests to the source. */
  minDelayMs: z.number().int().min(250).max(60_000).default(1000),
};

export const WebsiteStructuredConfigSchema = z.object(common).strict();

export type WebsiteStructuredConfig = z.output<typeof WebsiteStructuredConfigSchema>;
