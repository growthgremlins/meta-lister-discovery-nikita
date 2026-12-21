import { HttpError } from '../../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import { getInventorySource } from '../../services/inventory-sources.js';
import { assertTenantAccess, audit } from '../../services/util.js';
import { createHtmlSource } from '../extract/adapters/html/index.js';
import { createJsonSource } from '../extract/adapters/json/index.js';
import { createStructuredSource, isRateLimited, runInventorySource } from '../extract/index.js';
import { probeSite, type ProbeHint, type ProbeReport, type RobotsStatus } from '../extract/probe/index.js';
import { fetcherVia } from '../fetch/fetcher.js';
import { FetchError, systemClock, type Clock, type SafeFetcher } from '../fetch/index.js';
import type { ExtractionError, ExtractionResult, InventorySource, SourceKind } from '../model.js';
import { vinCheckOf } from '../normalize/index.js';
import { addIssue, assessRecord, groupByKey, type AssessedRecord, type RecordIssue } from '../sync/facts.js';
import { syncRulesOf } from '../sync/rules.js';

/*
 * The staff website test (task inv-6-staff-probe-preview): runs the probe on a source's site, then reads a bounded
 * sample of its vehicle pages with the adapter the import uses, and reports what the import would see — per vehicle the
 * VIN and its check-digit verdict, the stock number, year/make/model/trim, price, mileage and photos, and the issues the
 * import would raise. It imports nothing: no vehicle, candidate, observation, run, plan or job row is written. Only an
 * audit event is.
 *
 * Every request goes through the cloud's own safe fetcher (the one inventory sync uses), so robots.txt, the polite
 * delay, the page budget and the challenge and login-wall detection all apply. A CAPTCHA or bot challenge, a login
 * wall, a robots.txt refusal or a request to slow down ends the test and is reported as BLOCKED; nothing works around
 * it (D24).
 *
 * The last result per source is kept in memory in this cloud process (inventory_sources has no column for it and this
 * task adds no migration): it is gone after a restart and is not shared between cloud processes.
 *
 * Testmarket only.
 */

/** The most vehicle pages the sample reads (the probe's own sample pages are separate). */
export const PREVIEW_MAX_VEHICLE_PAGES = 10;
/** The most photo addresses returned per vehicle. */
export const PREVIEW_PHOTO_URLS = 3;
/** The whole test (probe and sample) stops after this long. */
export const PREVIEW_TIMEOUT_MS = 120_000;

export type PreviewResult = 'SUPPORTED' | 'UNSUPPORTED_SOURCE' | 'BLOCKED' | 'INVALID_CONFIG' | 'FAILED';
export type VinVerdict = 'VALID' | 'CHECK_DIGIT_WRONG' | 'INVALID' | 'MISSING';
/** What the import would do with the record: add or update a vehicle, keep it as a candidate, skip a repeat, or skip a sold car. */
export type PreviewOutcome = 'VEHICLE' | 'CANDIDATE' | 'DUPLICATE' | 'SOLD';

export interface PreviewVehicle {
  /** The vehicle page the record came from. */
  url: string | null;
  /** The VIN as the site shows it (also when it is invalid), or null when the site shows none. */
  vin: string | null;
  vinVerdict: VinVerdict;
  stockNumber: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  priceCents: number | null;
  mileage: number | null;
  photoCount: number;
  /** The first PREVIEW_PHOTO_URLS photo addresses. Not downloaded by the test. */
  photoUrls: string[];
  availability: string;
  outcome: PreviewOutcome;
  /** The issues the import would raise for this record. */
  issues: RecordIssue[];
}

export interface InventoryPreview {
  sourceId: string;
  label: 'TESTMARKET';
  /** The test imports nothing. */
  imports: 'NONE';
  checkedAt: string;
  checkedByUserId: string;
  result: PreviewResult;
  /** Why the result is not SUPPORTED (a probe code, CHALLENGE_PAGE, AUTH_REQUIRED, RATE_LIMITED, ...), else null. */
  code: string | null;
  reason: string | null;
  probe: {
    result: 'SUPPORTED' | 'UNSUPPORTED_SOURCE';
    code: string | null;
    reason: string | null;
    hints: ProbeHint[];
    robots: RobotsStatus;
    vdpCount: number;
    pagesFetched: number;
    notes: string[];
  };
  sample: {
    /** Requests the sample made (robots.txt and sitemaps included). */
    pagesFetched: number;
    /** Vehicle pages the sample read; at most PREVIEW_MAX_VEHICLE_PAGES. */
    vehiclePages: number;
    /** True when the site has more vehicle pages than the sample reads. */
    cut: boolean;
  };
  summary: { vehicles: number; wouldImport: number; candidates: number; duplicates: number; sold: number };
  vehicles: PreviewVehicle[];
  /** Page-level problems the import would report too (a page that failed, a page robots.txt refuses, ...). */
  errors: ExtractionError[];
}

export interface PreviewOptions {
  fetcher: SafeFetcher;
  clock?: Clock;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapters?: Partial<Record<SourceKind, InventorySource<any>>>;
  /** Stops the test early (the scheduler's, so closing the cloud stops it). */
  signal?: AbortSignal;
}

/** The preview options of a running scheduler: its fetcher, clock, adapters, and its close() signal. */
export function previewOptionsOf(scheduler: Pick<PreviewOptions, 'fetcher' | 'clock' | 'adapters'> & { signal: AbortSignal }): PreviewOptions {
  return { fetcher: scheduler.fetcher, ...(scheduler.clock ? { clock: scheduler.clock } : {}), ...(scheduler.adapters ? { adapters: scheduler.adapters } : {}), signal: scheduler.signal };
}

/** Probe codes that are the site refusing us: never worked around, reported as BLOCKED. */
const BLOCKED_PROBE_CODES = new Set(['ROBOTS_DISALLOWED', 'ROBOTS_UNREADABLE', 'CHALLENGE_PAGE', 'AUTH_REQUIRED']);
/** Extraction errors that are the site refusing us during the sample. */
const BLOCKED_ERRORS = new Set(['CHALLENGE_PAGE', 'AUTH_REQUIRED']);
const SAMPLE_CUT_DETAIL = 'the website test reads a sample of at most';

/**
 * Failures of the way to the site, not of the site: the dealership box did not answer, or this cloud has no fetcher of
 * its own configured. The extraction engine reports them as a failed page whose detail starts with the fetcher's code.
 */
const TRANSPORT_CODES = ['BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED'] as const;
const TRANSPORT_REASONS: Record<(typeof TRANSPORT_CODES)[number], string> = {
  BOX_UNAVAILABLE: "the dealership's box did not answer, so the website could not be tested; check that the box is online and its inventory agent is running",
  BOX_TIMEOUT: "the dealership's box took a request and did not return the page in time; the test stopped there",
  CLOUD_FETCH_NOT_CONFIGURED: 'this cloud reads no website itself; set the source to be collected through the dealership box',
};

function transportFailure(errors: readonly ExtractionError[]): { code: (typeof TRANSPORT_CODES)[number]; reason: string } | null {
  for (const error of errors) {
    const code = TRANSPORT_CODES.find((c) => (error.detail ?? '').startsWith(`${c}:`));
    if (code) return { code, reason: `${TRANSPORT_REASONS[code]} (${(error.detail ?? '').slice(0, 300)})` };
  }
  return null;
}

/** Every website kind a source can be saved as, with the adapter the import uses. */
function builtInAdapter(kind: SourceKind): InventorySource<any> | undefined { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (kind === 'website_structured') return createStructuredSource();
  if (kind === 'website_html') return createHtmlSource();
  if (kind === 'website_json') return createJsonSource();
  return undefined;
}

interface Stored {
  tenantId: string;
  preview: InventoryPreview;
}
const lastByCloud = new WeakMap<Cloud, Map<string, Stored>>();
const runningByCloud = new WeakMap<Cloud, Set<string>>();

function storeOf<T>(map: WeakMap<Cloud, T>, cloud: Cloud, make: () => T): T {
  let value = map.get(cloud);
  if (!value) {
    value = make();
    map.set(cloud, value);
  }
  return value;
}

/** The last website test of a source in this cloud process, or null. The caller must be allowed to see the source. */
export function lastPreview(cloud: Cloud, staff: StaffPrincipal, sourceId: string): InventoryPreview | null {
  const stored = lastByCloud.get(cloud)?.get(sourceId);
  if (!stored) return null;
  try {
    assertTenantAccess(staff, stored.tenantId);
  } catch {
    return null;
  }
  return stored.preview;
}

function vinVerdictOf(record: AssessedRecord): { vin: string | null; verdict: VinVerdict } {
  const field = record.normalized.vin;
  const shown = field.value ?? field.evidence?.snippet ?? null;
  const check = vinCheckOf(field);
  if (check.issue === null) return { vin: shown, verdict: 'VALID' };
  if (check.issue === 'MISSING_VIN') return { vin: null, verdict: 'MISSING' };
  return { vin: shown, verdict: check.checkDigitValid === false ? 'CHECK_DIGIT_WRONG' : 'INVALID' };
}

function vehicleOf(record: AssessedRecord, outcome: PreviewOutcome, issues: RecordIssue[]): PreviewVehicle {
  const { vin, verdict } = vinVerdictOf(record);
  const v = record.values;
  return {
    url: record.evidence.urls[record.evidence.urls.length - 1] ?? null,
    vin,
    vinVerdict: verdict,
    stockNumber: v.stockNumber,
    year: v.year,
    make: v.make,
    model: v.model,
    trim: v.trim,
    priceCents: v.priceCents,
    mileage: v.mileage,
    photoCount: record.photoUrls.length,
    photoUrls: record.photoUrls.slice(0, PREVIEW_PHOTO_URLS),
    availability: record.availability,
    outcome,
    issues,
  };
}

/** The records as the import would read them, in the site's order. */
function previewVehicles(result: ExtractionResult): PreviewVehicle[] {
  const assessed = result.vehicles.map(assessRecord);
  const read = new Map<AssessedRecord, PreviewVehicle>();
  for (const { primary, duplicates } of groupByKey(assessed)) {
    for (const record of [primary, ...duplicates]) {
      const issues = [...record.issues];
      if (duplicates.length > 0) {
        addIssue(issues, { code: 'DUPLICATE_IN_SOURCE', detail: `${duplicates.length + 1} pages on the site show this vehicle; the first complete one is used` });
      }
      let outcome: PreviewOutcome;
      if (record !== primary) outcome = 'DUPLICATE';
      else if (record.facts === null) outcome = 'CANDIDATE';
      else if (record.availability === 'SOLD') outcome = 'SOLD';
      else outcome = 'VEHICLE';
      read.set(record, vehicleOf(record, outcome, issues));
    }
  }
  return assessed.map((r) => read.get(r)!);
}

/**
 * The import's adapter for the kind, with fetchPage capped at PREVIEW_MAX_VEHICLE_PAGES vehicle (HTML) pages: the next
 * one is refused before any request, which the adapter reads as its page limit and stops.
 */
function sampled<C>(adapter: InventorySource<C>, state: { vehiclePages: number; cut: boolean; rateLimited: boolean }): InventorySource<C> {
  return {
    kind: adapter.kind,
    validateConfig: (raw) => adapter.validateConfig(raw),
    run: (ctx) =>
      adapter.run({
        ...ctx,
        async fetchPage(url, init) {
          const accept = (init?.accept ?? '').toLowerCase();
          const vehiclePage = !accept.includes('xml') && !accept.includes('text/plain');
          if (vehiclePage) {
            if (state.vehiclePages >= PREVIEW_MAX_VEHICLE_PAGES) {
              state.cut = true;
              throw new FetchError('PAGE_BUDGET_EXCEEDED', url, `${SAMPLE_CUT_DETAIL} ${PREVIEW_MAX_VEHICLE_PAGES} vehicle pages`);
            }
            state.vehiclePages++;
          }
          try {
            return await ctx.fetchPage(url, init);
          } catch (err) {
            if (isRateLimited(err)) state.rateLimited = true;
            throw err;
          }
        },
      }),
  };
}

function probePart(report: ProbeReport): InventoryPreview['probe'] {
  const o = report.outcome;
  return {
    result: o.result,
    code: o.result === 'UNSUPPORTED_SOURCE' ? o.code : null,
    reason: o.result === 'UNSUPPORTED_SOURCE' ? o.reason : null,
    hints: o.result === 'UNSUPPORTED_SOURCE' ? o.hints : [],
    robots: report.robots.status,
    vdpCount: report.vdpCount,
    pagesFetched: report.pagesFetched,
    notes: report.notes,
  };
}

/**
 * Tests a source's website: probe, then a bounded sample read without importing. 404 for another tenant's source,
 * 409 SOURCE_NOT_ACTIVE for a disabled source, 409 SYNC_ALREADY_RUNNING while a sync of it runs, and
 * 409 PREVIEW_RUNNING while another test of it runs in this process.
 *
 * A paused source can be tested (2026-12-01): a site is tested before its source is switched on, and the test imports
 * nothing. A disabled source cannot: disabling is how a dealership's withdrawn permission is recorded, and it needs a
 * new authorization before anything reads the site again.
 *
 * A source collected through its dealership's box is tested through that box, like its imports.
 */
export async function previewSource(cloud: Cloud, staff: StaffPrincipal, sourceId: string, options: PreviewOptions): Promise<InventoryPreview> {
  const source = await getInventorySource(cloud, staff, sourceId);
  if (source['status'] === 'DISABLED') throw new HttpError(409, 'SOURCE_NOT_ACTIVE', 'the source is disabled; it needs a new authorization (resume it) before its website is read again');
  const running = storeOf(runningByCloud, cloud, () => new Set<string>());
  if (running.has(sourceId)) throw new HttpError(409, 'PREVIEW_RUNNING', 'a test of this website is already running');
  running.add(sourceId);
  try {
    const syncing = await cloud.db.one(`SELECT run_id FROM inventory_sync_runs WHERE source_id = $1 AND state = 'RUNNING' LIMIT 1`, [sourceId]);
    if (syncing) throw new HttpError(409, 'SYNC_ALREADY_RUNNING', 'an inventory run of this source is in progress; test the website when it ends');
    const preview = await runPreview(source, staff, options);
    storeOf(lastByCloud, cloud, () => new Map<string, Stored>()).set(sourceId, { tenantId: source['tenant_id'] as string, preview });
    await audit(cloud.db, {
      tenantId: source['tenant_id'] as string,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'INVENTORY_SOURCE_PROBED',
      target: sourceId,
      data: { result: preview.result, code: preview.code, vehicles: preview.summary.vehicles, pagesFetched: preview.probe.pagesFetched + preview.sample.pagesFetched },
    });
    return preview;
  } finally {
    running.delete(sourceId);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runPreview(source: Record<string, any>, staff: StaffPrincipal, options: PreviewOptions): Promise<InventoryPreview> {
  const clock = options.clock ?? systemClock;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)]) : AbortSignal.timeout(PREVIEW_TIMEOUT_MS);
  const sourceId = source['source_id'] as string;
  const kind = source['kind'] as SourceKind;
  const out: InventoryPreview = {
    sourceId,
    label: 'TESTMARKET',
    imports: 'NONE',
    checkedAt: new Date(clock.now()).toISOString(),
    checkedByUserId: staff.userId,
    result: 'SUPPORTED',
    code: null,
    reason: null,
    probe: { result: 'SUPPORTED', code: null, reason: null, hints: [], robots: 'NOT_CHECKED', vdpCount: 0, pagesFetched: 0, notes: [] },
    sample: { pagesFetched: 0, vehiclePages: 0, cut: false },
    summary: { vehicles: 0, wouldImport: 0, candidates: 0, duplicates: 0, sold: 0 },
    vehicles: [],
    errors: [],
  };
  const end = (result: PreviewResult, code: string | null, reason: string | null): InventoryPreview => {
    out.result = result;
    out.code = code;
    out.reason = reason;
    return out;
  };

  // Collected through the box: the test's requests go the way the import's do. There is no fallback to the cloud.
  let fetcher = options.fetcher;
  if (source['collector'] === 'BOX') {
    const deviceId = source['collector_device_id'] as string | null | undefined;
    if (typeof deviceId !== 'string' || deviceId === '') {
      return end('FAILED', 'BOX_NOT_ASSIGNED', 'this source is collected through the dealership box and no box is assigned to it; choose the box on the source, then test again');
    }
    fetcher = fetcherVia(options.fetcher, deviceId);
  }

  const report = await probeSite({ fetcher, clock, siteUrl: source['base_url'] as string, signal });
  out.probe = probePart(report);
  // The box (or this cloud's own fetcher) not being there is reported as that, never as something the site said.
  const noWay = transportFailure(report.errors);
  if (noWay) return end('FAILED', noWay.code, noWay.reason);
  if (out.probe.code !== null && BLOCKED_PROBE_CODES.has(out.probe.code)) return end('BLOCKED', out.probe.code, out.probe.reason);
  if (signal.aborted) return end('FAILED', 'STOPPED', 'the test was stopped before it finished');
  // The structured adapter is what the probe checks; another kind's adapter decides for itself below.
  if (kind === 'website_structured' && out.probe.code !== null) return end('UNSUPPORTED_SOURCE', out.probe.code, out.probe.reason);

  const adapter = options.adapters?.[kind] ?? builtInAdapter(kind);
  if (!adapter) return end('UNSUPPORTED_SOURCE', 'NO_SYNC_ADAPTER', `no sync adapter for source kind ${kind} yet`);

  // The source's polite delay between the probe's last request and the sample's first.
  const delay = (source['config'] as { minDelayMs?: unknown } | null)?.minDelayMs;
  await clock.sleep(typeof delay === 'number' && delay > 0 ? delay : 1000);

  const state = { vehiclePages: 0, cut: false, rateLimited: false };
  const rules = syncRulesOf(source['sync_rules']);
  let result: ExtractionResult;
  try {
    result = await runInventorySource(sampled(adapter, state), {
      fetcher,
      clock,
      source: {
        sourceId,
        tenantId: source['tenant_id'] as string,
        dealershipId: source['dealership_id'] as string,
        kind,
        baseUrl: source['base_url'] as string,
        ...(rules.photoHosts.length > 0 ? { extraHosts: rules.photoHosts } : {}),
      },
      config: source['config'],
      runId: `preview:${sourceId}`,
      signal,
    });
  } catch (err) {
    return end('FAILED', 'FETCH_FAILED', `the adapter failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
  }
  out.sample = { pagesFetched: result.pagesFetched, vehiclePages: state.vehiclePages, cut: state.cut };
  out.errors = result.errors.filter((e) => !(e.code === 'PAGE_LIMIT' && state.cut && (e.detail ?? '').includes(SAMPLE_CUT_DETAIL)));
  out.vehicles = previewVehicles(result);
  out.summary = {
    vehicles: out.vehicles.length,
    wouldImport: out.vehicles.filter((v) => v.outcome === 'VEHICLE').length,
    candidates: out.vehicles.filter((v) => v.outcome === 'CANDIDATE').length,
    duplicates: out.vehicles.filter((v) => v.outcome === 'DUPLICATE').length,
    sold: out.vehicles.filter((v) => v.outcome === 'SOLD').length,
  };

  if (result.unsupportedReason !== undefined) {
    const code = result.unsupportedReason.startsWith('INVALID_CONFIG') ? 'INVALID_CONFIG' : 'UNSUPPORTED_SOURCE';
    return end(code, code === 'INVALID_CONFIG' ? 'INVALID_CONFIG' : (/^([A-Z_]+):/.exec(result.unsupportedReason)?.[1] ?? 'UNSUPPORTED_SOURCE'), result.unsupportedReason);
  }
  const lostWay = transportFailure(out.errors);
  if (lostWay) return end('FAILED', lostWay.code, lostWay.reason);
  const blocked = out.errors.find((e) => BLOCKED_ERRORS.has(e.code));
  if (blocked) return end('BLOCKED', blocked.code, `${blocked.detail ?? blocked.code} (${blocked.url ?? 'a vehicle page'}); the test stopped there`);
  if (state.rateLimited) return end('BLOCKED', 'RATE_LIMITED', 'the site asked us to slow down (HTTP 429); the test stopped there');
  if (signal.aborted) return end('FAILED', 'STOPPED', 'the test was stopped before it finished');
  return out;
}
