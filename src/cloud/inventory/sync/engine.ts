import { HttpError } from '../../../shared/http.js';
import { newId } from '../../../shared/ids.js';
import { silentLogger, type Logger } from '../../../shared/log.js';
import { sha256Hex } from '../../../shared/crypto.js';
import type { Cloud } from '../../context.js';
import { isUniqueViolation, type Db, type Row } from '../../db/db.js';
import { audit, notFound } from '../../services/util.js';
import {
  applySyncedVehicleChanges,
  createSyncedVehicle,
  lockVin,
  recordSyncedCondition,
  MAX_PHOTO_BYTES,
  recordVehicleChange,
  sourceUrlIsStaffs,
  storeFirstSyncedPhotos,
  SYNC_ACTOR,
  syncedSourceUrl,
  VehicleInputSchema,
  VehiclePatchSchema,
  type SyncChangeContext,
  type SyncedPhoto,
  type SyncedVehiclePatch,
} from '../../services/vehicles.js';
import { createStructuredSource, runInventorySource } from '../extract/index.js';
import { COLLECTOR_STOP_DETAIL, collectorStopCodeIn, collectorStopCodeOf, isRateLimited } from '../extract/run.js';
import { FetchError, systemClock, type Clock, type FetchRun, type SafeFetcher } from '../fetch/index.js';
import type { ExtractionError, ExtractionResult, InventorySource, SourceKind } from '../model.js';
import { addIssue, assessRecord, groupByKey, photosHashOf, type AssessedRecord, type ObservedValues, type RecordIssue } from './facts.js';
import { DEFAULT_HEARTBEAT_TIMEOUT_MS } from './freshness.js';
import { syncRulesOf, type SyncRules } from './rules.js';

/*
 * The inventory sync engine: one run of one source, from fetching its pages to the vehicles, candidates and change
 * rows it leads to. The order is what makes it safe to crash at any point:
 *
 * 1. The run row is inserted RUNNING. A partial unique index allows one RUNNING run per source, so a second start is
 *    refused (409 SYNC_ALREADY_RUNNING). The run heartbeats while it works; a run whose heartbeat is older than the
 *    timeout is ABANDONED by recoverStaleRuns, and an abandoned run notices it at its next heartbeat and stops writing.
 * 2. The adapter for the source kind fetches and extracts (through the safe fetcher only).
 * 3. Every record is persisted as an observation (idempotent per run and source key) BEFORE anything is reconciled.
 * 4. Each observation is reconciled in its own transaction, which also stamps reconciled_at and outcome. A crash rolls
 *    back exactly that observation; a re-run reconciles its own observations against the state the crashed run left,
 *    so nothing is applied twice and nothing is duplicated.
 * 5. Only a complete, unsuspicious run takes anything offline. A page that says SOLD is remembered while the records
 *    are reconciled and applied only at the end, together with the vehicles the run did not see (missing, then gone),
 *    and only when the run read the whole source, saw enough of the vehicles it knew before (minSeenPercent) and would
 *    not remove more vehicles at once than the removal cap allows (MASS_REMOVAL_HOLD). A failed, partial or suspect
 *    run never marks anything missing or gone; vehicles are never deleted.
 *
 * A run has two phases inside the same run row. PHASE 1 (steps 3 to 5) stores every record's facts and fetches no
 * photo: a record whose photos are new or changed is applied without them (PHOTOS_DEFERRED, the stored photos_hash is
 * not advanced), so no vehicle's facts ever wait behind another vehicle's downloads. PHASE 2 then fetches photos
 * vehicle by vehicle, each applied in its own small transaction (a vehicle's first photos complete its import and are
 * not a new version; a changed photo set is): vehicles with no stored photo first (those with a
 * price before those without, as only they can be listed), then changed photo sets, and only while the run's photo
 * budget lasts (rule photoFetchesPerRun). What phase 2 does not reach stays PHOTOS_DEFERRED for the next run. The
 * run's verdict is decided at the end of phase 1; nothing that happens in phase 2 (the box going away, the photo host
 * refusing, a stop) changes it or undoes anything. The run row's counts are saved at the end of phase 1 and with every
 * vehicle's photos, so a dashboard shows the facts while photos are still downloading.
 *
 * A source collected through its dealership's box (collector 'BOX') has every request of the run sent to that device.
 *
 * Every row carries the source's tenant and dealership; every time comes from the injectable clock. The rules used for
 * a decision are written into vehicle_changes.reason.
 */

export type SyncTrigger = 'SCHEDULED' | 'MANUAL' | 'RECOVERY';

export interface SyncObservationRef {
  observationId: string;
  sourceKey: string;
}

/** Points where a test (or a future tracer) can wait or fail. insideReconcile runs inside the observation's transaction. */
export interface SyncHooks {
  beforeReconcile?(obs: SyncObservationRef, index: number): Promise<void> | void;
  insideReconcile?(obs: SyncObservationRef, index: number): Promise<void> | void;
}

export interface SyncOptions {
  fetcher: SafeFetcher;
  clock?: Clock;
  /** The staff user who asked for the run (run-now), or null for the scheduler. */
  requestedByUserId?: string | null;
  /** The adapter per source kind. Default: the structured-data adapter for website_structured, nothing else yet. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapters?: Partial<Record<SourceKind, InventorySource<any>>>;
  /** Aborting stops the run at its next step; it finishes ABANDONED with error_code STOPPED. */
  signal?: AbortSignal;
  /** A RUNNING run whose heartbeat is older than this is abandoned. Default DEFAULT_HEARTBEAT_TIMEOUT_MS. */
  heartbeatTimeoutMs?: number;
  logger?: Logger;
  hooks?: SyncHooks;
}

export interface SyncCounts {
  /** Records the adapter returned. */
  records: number;
  /** Observations persisted (one per source key). */
  observations: number;
  created: number;
  updated: number;
  unchanged: number;
  linked: number;
  restored: number;
  candidates: number;
  conflicts: number;
  soldNotImported: number;
  markedMissing: number;
  markedGone: number;
  /** Records that repeated a key already seen in the run. */
  duplicates: number;
  /** Extraction errors (fetch failures and invalid records). */
  errors: number;
  pagesFetched: number;
  /** Vehicles PRESENT or MISSING on the source before the run. */
  previous: number;
  /** Vehicles of the source this run saw (vehicles it created included). */
  seen: number;
  /** Of the vehicles PRESENT or MISSING before the run, how many this run saw. The mass-disappearance check uses this. */
  seenPrevious: number;
  /** Records applied without their photos because the run's photo budget was used up or photo fetching stopped. */
  photosDeferred: number;
  /** Removals (sold pages and missing-long-enough vehicles) a MASS_REMOVAL_HOLD kept this run from applying. */
  removalsHeld: number;
  /**
   * Vehicles this run saw that are in transit (status IN_TRANSIT after the record was applied): known, never listed.
   * Also counted in created, updated, unchanged, linked or restored; records held as data issues are candidates.
   */
  inTransit: number;
}

export type SyncState = 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'ABANDONED';

export interface SyncResult {
  runId: string;
  state: SyncState;
  complete: boolean;
  errorCode: string | null;
  errorDetail: string | null;
  counts: SyncCounts;
}

const HOUR_MS = 3_600_000;
const DETAIL_MAX = 2000;

/** Rows written in one transaction (the observations, the deferred-photo notes) between two turns of the event loop. */
const ROWS_PER_TURN = 25;

/**
 * Gives the event loop one turn: timers, sockets and other requests run before the run goes on (#416).
 *
 * On PGlite every statement is WebAssembly on the cloud's own thread, and its promise settles without a turn of the
 * event loop. A loop of statements with no network wait in it therefore holds every request, timer and box connection
 * until the whole loop ends. Storing and reconciling a read's records is such a loop: about 1.3 s for 440 records on
 * the test fixtures, and the pilot cloud logged about 5.2 s once in every hourly read of Pilot Dealer's 440 vehicles. So
 * the run takes a turn with every heartbeat (before each record, each sold or unseen vehicle and each vehicle's
 * photos) and every ROWS_PER_TURN rows inside a transaction that writes many. A turn inside a transaction is safe:
 * PGlite runs no other statement until the transaction ends (other callers wait for it, as they did before), and on
 * PostgreSQL each statement already waits on the network. Nothing about what the run stores changes.
 */
function loopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function emptyCounts(): SyncCounts {
  return {
    records: 0,
    observations: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    linked: 0,
    restored: 0,
    candidates: 0,
    conflicts: 0,
    soldNotImported: 0,
    markedMissing: 0,
    markedGone: 0,
    duplicates: 0,
    errors: 0,
    pagesFetched: 0,
    previous: 0,
    seen: 0,
    seenPrevious: 0,
    inTransit: 0,
    photosDeferred: 0,
    removalsHeld: 0,
  };
}

/** The run is no longer RUNNING (it was abandoned by recovery): stop writing at once. */
class RunLost extends Error {
  constructor() {
    super('the run is no longer RUNNING');
  }
}

/** The run was asked to stop (the scheduler is closing). */
class Stopped extends Error {
  constructor() {
    super('the run was stopped');
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cut(text: string, max = DETAIL_MAX): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function timeOf(value: number | Date): number {
  return value instanceof Date ? value.getTime() : value;
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery

/**
 * Marks RUNNING runs whose heartbeat is older than the timeout ABANDONED (error_code HEARTBEAT_TIMEOUT), and their
 * sources' last_error_code ABANDONED. Returns the run ids. A run that is only slow, not dead, finds out at its next
 * heartbeat and stops without writing anything more.
 */
export async function recoverStaleRuns(
  cloud: Cloud,
  options: { now: number | Date; heartbeatTimeoutMs?: number; sourceId?: string },
): Promise<string[]> {
  const nowMs = timeOf(options.now);
  const timeout = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  return cloud.db.tx(async (tx) => {
    const rows = await tx.query(
      `UPDATE inventory_sync_runs
          SET state = 'ABANDONED', error_code = 'HEARTBEAT_TIMEOUT', error_detail = $3, finished_at = $2
        WHERE state = 'RUNNING' AND heartbeat_at < $1 AND ($4::text IS NULL OR source_id = $4)
        RETURNING run_id, tenant_id, source_id`,
      [
        new Date(nowMs - timeout),
        new Date(nowMs),
        `no heartbeat for more than ${Math.round(timeout / 1000)} seconds; nothing more is applied from this run`,
        options.sourceId ?? null,
      ],
    );
    for (const row of rows) {
      await tx.query(`UPDATE inventory_sources SET last_error_code = 'ABANDONED' WHERE source_id = $1`, [row['source_id']]);
      await audit(tx, {
        tenantId: row['tenant_id'],
        actorType: SYNC_ACTOR.type,
        actorId: SYNC_ACTOR.id,
        action: 'INVENTORY_SYNC_ABANDONED',
        target: row['run_id'],
        data: { sourceId: row['source_id'], errorCode: 'HEARTBEAT_TIMEOUT' },
      });
    }
    return rows.map((r) => r['run_id'] as string);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Starting a run

/**
 * Starts a run of an ACTIVE source: recovers its stale runs, inserts the RUNNING run row (refused with 409
 * SYNC_ALREADY_RUNNING while another run of the source is RUNNING) and returns at once. `finished` settles when the run
 * ends and never rejects: every outcome, failures included, is a SyncResult.
 */
export async function startInventorySync(
  cloud: Cloud,
  sourceId: string,
  trigger: SyncTrigger,
  options: SyncOptions,
): Promise<{ runId: string; finished: Promise<SyncResult> }> {
  const clock = options.clock ?? systemClock;
  await recoverStaleRuns(cloud, { now: clock.now(), heartbeatTimeoutMs: options.heartbeatTimeoutMs, sourceId });
  const source = await cloud.db.one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]);
  if (!source) throw notFound();
  if (source['status'] !== 'ACTIVE') throw new HttpError(409, 'SOURCE_NOT_ACTIVE');
  const runId = newId('isr');
  const startedAt = new Date(clock.now());
  try {
    await cloud.db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, requested_by_user_id, started_at, heartbeat_at)
         VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, $7, $7)`,
        [runId, source['tenant_id'], source['dealership_id'], sourceId, trigger, options.requestedByUserId ?? null, startedAt],
      );
      await audit(tx, {
        tenantId: source['tenant_id'],
        actorType: SYNC_ACTOR.type,
        actorId: SYNC_ACTOR.id,
        action: 'INVENTORY_SYNC_STARTED',
        target: runId,
        data: { sourceId, trigger },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'SYNC_ALREADY_RUNNING');
    throw err;
  }
  const finished = new SyncRun(cloud, source, runId, options, clock).execute();
  return { runId, finished };
}

/** Starts a run and waits for it to end. */
export async function runInventorySync(cloud: Cloud, sourceId: string, trigger: SyncTrigger, options: SyncOptions): Promise<SyncResult> {
  const { finished } = await startInventorySync(cloud, sourceId, trigger, options);
  return finished;
}

// ---------------------------------------------------------------------------------------------------------------
// One run

interface Finish {
  state: SyncState;
  complete: boolean;
  errorCode: string | null;
  errorDetail: string | null;
}

/** An observation persisted by this run, with the record behind it. */
interface Planned {
  observationId: string;
  record: AssessedRecord;
  duplicates: AssessedRecord[];
  /** The record's own issues, plus DUPLICATE_IN_SOURCE when the key repeats. */
  issues: RecordIssue[];
}

/** What a record's phase 1 transaction does about photos. Phase 1 fetches none. */
interface PhotoPlan {
  /** An empty list for a new record that lists no photo; null when nothing about the stored photos changes here. */
  photos: SyncedPhoto[] | null;
  /** The photos_hash to store when the record is applied. */
  hash: string | null;
  /** The record's photos are new or changed: phase 2 fetches them once the record's facts are stored. */
  fetchLater: boolean;
}

/** A vehicle whose facts phase 1 stored and whose photos phase 2 still has to fetch. */
interface PhotoWork {
  p: Planned;
  /** The record's place in the source's order. */
  index: number;
  vehicleId: string;
  /** What phase 1 counted the record as; photos that change an 'unchanged' vehicle make it 'updated'. */
  countedAs: keyof SyncCounts | null;
  /** The issues stored on the observation in phase 1, PHOTOS_DEFERRED included. */
  issues: RecordIssue[];
  /** Phase 2 dealt with it: its photos are applied, or the reason they could not be used is on its observation. */
  done?: boolean;
}

type Outcome = 'CREATED' | 'UPDATED' | 'UNCHANGED' | 'LINKED' | 'RESTORED' | 'CANDIDATE' | 'CONFLICT' | 'SOLD_NOT_IMPORTED' | 'GONE';

/**
 * A vehicle whose page said SOLD in this run. Nothing is taken offline record by record: the reading waits here until
 * the run-level checks have passed.
 */
interface PendingSold {
  vehicleId: string;
  observationId: string;
  /** The observation's issues without the "sold, not applied yet" note, stored once the reading is applied. */
  issues: RecordIssue[];
  /** What the record was counted as when it was reconciled; it moves to markedGone when the reading is applied. */
  countedAs: keyof SyncCounts;
}

interface Applied {
  outcome: Outcome;
  count: keyof SyncCounts | null;
  sold?: PendingSold;
  /** The vehicle is IN_TRANSIT once the record is applied (counted in inTransit). */
  inTransit?: boolean;
}

const ARRIVED_INCOMPLETE_DETAIL =
  'the source no longer shows it in transit, but its record is not complete enough to be an in-stock vehicle; it stays in transit (never listed) until the source gives the missing values';

/** The outcomes after which the source keeps the vehicle's photos current. */
const PHOTO_OUTCOMES: ReadonlySet<Outcome> = new Set<Outcome>(['CREATED', 'UPDATED', 'UNCHANGED', 'LINKED', 'RESTORED']);

const SOLD_PENDING_DETAIL =
  'the source page shows it SOLD; it is marked gone at the end of a run that read the whole website, unless that run would remove too many cars at once';

/** Identity fields: a vehicle's identity never changes through the sync; a source that disagrees is a conflict. */
const IDENTITY_FIELDS = [
  ['vin', 'vin'],
  ['stockNumber', 'stock_number'],
  ['year', 'year'],
  ['make', 'make'],
  ['model', 'model'],
] as const satisfies readonly (readonly [keyof ObservedValues, string])[];

/** Fields the sync keeps current, each checked with the staff patch rules. */
const PATCHABLE_FIELDS = [
  ['priceCents', 'price_cents', VehiclePatchSchema.shape.priceCents],
  ['mileage', 'mileage', VehiclePatchSchema.shape.mileage],
  ['trim', 'trim', VehiclePatchSchema.shape.trim],
  ['description', 'description', VehiclePatchSchema.shape.description],
] as const;

/** The first field a record that no longer shows the vehicle in transit still lacks (for ARRIVED_INCOMPLETE). */
function arrivalGap(r: AssessedRecord): { field?: string } {
  const field = r.issues.find((i) => i.field !== undefined)?.field;
  return field === undefined ? {} : { field };
}

function sameIdentity(observed: unknown, stored: unknown): boolean {
  if (typeof observed === 'string' && typeof stored === 'string') return observed.trim().toUpperCase() === stored.trim().toUpperCase();
  return observed === stored;
}

function isEmptyValue(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function collectorStopIn(errors: readonly ExtractionError[]) {
  for (const e of errors) {
    const code = collectorStopCodeIn(e);
    if (code) return code;
  }
  return null;
}

function fetchErrorCode(errors: readonly ExtractionError[]): string {
  // The box (or the cloud's own fetching) was not available: that is the run's error, whatever page it showed on.
  const collector = collectorStopIn(errors);
  if (collector) return collector;
  if (errors.some((e) => e.code === 'CHALLENGE_PAGE')) return 'BLOCKED_BY_SITE';
  if (errors.some((e) => e.code === 'AUTH_REQUIRED')) return 'ACCESS_DENIED';
  const robots = errors.find((e) => e.code === 'NOT_ALLOWED_BY_ROBOTS');
  // An unreadable robots.txt is a fetch failure, not a crawl policy that disallows the path.
  if (robots) return (robots.detail ?? '').includes('could not be read') ? 'FETCH_FAILED' : 'ROBOTS_DISALLOWED';
  return 'FETCH_FAILED';
}

function errorDetailOf(errors: readonly ExtractionError[]): string {
  const collector = collectorStopIn(errors);
  const lead = collector ? `${COLLECTOR_STOP_DETAIL[collector]}\n` : '';
  return cut(lead + errors.map((e) => `${e.code}${e.url ? ` ${e.url}` : ''}${e.detail ? `: ${e.detail}` : ''}`).join('\n'));
}

class SyncRun {
  private readonly db: Db;
  private readonly sourceId: string;
  private readonly tenantId: string;
  private readonly dealershipId: string;
  private readonly rules: SyncRules;
  private readonly logger: Logger;
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly counts = emptyCounts();
  private lost = false;
  private photoRun: FetchRun | null = null;
  /** The device every request goes through for a source collected by its dealership's box; undefined for the cloud. */
  private readonly via: { deviceId: string } | undefined;
  /** Photo downloads this run may still make; null when the rule sets no limit. */
  private photoBudget: number | null;
  /** Set when photo fetching must stop for the rest of the run (the box is gone, or the site refused or asked to back off). */
  private photoStop: string | null = null;
  /** The vehicles phase 1 applied without their photos, in the source's order. */
  private readonly photoWork: PhotoWork[] = [];
  private readonly pendingSold: PendingSold[] = [];
  /** The vehicles PRESENT or MISSING on the source before the run, and how many of them were PRESENT. */
  private knownBefore = new Set<string>();
  private presentBefore = 0;

  constructor(
    cloud: Cloud,
    private readonly source: Row,
    private readonly runId: string,
    private readonly options: SyncOptions,
    private readonly clock: Clock,
  ) {
    this.db = cloud.db;
    this.sourceId = source['source_id'];
    this.tenantId = source['tenant_id'];
    this.dealershipId = source['dealership_id'];
    this.rules = syncRulesOf(source['sync_rules']);
    this.photoBudget = this.rules.photoFetchesPerRun > 0 ? this.rules.photoFetchesPerRun : null;
    const device = source['collector_device_id'];
    this.via = source['collector'] === 'BOX' && typeof device === 'string' && device !== '' ? { deviceId: device } : undefined;
    this.logger = (options.logger ?? silentLogger).child({ runId, sourceId: this.sourceId });
    const outer = options.signal;
    const onAbort = () => this.controller.abort();
    if (outer?.aborted) this.controller.abort();
    outer?.addEventListener('abort', onAbort, { once: true });
    this.unlink = () => outer?.removeEventListener('abort', onAbort);
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  private ctx(reason: string): SyncChangeContext {
    return { sourceId: this.sourceId, runId: this.runId, at: this.now(), reason };
  }

  async execute(): Promise<SyncResult> {
    try {
      return await this.body();
    } catch (err) {
      if (err instanceof RunLost || this.lost) return this.abandoned();
      if (err instanceof Stopped || this.signal.aborted) return this.stopped();
      this.logger.log('error', 'inventory sync failed', { error: cut(messageOf(err), 300) });
      return this.finish({ state: 'FAILED', complete: false, errorCode: 'SYNC_FAILED', errorDetail: cut(messageOf(err)) });
    } finally {
      this.unlink();
    }
  }

  private async body(): Promise<SyncResult> {
    const counts = this.counts;
    // A box source without a box waits for one. It never falls back to fetching from the cloud.
    if (this.source['collector'] === 'BOX' && !this.via) {
      return this.finish({
        state: 'FAILED',
        complete: false,
        errorCode: 'BOX_NOT_ASSIGNED',
        errorDetail: "this source is collected through the dealership's box, but no box is assigned to it; nothing was fetched and inventory is unchanged",
      });
    }

    const before = await this.db.query(`SELECT vehicle_id, state FROM inventory_vehicle_state WHERE source_id = $1 AND state IN ('PRESENT', 'MISSING')`, [
      this.sourceId,
    ]);
    counts.previous = before.length;
    this.knownBefore = new Set(before.map((r) => r['vehicle_id'] as string));
    this.presentBefore = before.filter((r) => r['state'] === 'PRESENT').length;

    const kind = this.source['kind'] as SourceKind;
    const adapter = this.options.adapters?.[kind] ?? (kind === 'website_structured' ? createStructuredSource() : undefined);
    if (!adapter) {
      return this.finish({ state: 'FAILED', complete: false, errorCode: 'UNSUPPORTED_SOURCE', errorDetail: `no sync adapter for source kind ${kind} yet` });
    }

    let result: ExtractionResult;
    try {
      result = await runInventorySource(adapter, {
        fetcher: this.options.fetcher,
        clock: this.clock,
        source: {
          sourceId: this.sourceId,
          tenantId: this.tenantId,
          dealershipId: this.dealershipId,
          kind,
          baseUrl: this.source['base_url'],
          ...(this.rules.photoHosts.length > 0 ? { extraHosts: this.rules.photoHosts } : {}),
          ...(this.via ? { via: this.via } : {}),
        },
        config: this.source['config'],
        runId: this.runId,
        signal: this.signal,
        heartbeat: () => this.heartbeat(),
      });
    } catch (err) {
      if (err instanceof RunLost || this.lost) return this.abandoned();
      if (this.signal.aborted) return this.stopped();
      const collector = collectorStopCodeOf(err);
      if (collector) return this.finish({ state: 'FAILED', complete: false, errorCode: collector, errorDetail: COLLECTOR_STOP_DETAIL[collector] });
      return this.finish({ state: 'FAILED', complete: false, errorCode: 'FETCH_FAILED', errorDetail: cut(`the adapter failed: ${messageOf(err)}`) });
    }
    if (this.lost) return this.abandoned();
    if (this.signal.aborted) return this.stopped();

    counts.records = result.vehicles.length;
    counts.errors = result.errors.length;
    counts.pagesFetched = result.pagesFetched;
    if (result.unsupportedReason !== undefined) {
      const code = result.unsupportedReason.startsWith('INVALID_CONFIG') ? 'INVALID_CONFIG' : 'UNSUPPORTED_SOURCE';
      return this.finish({ state: 'FAILED', complete: false, errorCode: code, errorDetail: cut(result.unsupportedReason) });
    }

    // An invalid record is the record's problem (it becomes a candidate or is skipped); any other error means the run
    // did not read the whole source, so it cannot say what is missing.
    const fetchErrors = result.errors.filter((e) => e.code !== 'RECORD_INVALID');
    const errorCode = fetchErrors.length > 0 ? fetchErrorCode(fetchErrors) : null;
    const errorDetail = fetchErrors.length > 0 ? errorDetailOf(fetchErrors) : null;
    const complete = result.complete && fetchErrors.length === 0;
    if (counts.records === 0 && !complete) {
      return this.finish({ state: 'FAILED', complete: false, errorCode: errorCode ?? 'FETCH_FAILED', errorDetail: errorDetail ?? 'the source returned no records' });
    }

    // PHASE 1: every record's facts, in the source's order, with no photo fetched.
    const planned = await this.persist(result);

    let reconcileError: unknown = null;
    for (const [index, p] of planned.entries()) {
      try {
        await this.reconcile(p, index);
      } catch (err) {
        if (err instanceof RunLost || this.lost) return this.abandoned();
        if (err instanceof Stopped || this.signal.aborted) return this.stopped();
        reconcileError = err;
        this.logger.log('error', 'inventory sync reconcile failed', { observationId: p.observationId, error: cut(messageOf(err), 300) });
        break;
      }
    }

    const seen = await this.db.query('SELECT vehicle_id FROM inventory_vehicle_state WHERE source_id = $1 AND last_seen_run_id = $2', [this.sourceId, this.runId]);
    counts.seen = seen.length;
    // Only vehicles known before the run say whether the site still shows its inventory: a batch of vehicles this run
    // created must not hide that most of the known ones disappeared.
    counts.seenPrevious = seen.filter((r) => this.knownBefore.has(r['vehicle_id'] as string)).length;
    if (reconcileError !== null) {
      return this.finish({ state: 'FAILED', complete: false, errorCode: 'RECONCILE_FAILED', errorDetail: cut(messageOf(reconcileError)) });
    }

    // The run's verdict, from the facts alone. A failed run fetches no photo; any other verdict stands whatever
    // phase 2 meets.
    const verdict = await this.runLevel(complete, errorCode, errorDetail);
    if (verdict.state === 'FAILED') return this.finish(verdict);

    // PHASE 2: photos, while the budget lasts. A box that did not answer the page run will not answer for photos either.
    const collectorStop = collectorStopIn(fetchErrors);
    if (collectorStop) this.photoStop = collectorStop;
    await this.saveCounts();
    await this.photoPhase();
    return this.finish(verdict);
  }

  /**
   * The run-level checks at the end of phase 1, and what they allow: the sold readings and the vehicles the run did not
   * see are applied only by a complete, unsuspicious run within the removal cap. None of it depends on photos.
   */
  private async runLevel(complete: boolean, errorCode: string | null, errorDetail: string | null): Promise<Finish> {
    const counts = this.counts;
    if (!complete) {
      return { state: 'PARTIAL', complete: false, errorCode: errorCode ?? 'INCOMPLETE_RUN', errorDetail: errorDetail ?? 'the source was not read completely' };
    }

    const { minSeenPercent } = this.rules;
    if (counts.records === 0 || (counts.previous > 0 && counts.seenPrevious * 100 < minSeenPercent * counts.previous)) {
      const detail =
        counts.records === 0
          ? 'the source listed no vehicles at all; nothing is marked missing until a run sees inventory again'
          : `saw ${counts.seenPrevious} of ${counts.previous} vehicles present before (rule minSeenPercent=${minSeenPercent}); nothing is marked missing`;
      return { state: 'PARTIAL', complete: true, errorCode: 'MASS_DISAPPEARANCE_HOLD', errorDetail: detail };
    }

    try {
      // The removal cap: everything this run would newly make GONE is decided first and applied all or nothing.
      const goneNow = await this.unseenDueGone(this.now());
      const removals = this.pendingSold.length + goneNow.size;
      const { maxRemovalsPerRun, maxRemovalPercent } = this.rules;
      const cap = Math.max(maxRemovalsPerRun, Math.floor((maxRemovalPercent * this.presentBefore) / 100));
      if (removals > cap) {
        counts.removalsHeld = removals;
        return {
          state: 'PARTIAL',
          complete: true,
          errorCode: 'MASS_REMOVAL_HOLD',
          errorDetail:
            `This run would have removed ${removals} of ${counts.previous} cars at once. Nothing was removed. ` +
            `(${this.pendingSold.length} shown as sold, ${goneNow.size} missing long enough; at most ${cap} per run by rules ` +
            `maxRemovalsPerRun=${maxRemovalsPerRun}, maxRemovalPercent=${maxRemovalPercent} of ${this.presentBefore} present. ` +
            'No car was marked missing either. The hold repeats until the website or the rule changes.)',
        };
      }
      await this.applySold();
      await this.markUnseen(goneNow);
    } catch (err) {
      // A lost or stopped run ends as such (execute decides); anything else failed the missing pass.
      if (err instanceof RunLost || this.lost || err instanceof Stopped || this.signal.aborted) throw err;
      this.logger.log('error', 'inventory sync missing pass failed', { error: cut(messageOf(err), 300) });
      return { state: 'FAILED', complete: true, errorCode: 'RECONCILE_FAILED', errorDetail: cut(messageOf(err)) };
    }
    return { state: 'SUCCEEDED', complete: true, errorCode: null, errorDetail: null };
  }

  // -- run bookkeeping ------------------------------------------------------------------------------------------

  private checkAbort(): void {
    if (this.signal.aborted) throw new Stopped();
  }

  /** Beats the run's heart, after a turn of the event loop (loopTurn): it comes before every unit of the run's work. */
  private async heartbeat(): Promise<void> {
    if (this.lost) throw new RunLost();
    await loopTurn();
    const row = await this.db.one(`UPDATE inventory_sync_runs SET heartbeat_at = $2 WHERE run_id = $1 AND state = 'RUNNING' RETURNING run_id`, [
      this.runId,
      this.now(),
    ]);
    if (!row) {
      this.lost = true;
      throw new RunLost();
    }
  }

  /**
   * Saves the counts so far on the RUNNING run row (and beats its heart), so the facts phase 1 stored are visible
   * while photos are still downloading. A run that is no longer RUNNING learns it here.
   */
  private async saveCounts(): Promise<void> {
    if (this.lost) throw new RunLost();
    const row = await this.db.one(
      `UPDATE inventory_sync_runs SET counts = $2::jsonb, heartbeat_at = $3 WHERE run_id = $1 AND state = 'RUNNING' RETURNING run_id`,
      [this.runId, JSON.stringify(this.counts), this.now()],
    );
    if (!row) {
      this.lost = true;
      throw new RunLost();
    }
  }

  /** Locks the run row inside a transaction; a run that is no longer RUNNING writes nothing more. */
  private async lockRun(tx: Db): Promise<void> {
    const run = await tx.one('SELECT state FROM inventory_sync_runs WHERE run_id = $1 FOR UPDATE', [this.runId]);
    if (!run || run['state'] !== 'RUNNING') {
      this.lost = true;
      throw new RunLost();
    }
  }

  private result(finish: Finish): SyncResult {
    return { runId: this.runId, ...finish, counts: { ...this.counts } };
  }

  private async finish(finish: Finish, touchSource = true): Promise<SyncResult> {
    const at = this.now();
    try {
      const done = await this.db.tx(async (tx) => {
        const row = await tx.one(
          `UPDATE inventory_sync_runs SET state = $2, complete = $3, counts = $4::jsonb, error_code = $5, error_detail = $6, finished_at = $7, heartbeat_at = $7
            WHERE run_id = $1 AND state = 'RUNNING' RETURNING run_id`,
          [this.runId, finish.state, finish.complete, JSON.stringify(this.counts), finish.errorCode, finish.errorDetail, at],
        );
        if (!row) return false;
        if (touchSource) {
          if (finish.state === 'SUCCEEDED') {
            await tx.query('UPDATE inventory_sources SET last_success_at = $2, last_error_code = NULL WHERE source_id = $1', [this.sourceId, at]);
          } else {
            await tx.query('UPDATE inventory_sources SET last_error_code = $2 WHERE source_id = $1', [this.sourceId, finish.errorCode]);
          }
        }
        await audit(tx, {
          tenantId: this.tenantId,
          actorType: SYNC_ACTOR.type,
          actorId: SYNC_ACTOR.id,
          action: 'INVENTORY_SYNC_FINISHED',
          target: this.runId,
          data: { sourceId: this.sourceId, state: finish.state, errorCode: finish.errorCode, counts: this.counts },
        });
        return true;
      });
      if (!done) return this.abandoned();
      this.logger.log(finish.state === 'SUCCEEDED' ? 'info' : 'warn', 'inventory sync finished', {
        state: finish.state,
        errorCode: finish.errorCode,
        counts: this.counts,
      });
      return this.result(finish);
    } catch (err) {
      this.logger.log('error', 'inventory sync could not record its end', { error: cut(messageOf(err), 300) });
      return this.result({ state: 'ABANDONED', complete: false, errorCode: 'FINISH_FAILED', errorDetail: cut(messageOf(err)) });
    }
  }

  /** The scheduler stopped the run: it ends ABANDONED (STOPPED). The source's own status is left as it was. */
  private stopped(): Promise<SyncResult> {
    return this.finish({ state: 'ABANDONED', complete: false, errorCode: 'STOPPED', errorDetail: 'the scheduler stopped before the run finished' }, false);
  }

  /** The run was abandoned by recovery: report what the row says and write nothing. */
  private async abandoned(): Promise<SyncResult> {
    let code = 'HEARTBEAT_TIMEOUT';
    let detail: string | null = null;
    try {
      const row = await this.db.one('SELECT error_code, error_detail FROM inventory_sync_runs WHERE run_id = $1', [this.runId]);
      code = (row?.['error_code'] as string | null) ?? code;
      detail = (row?.['error_detail'] as string | null) ?? null;
    } catch {
      // the result still says the run was abandoned
    }
    return this.result({ state: 'ABANDONED', complete: false, errorCode: code, errorDetail: detail });
  }

  // -- observations ---------------------------------------------------------------------------------------------

  /** Persists one observation per source key, before anything is reconciled. Idempotent per run and key. */
  private async persist(result: ExtractionResult): Promise<Planned[]> {
    const groups = groupByKey(result.vehicles.map(assessRecord));
    const observedAt = this.now();
    return this.db.tx(async (tx) => {
      await this.lockRun(tx);
      const planned: Planned[] = [];
      for (const [index, { primary, duplicates }] of groups.entries()) {
        if (index > 0 && index % ROWS_PER_TURN === 0) await loopTurn();
        const issues = [...primary.issues];
        let evidence: Record<string, unknown> = { ...primary.evidence };
        if (duplicates.length > 0) {
          addIssue(issues, {
            code: 'DUPLICATE_IN_SOURCE',
            detail: `${duplicates.length + 1} records on the source share this key; the first complete one is used`,
          });
          evidence = { ...evidence, duplicates: duplicates.map((d) => d.evidence.urls[0] ?? null) };
          this.counts.duplicates += duplicates.length;
        }
        const inserted = await tx.one(
          `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, vin, stock_number,
             normalized, raw_evidence, content_hash, observed_at, issues)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13::jsonb)
           ON CONFLICT (run_id, source_key) DO NOTHING RETURNING observation_id`,
          [
            newId('obs'),
            this.tenantId,
            this.dealershipId,
            this.sourceId,
            this.runId,
            primary.key,
            primary.vin,
            primary.stockNumber,
            JSON.stringify(primary.normalized),
            JSON.stringify(evidence),
            primary.contentHash,
            observedAt,
            JSON.stringify(issues),
          ],
        );
        const observationId =
          (inserted?.['observation_id'] as string | undefined) ??
          ((await tx.one('SELECT observation_id FROM inventory_observations WHERE run_id = $1 AND source_key = $2', [this.runId, primary.key]))!['observation_id'] as string);
        planned.push({ observationId, record: primary, duplicates, issues });
      }
      this.counts.observations = planned.length;
      return planned;
    });
  }

  /** Reconciles one observation in its own transaction, which stamps it. A stamped observation is skipped. */
  private async reconcile(p: Planned, index: number): Promise<void> {
    const ref: SyncObservationRef = { observationId: p.observationId, sourceKey: p.record.key };
    this.checkAbort();
    await this.heartbeat();
    await this.options.hooks?.beforeReconcile?.(ref, index);
    this.checkAbort();
    await this.heartbeat();

    const issues = [...p.issues];
    const done = await this.db.tx(async (tx) => {
      await this.lockRun(tx);
      const open = await tx.one('SELECT observation_id FROM inventory_observations WHERE observation_id = $1 AND reconciled_at IS NULL FOR UPDATE', [
        p.observationId,
      ]);
      if (!open) return null;
      const state = await tx.one('SELECT * FROM inventory_vehicle_state WHERE source_id = $1 AND source_key = $2 FOR UPDATE', [this.sourceId, p.record.key]);
      const photos = this.photoPlan(p.record, state, issues);
      const outcome = state ? await this.applyKnown(tx, p, state, photos, issues) : await this.applyNew(tx, p, photos, issues);
      // Photos wait for phase 2 only where the record is (now) a vehicle this source keeps current.
      let work: PhotoWork | null = null;
      if (photos.fetchLater && PHOTO_OUTCOMES.has(outcome.outcome)) {
        const tracked = await tx.one('SELECT vehicle_id FROM inventory_vehicle_state WHERE source_id = $1 AND source_key = $2', [this.sourceId, p.record.key]);
        if (tracked) {
          addIssue(issues, {
            code: 'PHOTOS_DEFERRED',
            field: 'photos',
            detail: `the photos are fetched after every vehicle's facts are stored, while the run's photo budget lasts (${this.budgetText()}); a later run fetches what this one does not reach`,
          });
          work = { p, index, vehicleId: tracked['vehicle_id'] as string, countedAs: outcome.count, issues };
        }
      }
      await this.options.hooks?.insideReconcile?.(ref, index);
      await tx.query('UPDATE inventory_observations SET reconciled_at = $2, issues = $3::jsonb, outcome = $4 WHERE observation_id = $1', [
        p.observationId,
        this.now(),
        JSON.stringify(issues),
        outcome.outcome,
      ]);
      return { outcome, work };
    });
    // Counted only once the transaction committed.
    if (!done) return;
    if (done.outcome.count) this.counts[done.outcome.count] += 1;
    if (done.outcome.inTransit) this.counts.inTransit += 1;
    if (done.outcome.sold) this.pendingSold.push(done.outcome.sold);
    if (done.work) {
      this.photoWork.push(done.work);
      this.counts.photosDeferred += 1;
    }
  }

  // -- photos ---------------------------------------------------------------------------------------------------

  private budgetText(): string {
    return `rule photoFetchesPerRun=${this.rules.photoFetchesPerRun}`;
  }

  /**
   * What a record's phase 1 transaction does about photos, from the state row it has locked. Nothing is fetched here:
   * photos that are new or changed are left for phase 2 (fetchLater), the stored photos stay and the stored hash is
   * not advanced, so a run that never reaches them leaves them for the next run.
   */
  private photoPlan(r: AssessedRecord, known: Row | undefined, issues: RecordIssue[]): PhotoPlan {
    const none: PhotoPlan = { photos: null, hash: null, fetchLater: false };
    if (known) {
      if (r.photosHash === known['photos_hash']) return none;
      if (r.photoUrls.length === 0) {
        addIssue(issues, { code: 'FIELD_MISSING_IN_SOURCE', field: 'photos', detail: 'the source lists no photos; the stored photos are kept' });
        return none;
      }
      // A page that says SOLD takes the car offline (now or once the run-level checks pass): no photo is downloaded for it.
      if (r.availability === 'SOLD' && this.rules.goneOnExplicitSold) return none;
    } else if (r.facts === null || r.availability === 'SOLD') {
      return none;
    }
    if (r.photoUrls.length === 0) return { photos: [], hash: r.photosHash, fetchLater: false };
    return { ...none, fetchLater: true };
  }

  /**
   * The order phase 2 fetches photos in. Vehicles with no stored photo first, as a vehicle with no photo cannot be
   * listed; among them the ones that have a price (the others cannot be listed yet anyway). Then vehicles whose photo
   * set changed. Within each group the source's order is kept.
   */
  private async photoQueue(): Promise<PhotoWork[]> {
    if (this.photoWork.length === 0) return [];
    const rows = await this.db.query(
      `SELECT s.vehicle_id, v.price_cents,
              (SELECT count(*) FROM vehicle_photos p WHERE p.vehicle_id = s.vehicle_id AND p.retired_at IS NULL) AS photos
         FROM inventory_vehicle_state s JOIN vehicles v ON v.vehicle_id = s.vehicle_id WHERE s.source_id = $1`,
      [this.sourceId],
    );
    const stored = new Map(rows.map((row) => [row['vehicle_id'] as string, row]));
    const group = (w: PhotoWork): number => {
      const row = stored.get(w.vehicleId);
      if (!row || Number(row['photos']) > 0) return 2;
      return Number(row['price_cents']) > 0 ? 0 : 1;
    };
    return this.photoWork
      .map((w) => ({ w, group: group(w) }))
      .sort((a, b) => a.group - b.group || a.w.index - b.w.index)
      .map((entry) => entry.w);
  }

  /**
   * PHASE 2. Fetches and applies photos vehicle by vehicle until the queue is empty, the budget is used up or photo
   * fetching has to stop. Only a run that is no longer RUNNING ends differently because of this phase: a stop, a box
   * that went away, a refusing photo host or any other failure here ends the photo work, with the vehicles it did not
   * reach left PHOTOS_DEFERRED, and the run then finishes with the verdict phase 1 earned.
   */
  private async photoPhase(): Promise<void> {
    const queue = await this.photoQueue();
    let next = 0;
    try {
      for (; next < queue.length; next++) {
        if (this.photoStop !== null || (this.photoBudget !== null && this.photoBudget <= 0)) break;
        this.checkAbort();
        await this.heartbeat();
        const work = queue[next]!;
        const fetched = await this.fetchPhotos(work.p.record);
        await this.applyPhotos(work, fetched);
      }
    } catch (err) {
      if (err instanceof RunLost || this.lost) throw new RunLost();
      if (err instanceof Stopped || this.signal.aborted) {
        this.photoStop ??= 'STOPPED';
      } else {
        this.photoStop ??= 'PHOTO_STEP_FAILED';
        this.logger.log('error', 'inventory sync photo step failed', { error: cut(messageOf(err), 300) });
      }
      // The vehicle that was being worked on keeps its PHOTOS_DEFERRED note like the ones not reached.
    }
    const left = queue.slice(next).filter((w) => !w.done);
    if (left.length === 0) return;
    try {
      await this.explainDeferred(left);
    } catch (err) {
      if (err instanceof RunLost || this.lost) throw new RunLost();
      this.logger.log('error', 'inventory sync could not note why photos were left', { error: cut(messageOf(err), 300) });
    }
  }

  /** Says on each observation phase 2 did not reach why its photos were left for a later run. */
  private async explainDeferred(left: readonly PhotoWork[]): Promise<void> {
    const detail =
      this.photoStop === 'STOPPED'
        ? 'the run was stopped before these photos were fetched; a later run fetches them'
        : this.photoStop !== null
          ? `photo fetching stopped earlier in this run (${this.photoStop}); a later run fetches these photos`
          : `this run's photo budget is used up (${this.budgetText()}); a later run fetches these photos`;
    await this.db.tx(async (tx) => {
      await this.lockRun(tx);
      for (const [index, work] of left.entries()) {
        if (index > 0 && index % ROWS_PER_TURN === 0) await loopTurn();
        const issues = work.issues.map((i) => (i.code === 'PHOTOS_DEFERRED' ? { ...i, detail } : i));
        await tx.query('UPDATE inventory_observations SET issues = $2::jsonb WHERE observation_id = $1', [work.p.observationId, JSON.stringify(issues)]);
      }
    });
  }

  /**
   * Applies one vehicle's fetched photos in their own transaction and advances the stored photos_hash. A vehicle with
   * no stored photo gets them as the completion of its import (no version bump, no change row); stored photos are
   * replaced with a version bump and a change row, the same code path as any other change the sync applies. Photos that could not all be fetched change nothing but the observation's note (PHOTOS_UNAVAILABLE);
   * the stored hash still differs from the source's list, so the next run tries again.
   */
  private async applyPhotos(work: PhotoWork, fetched: SyncedPhoto[] | string): Promise<void> {
    const r = work.p.record;
    const issues = work.issues.filter((i) => i.code !== 'PHOTOS_DEFERRED');
    if (typeof fetched === 'string') addIssue(issues, { code: 'PHOTOS_UNAVAILABLE', field: 'photos', detail: cut(fetched, 500) });
    const counts = await this.db.tx(async (tx) => {
      await this.lockRun(tx);
      const after = { ...this.counts, photosDeferred: this.counts.photosDeferred - 1 };
      let updated = false;
      if (typeof fetched !== 'string') {
        const state = await tx.one('SELECT * FROM inventory_vehicle_state WHERE source_id = $1 AND source_key = $2 FOR UPDATE', [this.sourceId, r.key]);
        // Still the vehicle phase 1 stamped in this run, and not taken offline since.
        if (state && state['vehicle_id'] === work.vehicleId && state['last_seen_run_id'] === this.runId && state['state'] !== 'GONE') {
          const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [work.vehicleId]))!;
          const ctx = this.ctx(`the source shows new values (run ${this.runId})`);
          // The first photos of a vehicle that has none complete its import: no new version and no change row. A
          // photo set that replaces stored photos is a change like any other.
          const stored = (await storeFirstSyncedPhotos(tx, vehicle, fetched, ctx)) || (await applySyncedVehicleChanges(tx, vehicle, {}, fetched, 'UPDATED', ctx)) !== null;
          await tx.query('UPDATE inventory_vehicle_state SET photos_hash = $2, updated_at = $3 WHERE vehicle_id = $1', [work.vehicleId, r.photosHash, this.now()]);
          updated = stored && work.countedAs === 'unchanged';
        }
      }
      if (updated) {
        after.unchanged -= 1;
        after.updated += 1;
      }
      await tx.query(`UPDATE inventory_observations SET issues = $2::jsonb, outcome = CASE WHEN $3::boolean THEN 'UPDATED' ELSE outcome END WHERE observation_id = $1`, [
        work.p.observationId,
        JSON.stringify(issues),
        updated,
      ]);
      // The run row is locked by lockRun: its counts follow the photo work, so a dashboard sees what is left.
      await tx.query('UPDATE inventory_sync_runs SET counts = $2::jsonb WHERE run_id = $1', [this.runId, JSON.stringify(after)]);
      return after;
    });
    // Counted only once the transaction committed.
    Object.assign(this.counts, counts);
    work.done = true;
  }

  /** The record's photos in order, or the reason one of them could not be used. */
  private async fetchPhotos(r: AssessedRecord): Promise<SyncedPhoto[] | string> {
    this.photoRun ??= this.options.fetcher.startRun({
      siteHost: new URL(this.source['base_url']).hostname,
      ...(this.rules.photoHosts.length > 0 ? { extraHosts: this.rules.photoHosts, extraHostIntervalMs: this.rules.photoHostIntervalMs } : {}),
      ...(this.via ? { via: this.via } : {}),
    });
    const photos: SyncedPhoto[] = [];
    for (const url of r.photoUrls) {
      this.checkAbort();
      let body: Buffer;
      let contentType: string;
      // Every attempt counts against the run's budget. A record that started while budget remained is finished.
      if (this.photoBudget !== null) this.photoBudget -= 1;
      try {
        const got = await this.photoRun.fetchImage(url, r.key);
        body = got.body;
        contentType = got.contentType;
      } catch (err) {
        if (err instanceof FetchError) {
          // The box is gone, or the site refused us or asked us to back off: no further photo is asked for this run.
          if (collectorStopCodeOf(err) !== null || err.code === 'BLOCKED_BY_SITE' || err.code === 'ACCESS_DENIED' || isRateLimited(err)) {
            this.photoStop = isRateLimited(err) ? 'RATE_LIMITED' : err.code;
          }
          return `${url}: ${err.code}: ${err.detail}`;
        }
        return `${url}: ${messageOf(err)}`;
      }
      await this.heartbeat();
      if (!contentType.startsWith('image/')) return `${url}: not an image (${contentType || 'no content type'})`;
      if (body.length === 0) return `${url}: empty image`;
      if (body.length > MAX_PHOTO_BYTES) return `${url}: larger than ${MAX_PHOTO_BYTES} bytes`;
      photos.push({ url, sha256: sha256Hex(body), contentType, bytes: new Uint8Array(body) });
    }
    return photos;
  }

  // -- applying a record ----------------------------------------------------------------------------------------

  /** A record for a vehicle this source already tracks. */
  private async applyKnown(tx: Db, p: Planned, state: Row, photos: PhotoPlan, issues: RecordIssue[]): Promise<Applied> {
    const r = p.record;
    const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [state['vehicle_id']]))!;

    // A stock number the vehicle does not have yet (first seen in transit) is filled below, not a disagreement.
    const conflicts = IDENTITY_FIELDS.filter(
      ([field, column]) => r.values[field] !== null && !(column === 'stock_number' && vehicle[column] === null) && !sameIdentity(r.values[field], vehicle[column]),
    );
    if (conflicts.length > 0) {
      const detail = conflicts.map(([field, column]) => `${column}: stored ${JSON.stringify(vehicle[column])}, source ${JSON.stringify(r.values[field])}`).join('; ');
      const conflict: RecordIssue = { code: 'IDENTITY_CONFLICT', detail: `the source disagrees on identity fields, so nothing was changed (${detail})` };
      addIssue(issues, conflict);
      const candidateIssues: RecordIssue[] = [conflict];
      if (p.duplicates.length > 0) addIssue(candidateIssues, issues.find((i) => i.code === 'DUPLICATE_IN_SOURCE')!);
      await this.upsertCandidate(tx, p, candidateIssues, vehicle['vehicle_id']);
      await this.markSeen(tx, state, state['state'] === 'GONE' ? 'GONE' : 'PRESENT', state['facts_hash'], null);
      return { outcome: 'CONFLICT', count: 'conflicts' };
    }

    await recordSyncedCondition(tx, vehicle['vehicle_id'], r.condition);

    const patch: SyncedVehiclePatch = {};
    for (const [field, column, schema] of PATCHABLE_FIELDS) {
      const value = r.values[field];
      if (value === null) {
        if (!isEmptyValue(vehicle[column])) addIssue(issues, { code: 'FIELD_MISSING_IN_SOURCE', field: column, detail: 'the stored value is kept' });
        continue;
      }
      const checked = schema.safeParse(value);
      if (!checked.success || checked.data === undefined) {
        addIssue(issues, { code: 'FIELD_INVALID_IN_SOURCE', field: column, detail: 'the stored value is kept' });
        continue;
      }
      (patch as Record<string, unknown>)[column] = checked.data;
    }

    // The vehicle's own page: written when the source gives a usable one, never over an address a person set, and a
    // record without one never clears what is stored.
    const pageUrl = syncedSourceUrl(r.sourceUrl, this.source['base_url']);
    if (pageUrl !== null && !sourceUrlIsStaffs(vehicle)) patch.source_url = pageUrl;

    // The stock number of a vehicle first seen in transit, once the source gives a valid one.
    if (vehicle['stock_number'] === null && r.values.stockNumber !== null) {
      const checked = VehicleInputSchema.shape.stockNumber.safeParse(r.values.stockNumber);
      if (checked.success) patch.stock_number = checked.data;
      else addIssue(issues, { code: 'FIELD_INVALID_IN_SOURCE', field: 'stock_number', detail: 'the vehicle keeps no stock number' });
    }

    const was = state['state'] as 'PRESENT' | 'MISSING' | 'GONE';
    let inTransit = false;
    let kind: 'UPDATED' | 'RESTORED' = 'UPDATED';
    let reason = `the source shows new values (run ${this.runId})`;
    let next: 'PRESENT' | 'GONE' | 'KEEP' = 'PRESENT';
    let soldPending = false;
    if (r.availability === 'SOLD') {
      if (this.rules.goneOnExplicitSold) {
        if (was === 'GONE') {
          patch.status = 'SOLD';
          next = 'GONE';
        } else {
          // Not applied here. A sold page takes the car offline only after the run-level checks (applySold): the run
          // read the whole source, was not held, and the removal cap allows it. Until then the vehicle keeps its
          // state; it is only stamped as seen, so this run does not also count it as missing.
          soldPending = true;
          next = 'KEEP';
          addIssue(issues, { code: 'SOLD_ON_SOURCE', detail: SOLD_PENDING_DETAIL });
        }
      } else {
        addIssue(issues, {
          code: 'SOLD_ON_SOURCE',
          detail: 'the source page shows it SOLD; rule goneOnExplicitSold=false keeps it in stock until it leaves the source',
        });
      }
    } else {
      // In transit: the vehicle is IN_TRANSIT (never listed) for as long as the source says so. A vehicle that was in
      // transit, or that has no stock number, turns IN_STOCK only from a complete record (facts include the stock
      // number); otherwise it stays in transit. Every other vehicle follows the normal rules (GONE comes back IN_STOCK).
      const arriving = vehicle['status'] === 'IN_TRANSIT' || vehicle['stock_number'] === null;
      if (r.availability === 'IN_TRANSIT' || (arriving && r.facts === null)) {
        patch.status = 'IN_TRANSIT';
        inTransit = true;
        if (r.availability !== 'IN_TRANSIT') addIssue(issues, { code: 'ARRIVED_INCOMPLETE', ...arrivalGap(r), detail: ARRIVED_INCOMPLETE_DETAIL });
      } else if (arriving || was === 'GONE') {
        patch.status = 'IN_STOCK';
      }
      if (was === 'GONE') {
        kind = 'RESTORED';
        reason = `seen on the source again after it was gone (run ${this.runId})`;
      } else if (was === 'MISSING') {
        kind = 'RESTORED';
        reason = `seen on the source again after it was missing (run ${this.runId})`;
      } else if (vehicle['status'] === 'IN_TRANSIT' && patch.status === 'IN_STOCK') {
        reason = `arrived: the source no longer shows it in transit (run ${this.runId})`;
      } else if (vehicle['status'] !== 'IN_TRANSIT' && patch.status === 'IN_TRANSIT') {
        reason = `the source shows it in transit; it is not listed until it arrives (run ${this.runId})`;
      }
    }

    const changed = await applySyncedVehicleChanges(tx, vehicle, patch, photos.photos ?? undefined, kind, this.ctx(reason));
    if (!changed && kind === 'RESTORED') {
      await recordVehicleChange(tx, vehicle, 'RESTORED', { availability: [was, 'PRESENT'] }, this.ctx(reason));
    }
    await this.markSeen(tx, state, next, r.contentHash, photos.hash);

    if (p.duplicates.length > 0) {
      await this.upsertCandidate(tx, p, [issues.find((i) => i.code === 'DUPLICATE_IN_SOURCE')!], vehicle['vehicle_id']);
    } else {
      await this.resolveCandidate(tx, p, p.record.key, vehicle['vehicle_id'], 'the source record matches the vehicle again');
    }

    if (kind === 'RESTORED') return { outcome: 'RESTORED', count: 'restored', inTransit };
    const applied: Applied = changed ? { outcome: 'UPDATED', count: 'updated', inTransit } : { outcome: 'UNCHANGED', count: 'unchanged', inTransit };
    if (soldPending) {
      applied.sold = {
        vehicleId: vehicle['vehicle_id'],
        observationId: p.observationId,
        issues: issues.filter((i) => i.code !== 'SOLD_ON_SOURCE'),
        countedAs: changed ? 'updated' : 'unchanged',
      };
    }
    return applied;
  }

  /** A record with no vehicle on this source yet: skip it (sold), keep it as a candidate, link it or create a vehicle. */
  private async applyNew(tx: Db, p: Planned, photos: PhotoPlan, issues: RecordIssue[]): Promise<Applied> {
    const r = p.record;
    if (r.availability === 'SOLD') return { outcome: 'SOLD_NOT_IMPORTED', count: 'soldNotImported' };
    if (r.facts === null) {
      if (issues.length === 0) addIssue(issues, { code: 'INCOMPLETE_RECORD' });
      await this.upsertCandidate(tx, p, issues, null);
      return { outcome: 'CANDIDATE', count: 'candidates' };
    }
    const facts = r.facts;

    // FOR UPDATE below locks only vehicles that exist. The VIN lock (#468) makes another source's run, or a staff
    // create, of this VIN wait until this transaction ends, and makes this read wait for theirs: never two vehicles.
    await lockVin(tx, this.dealershipId, facts.vin);
    const sameVin = await tx.query('SELECT * FROM vehicles WHERE dealership_id = $1 AND vin = $2 ORDER BY created_at, vehicle_id FOR UPDATE', [
      this.dealershipId,
      facts.vin,
    ]);
    let vehicleId: string;
    let applied: Applied;
    const inTransit = r.availability === 'IN_TRANSIT';
    if (sameVin.length > 0) {
      const match = sameVin.find((v) => sameIdentity(facts.stockNumber, v['stock_number'])) ?? sameVin[0]!;
      const tracked = await tx.one('SELECT source_id, source_key FROM inventory_vehicle_state WHERE vehicle_id = $1', [match['vehicle_id']]);
      // An in-transit record without a stock number says nothing about the stored one.
      const differs = IDENTITY_FIELDS.filter(([field, column]) => facts[field] !== null && !sameIdentity(facts[field], match[column]));
      if (tracked || differs.length > 0) {
        const why = tracked
          ? 'a vehicle with this VIN is already kept current from another source record'
          : `a vehicle with this VIN exists with other identity fields (${differs
              .map(([field, column]) => `${column}: stored ${JSON.stringify(match[column])}, source ${JSON.stringify(facts[field])}`)
              .join('; ')})`;
        const conflict: RecordIssue = { code: 'IDENTITY_CONFLICT', detail: `${why}; nothing was created or changed` };
        addIssue(issues, conflict);
        await this.upsertCandidate(tx, p, [conflict], match['vehicle_id']);
        return { outcome: 'CONFLICT', count: 'conflicts' };
      }
      await recordVehicleChange(
        tx,
        match,
        'LINKED',
        { source_id: [null, this.sourceId], source_key: [null, r.key] },
        this.ctx(`matched a vehicle staff entered (same dealership, VIN and stock number); the source keeps it current from now on (run ${this.runId})`),
      );
      const patch: SyncedVehiclePatch = {};
      for (const [field, column, schema] of PATCHABLE_FIELDS) {
        const value = r.values[field];
        if (value === null) continue;
        const checked = schema.safeParse(value);
        if (checked.success && checked.data !== undefined) (patch as Record<string, unknown>)[column] = checked.data;
      }
      const pageUrl = syncedSourceUrl(r.sourceUrl, this.source['base_url']);
      if (pageUrl !== null && !sourceUrlIsStaffs(match)) patch.source_url = pageUrl;
      // A vehicle staff entered as in stock that the source shows in transit is not listed until it arrives.
      if (inTransit && match['status'] === 'IN_STOCK') patch.status = 'IN_TRANSIT';
      // Staff photos stay unless the source's photos were all fetched.
      const linkedPhotos = photos.photos !== null && photos.photos.length > 0 ? photos.photos : undefined;
      await applySyncedVehicleChanges(tx, match, patch, linkedPhotos, 'UPDATED', this.ctx(`the source shows new values (run ${this.runId})`));
      await recordSyncedCondition(tx, match['vehicle_id'], r.condition);
      vehicleId = match['vehicle_id'];
      applied = { outcome: 'LINKED', count: 'linked', inTransit: inTransit && (patch.status === 'IN_TRANSIT' || match['status'] === 'IN_TRANSIT') };
      await this.insertState(tx, vehicleId, r, linkedPhotos ? (photos.hash ?? photosHashOf([])) : photosHashOf([]));
    } else {
      const created = await createSyncedVehicle(
        tx,
        { tenantId: this.tenantId, dealershipId: this.dealershipId },
        { ...facts, condition: r.condition, status: inTransit ? 'IN_TRANSIT' : 'IN_STOCK' },
        photos.photos ?? [],
        this.ctx(`first seen on the source (run ${this.runId})`),
        syncedSourceUrl(r.sourceUrl, this.source['base_url']),
      );
      vehicleId = created['vehicle_id'];
      applied = { outcome: 'CREATED', count: 'created', inTransit };
      await this.insertState(tx, vehicleId, r, photos.photos !== null ? (photos.hash ?? photosHashOf([])) : photosHashOf([]));
    }

    const note = 'the source record is complete and is now a vehicle';
    if (p.duplicates.length > 0) {
      await this.upsertCandidate(tx, p, [issues.find((i) => i.code === 'DUPLICATE_IN_SOURCE')!], vehicleId);
    } else {
      await this.resolveCandidate(tx, p, r.key, vehicleId, note);
    }
    if (r.stockNumber !== null && r.key !== `stock:${r.stockNumber}`) await this.resolveCandidate(tx, p, `stock:${r.stockNumber}`, vehicleId, note);
    return applied;
  }

  private async insertState(tx: Db, vehicleId: string, r: AssessedRecord, photosHash: string): Promise<void> {
    const at = this.now();
    await tx.query(
      `INSERT INTO inventory_vehicle_state (vehicle_id, tenant_id, dealership_id, source_id, source_key, state, last_seen_run_id, last_seen_at,
         missing_since, consecutive_missing_runs, facts_hash, photos_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'PRESENT', $6, $7, NULL, 0, $8, $9, $7, $7)`,
      [vehicleId, this.tenantId, this.dealershipId, this.sourceId, r.key, this.runId, at, r.contentHash, photosHash],
    );
  }

  /**
   * Records that this run saw the vehicle. photosHash null keeps the stored one (the photos were not applied). KEEP
   * only stamps it as seen: its state and its missing counters stay as they are (a sold reading that is not applied yet).
   */
  private async markSeen(tx: Db, state: Row, next: 'PRESENT' | 'GONE' | 'KEEP', factsHash: string, photosHash: string | null): Promise<void> {
    const at = this.now();
    if (next === 'KEEP') {
      await tx.query(
        `UPDATE inventory_vehicle_state SET last_seen_run_id = $2, last_seen_at = $3, facts_hash = $4, photos_hash = COALESCE($5, photos_hash), updated_at = $3
         WHERE vehicle_id = $1`,
        [state['vehicle_id'], this.runId, at, factsHash, photosHash],
      );
    } else if (next === 'GONE') {
      await tx.query(
        `UPDATE inventory_vehicle_state SET state = 'GONE', missing_since = COALESCE(missing_since, $3), consecutive_missing_runs = 0,
           last_seen_run_id = $2, last_seen_at = $3, facts_hash = $4, photos_hash = COALESCE($5, photos_hash), updated_at = $3
         WHERE vehicle_id = $1`,
        [state['vehicle_id'], this.runId, at, factsHash, photosHash],
      );
    } else {
      await tx.query(
        `UPDATE inventory_vehicle_state SET state = 'PRESENT', missing_since = NULL, consecutive_missing_runs = 0,
           last_seen_run_id = $2, last_seen_at = $3, facts_hash = $4, photos_hash = COALESCE($5, photos_hash), updated_at = $3
         WHERE vehicle_id = $1`,
        [state['vehicle_id'], this.runId, at, factsHash, photosHash],
      );
    }
  }

  // -- candidates -----------------------------------------------------------------------------------------------

  /** Opens (or refreshes) the candidate for the record's key. An IGNORED candidate stays ignored; a RESOLVED one reopens. */
  private async upsertCandidate(tx: Db, p: Planned, issues: readonly RecordIssue[], vehicleId: string | null): Promise<void> {
    const r = p.record;
    const at = this.now();
    await tx.query(
      `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, last_observation_id, vin, stock_number,
         issues, normalized, state, vehicle_id, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, 'OPEN', $12, $13, $13, $13, $13)
       ON CONFLICT (source_id, source_key) DO UPDATE SET
         last_run_id = EXCLUDED.last_run_id, last_observation_id = EXCLUDED.last_observation_id, vin = EXCLUDED.vin,
         stock_number = EXCLUDED.stock_number, issues = EXCLUDED.issues, normalized = EXCLUDED.normalized, vehicle_id = EXCLUDED.vehicle_id,
         last_seen_at = EXCLUDED.last_seen_at, updated_at = EXCLUDED.updated_at,
         state = CASE WHEN inventory_candidates.state = 'IGNORED' THEN 'IGNORED' ELSE 'OPEN' END,
         resolution_note = CASE WHEN inventory_candidates.state = 'RESOLVED' THEN NULL ELSE inventory_candidates.resolution_note END,
         resolved_by_user_id = CASE WHEN inventory_candidates.state = 'RESOLVED' THEN NULL ELSE inventory_candidates.resolved_by_user_id END,
         resolved_at = CASE WHEN inventory_candidates.state = 'RESOLVED' THEN NULL ELSE inventory_candidates.resolved_at END`,
      [
        newId('cand'),
        this.tenantId,
        this.dealershipId,
        this.sourceId,
        r.key,
        this.runId,
        p.observationId,
        r.vin,
        r.stockNumber,
        JSON.stringify(issues),
        JSON.stringify(r.normalized),
        vehicleId,
        at,
      ],
    );
  }

  /** Resolves the OPEN candidate under a key, if there is one, linking it to the vehicle the record became. */
  private async resolveCandidate(tx: Db, p: Planned, key: string, vehicleId: string, note: string): Promise<void> {
    const at = this.now();
    await tx.query(
      `UPDATE inventory_candidates SET state = 'RESOLVED', vehicle_id = $3, resolution_note = $4, resolved_at = $5, last_run_id = $6,
         last_observation_id = $7, last_seen_at = $5, updated_at = $5
       WHERE source_id = $1 AND source_key = $2 AND state = 'OPEN'`,
      [this.sourceId, key, vehicleId, `${note} (run ${this.runId})`, at, this.runId, p.observationId],
    );
  }

  // -- taking vehicles offline: only after the run-level checks -------------------------------------------------

  /**
   * The vehicles this run did not see that are due to become GONE now: missing for missingRunsForGone complete runs in
   * a row (this one included) AND for missingHoursForGone hours. Decided once, before anything is written, so the
   * removal cap counts exactly what markUnseen then does.
   */
  private async unseenDueGone(at: Date): Promise<Set<string>> {
    const { missingRunsForGone, missingHoursForGone } = this.rules;
    const unseen = await this.db.query(
      `SELECT vehicle_id, consecutive_missing_runs, missing_since FROM inventory_vehicle_state
        WHERE source_id = $1 AND state <> 'GONE' AND last_seen_run_id <> $2`,
      [this.sourceId, this.runId],
    );
    const due = new Set<string>();
    for (const row of unseen) {
      const runs = Number(row['consecutive_missing_runs']) + 1;
      const since = row['missing_since'] ? new Date(row['missing_since']) : at;
      const hours = (at.getTime() - since.getTime()) / HOUR_MS;
      if (runs >= missingRunsForGone && hours >= missingHoursForGone) due.add(row['vehicle_id'] as string);
    }
    return due;
  }

  /**
   * Applies the sold readings collected while the records were reconciled: the vehicle becomes SOLD and GONE, with the
   * reason, and its observation's outcome becomes GONE. Each vehicle is its own transaction. A run that ends before
   * this point leaves the reading unapplied; the next run reads the page again.
   */
  private async applySold(): Promise<void> {
    for (const sold of this.pendingSold) {
      this.checkAbort();
      await this.heartbeat();
      const done = await this.db.tx(async (tx) => {
        await this.lockRun(tx);
        const state = await tx.one('SELECT * FROM inventory_vehicle_state WHERE vehicle_id = $1 FOR UPDATE', [sold.vehicleId]);
        if (!state || state['state'] === 'GONE' || state['last_seen_run_id'] !== this.runId) return false;
        const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [sold.vehicleId]))!;
        const at = this.now();
        await applySyncedVehicleChanges(
          tx,
          vehicle,
          { status: 'SOLD' },
          undefined,
          'MARKED_GONE',
          this.ctx(`the source page shows it SOLD (rule goneOnExplicitSold=true, run ${this.runId})`),
        );
        await tx.query(
          `UPDATE inventory_vehicle_state SET state = 'GONE', missing_since = COALESCE(missing_since, $2), consecutive_missing_runs = 0, updated_at = $2
           WHERE vehicle_id = $1`,
          [sold.vehicleId, at],
        );
        await tx.query(`UPDATE inventory_observations SET outcome = 'GONE', issues = $2::jsonb WHERE observation_id = $1`, [
          sold.observationId,
          JSON.stringify(sold.issues),
        ]);
        return true;
      });
      if (done) {
        this.counts[sold.countedAs] -= 1;
        this.counts.markedGone += 1;
      }
    }
  }

  /**
   * Only after a complete, unsuspicious run that the removal cap let through: each vehicle of the source this run did
   * not see is one run more missing. It becomes GONE (and SOLD) only when it was missing for missingRunsForGone
   * complete runs in a row AND for missingHoursForGone hours, which unseenDueGone decided (`goneNow`). Each vehicle is
   * its own transaction.
   */
  private async markUnseen(goneNow: ReadonlySet<string>): Promise<void> {
    const { missingRunsForGone, missingHoursForGone } = this.rules;
    const unseen = await this.db.query(
      `SELECT vehicle_id FROM inventory_vehicle_state WHERE source_id = $1 AND state <> 'GONE' AND last_seen_run_id <> $2 ORDER BY vehicle_id`,
      [this.sourceId, this.runId],
    );
    for (const { vehicle_id: vehicleId } of unseen) {
      this.checkAbort();
      await this.heartbeat();
      const counted = await this.db.tx(async (tx): Promise<keyof SyncCounts | null> => {
        await this.lockRun(tx);
        const state = await tx.one('SELECT * FROM inventory_vehicle_state WHERE vehicle_id = $1 FOR UPDATE', [vehicleId]);
        if (!state || state['state'] === 'GONE' || state['last_seen_run_id'] === this.runId) return null;
        const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [vehicleId]))!;
        const at = this.now();
        const runs = Number(state['consecutive_missing_runs']) + 1;
        const since = state['missing_since'] ? new Date(state['missing_since']) : at;
        const hours = (at.getTime() - since.getTime()) / HOUR_MS;
        if (goneNow.has(vehicleId as string)) {
          await applySyncedVehicleChanges(
            tx,
            vehicle,
            { status: 'SOLD' },
            undefined,
            'MARKED_GONE',
            this.ctx(
              `not seen in ${runs} complete runs in a row and missing for ${Math.floor(hours)} hours ` +
                `(rules: missingRunsForGone=${missingRunsForGone}, missingHoursForGone=${missingHoursForGone}; run ${this.runId})`,
            ),
          );
          await tx.query(
            `UPDATE inventory_vehicle_state SET state = 'GONE', consecutive_missing_runs = $2, missing_since = $3, updated_at = $4 WHERE vehicle_id = $1`,
            [vehicleId, runs, since, at],
          );
          return 'markedGone';
        }
        await tx.query(
          `UPDATE inventory_vehicle_state SET state = 'MISSING', consecutive_missing_runs = $2, missing_since = $3, updated_at = $4 WHERE vehicle_id = $1`,
          [vehicleId, runs, since, at],
        );
        if (state['state'] !== 'PRESENT') return null;
        await recordVehicleChange(
          tx,
          vehicle,
          'MARKED_MISSING',
          { availability: ['PRESENT', 'MISSING'] },
          this.ctx(
            `not seen in a complete run; it becomes gone after ${missingRunsForGone} such runs in a row and ${missingHoursForGone} hours ` +
              `(rules: missingRunsForGone=${missingRunsForGone}, missingHoursForGone=${missingHoursForGone}; run ${this.runId})`,
          ),
        );
        return 'markedMissing';
      });
      if (counted) this.counts[counted] += 1;
    }
  }
}
