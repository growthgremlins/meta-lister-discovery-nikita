import type { z } from 'zod';
import { FetchError } from '../../fetch/index.js';
import {
  missing,
  VEHICLE_FIELDS,
  type ConfigCheck,
  type ExtractedVehicle,
  type ExtractionError,
  type ExtractionResult,
  type FetchedPage,
  type Field,
  type InventoryRunContext,
  type NormalizedVehicle,
  type RawEvidence,
  type VehicleFieldName,
} from '../../model.js';
import {
  normalizeAvailability,
  normalizeColor,
  normalizeCondition,
  normalizeDescription,
  normalizeFeatures,
  normalizeMileage,
  normalizePrice,
  normalizeText,
  normalizeVin,
  normalizeYear,
  type Where,
} from '../../normalize/index.js';
import { stopsTheRun, toExtractionError } from '../run.js';

/*
 * What the website_html and website_json adapters share: one page read through the run's fetcher and counted against
 * maxPages, the run's errors and its completeness, the record identity, and the field normalizers by field name.
 */

/** The fields a staff-written field map may name: every vehicle field except photos and sourceUrl, read separately. */
export type MappedField = Exclude<VehicleFieldName, 'photos' | 'sourceUrl'>;
// A non-empty tuple, as z.enum needs; VEHICLE_FIELDS has more than photos and sourceUrl.
export const MAPPED_FIELDS = VEHICLE_FIELDS.filter((f): f is MappedField => f !== 'photos' && f !== 'sourceUrl') as unknown as readonly [MappedField, ...MappedField[]];

export type Got = { page: FetchedPage } | { error: ExtractionError; cause: unknown };

/** A zod parse as a ConfigCheck, with every problem named by its path. */
export function checkConfig<S extends z.ZodTypeAny>(schema: S, raw: unknown): ConfigCheck<z.output<S>> {
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return { ok: true, config: parsed.data as z.output<S> };
  const problem = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : 'config'}: ${i.message}`).join('; ');
  return { ok: false, problem };
}

/** A regular expression a config may carry: it must compile. */
export function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/** The run's pages, errors and records. Every page goes through ctx.fetchPage, the safe fetcher. */
export class PageReader<C extends { maxPages: number }> {
  readonly vehicles: ExtractedVehicle[] = [];
  readonly errors: ExtractionError[] = [];
  pagesFetched = 0;
  stopped = false;
  readonly base: URL;

  constructor(readonly ctx: InventoryRunContext<C>) {
    this.base = new URL(ctx.source.baseUrl);
  }

  /** Records an error; `cause` is the fetch error behind it, when there was one (a 429 stops the run). */
  fail(error: ExtractionError, cause?: unknown): void {
    this.errors.push(error);
    if (stopsTheRun(error, cause)) this.stopped = true;
  }

  /** One page, counted against maxPages. Null when the run must not fetch any more; `unread` says what is left. */
  async get(url: string, accept: string, unread: () => string): Promise<Got | null> {
    if (this.stopped) return null;
    if (this.ctx.signal.aborted) {
      this.fail({ code: 'FETCH_FAILED', url, detail: `run cancelled; ${unread()}` });
      this.stopped = true;
      return null;
    }
    if (this.pagesFetched >= this.ctx.config.maxPages) {
      this.fail({ code: 'PAGE_LIMIT', url, detail: `stopped at maxPages ${this.ctx.config.maxPages}: ${unread()}` });
      return null;
    }
    this.pagesFetched++;
    let got: Got;
    try {
      got = { page: await this.ctx.fetchPage(url, { accept }) };
    } catch (cause) {
      got = { error: toExtractionError(cause, url), cause };
    }
    // After every request, answered or failed, so a run of failing pages still shows it is alive.
    await this.ctx.heartbeat();
    return got;
  }

  /** `url` resolved against `against` (default: the base address) when it is http(s) on the source's host; else null. */
  onSource(url: string, against: string = this.base.href): URL | null {
    try {
      const u = new URL(url, against);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.host !== this.base.host) return null;
      u.hash = '';
      return u;
    } catch {
      return null;
    }
  }

  /**
   * Keeps a record that has an identity (a valid VIN, a stock number or a page of its own); one without any is a
   * RECORD_INVALID error instead, since sync could not match it from one run to the next.
   */
  keep(vehicle: NormalizedVehicle, evidence: RawEvidence, at: string, what: string): void {
    const key = sourceKeyOf(vehicle);
    if (key === null) {
      const vin = vehicle.vin.evidence?.rule === undefined ? '' : ` (its VIN is unusable: ${vehicle.vin.evidence.rule})`;
      this.fail({ code: 'RECORD_INVALID', url: at, detail: `${what} has no valid VIN, stock number or vehicle page to identify it${vin}` });
      return;
    }
    this.vehicles.push({ sourceKey: key, vehicle, evidence });
  }

  result(unsupportedReason?: string): ExtractionResult {
    const complete = unsupportedReason === undefined && !this.stopped && this.errors.every((e) => e.code === 'RECORD_INVALID');
    const result: ExtractionResult = { vehicles: this.vehicles, errors: this.errors, pagesFetched: this.pagesFetched, complete };
    if (unsupportedReason !== undefined) result.unsupportedReason = unsupportedReason;
    return result;
  }
}

/**
 * The source's own identity for a record: its VIN, else its stock number, else its own page's path; null when it has
 * none of them.
 */
export function sourceKeyOf(vehicle: NormalizedVehicle): string | null {
  if (vehicle.vin.value !== null) return vehicle.vin.value;
  if (vehicle.stockNumber.value !== null) return `stock:${vehicle.stockNumber.value}`;
  if (vehicle.sourceUrl.value !== null) {
    const u = new URL(vehicle.sourceUrl.value);
    return `url:${u.pathname}${u.search}`;
  }
  return null;
}

/** The evidence snippets of a record, by field. */
export function snippetsOf(vehicle: NormalizedVehicle): RawEvidence['snippets'] {
  const snippets: RawEvidence['snippets'] = {};
  for (const name of VEHICLE_FIELDS) {
    const snippet = vehicle[name].evidence?.snippet;
    if (snippet !== undefined) snippets[name] = snippet;
  }
  return snippets;
}

/** One mapped field normalized by its own rule. `currency` applies to the price. */
export function normalizeMapped(name: MappedField, raw: unknown, where: Where, now: Date, currency?: unknown): Field<unknown> {
  switch (name) {
    case 'vin':
      return normalizeVin(typeof raw === 'number' ? String(raw) : raw, where).field;
    case 'year':
      return normalizeYear(raw, where, now);
    case 'condition':
      return normalizeCondition(raw, where);
    case 'mileage':
      return normalizeMileage(raw, where);
    case 'priceCents':
      return normalizePrice(raw, where, currency).field;
    case 'features':
      return normalizeFeatures(raw, where);
    case 'description':
      return normalizeDescription(typeof raw === 'number' ? String(raw) : raw, where);
    case 'exteriorColor':
    case 'interiorColor':
      return normalizeColor(raw, where);
    case 'availability':
      return normalizeAvailability(raw, where);
    case 'stockNumber':
    case 'make':
    case 'model':
    case 'trim':
      return normalizeText(raw, where);
  }
}

/** A record with every field missing, to fill in. */
export function blankVehicle(observedAt: Date): NormalizedVehicle {
  const vehicle = { observedAt: observedAt.toISOString() } as NormalizedVehicle;
  for (const name of VEHICLE_FIELDS) (vehicle as unknown as Record<string, Field<unknown>>)[name] = missing();
  return vehicle;
}

/** Sets one field of a record (the field maps are checked by name, so the value type follows the normalizer). */
export function setField(vehicle: NormalizedVehicle, name: VehicleFieldName, field: Field<unknown>): void {
  (vehicle as unknown as Record<string, Field<unknown>>)[name] = field;
}

/** A 404 or 410. */
export function absent(cause: unknown): boolean {
  return cause instanceof FetchError && cause.code === 'HTTP_ERROR' && (cause.status === 404 || cause.status === 410);
}

/** The placeholders of a URL template, "{page}" and the like. */
export function placeholdersOf(template: string): string[] {
  return [...template.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!);
}

/** A URL template with each {name} replaced by its value, URL-encoded. */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, name: string) => (name in values ? encodeURIComponent(String(values[name])) : whole));
}
