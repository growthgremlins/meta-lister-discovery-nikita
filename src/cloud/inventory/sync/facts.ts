import { canonicalJson, sha256Hex } from '../../../shared/crypto.js';
import { VehicleInputSchema } from '../../services/vehicles.js';
import type { Availability, ExtractedVehicle, NormalizedVehicle, RawEvidence } from '../model.js';
import { cutText, isValidVin, vinCheckOf } from '../normalize/index.js';

/*
 * What one extracted record means for the sync: its identity on the source, whether it is complete enough to be a
 * vehicle (VehicleInputSchema: VIN, stock number, year, make, model, price and mileage), and the per-field values a
 * vehicle already linked to it may be updated from. One exception to "complete": a record the source shows as NEW may
 * lack a mileage (dealership websites list none for new vehicles); it is a vehicle with mileage null, never a made-up
 * number. A second one: a record the source shows in transit (availability IN_TRANSIT, from a source config's value map)
 * may lack a stock number and a mileage; it is a vehicle the sync keeps as IN_TRANSIT, never listed, with both null
 * until the source gives them. Pure functions, no database and no network.
 */

/** One problem with a record or with applying it. `field` is a vehicles column name where there is one. */
export interface RecordIssue {
  code: string;
  field?: string;
  detail?: string;
}

/** The facts of a vehicle row, as the sync writes them. */
export interface VehicleFacts {
  vin: string;
  /** null only for a vehicle the source shows in transit and gives no stock number for yet. */
  stockNumber: string | null;
  year: number;
  make: string;
  model: string;
  trim: string;
  /** null only for a NEW vehicle, or one in transit, whose source lists no mileage. */
  mileage: number | null;
  priceCents: number;
  description: string;
}

/** The condition a vehicle row may carry: what the source itself showed. UNKNOWN and inferred readings are not stored. */
export type StoredCondition = 'NEW' | 'USED' | 'CERTIFIED';

/** Every value the record offers for a vehicles column, or null where the source did not give one. */
export interface ObservedValues {
  vin: string | null;
  stockNumber: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  mileage: number | null;
  priceCents: number | null;
  description: string | null;
}

export interface AssessedRecord {
  /** The sync key, unique per source: a valid VIN, else 'stock:<stock number>', else 'source:<adapter key>'. */
  key: string;
  /** A valid VIN (check digit included), else null. */
  vin: string | null;
  stockNumber: string | null;
  values: ObservedValues;
  /** NEW, USED or CERTIFIED when the source itself showed it (provenance 'observed'), else null. */
  condition: StoredCondition | null;
  /** Complete facts for a new vehicle, or null when the record can only be a candidate (see issues). */
  facts: VehicleFacts | null;
  /** Why the record is not a complete vehicle. Empty exactly when facts is set. */
  issues: RecordIssue[];
  /** Photo addresses in the source's order, at most MAX_SYNC_PHOTOS. */
  photoUrls: string[];
  /** The vehicle's own page as the source gave it, unchecked (the engine decides whether it may be stored), or null. */
  sourceUrl: string | null;
  availability: Availability;
  normalized: NormalizedVehicle;
  evidence: RawEvidence;
  /** sha256 of the normalized record without its observedAt time: equal on two runs when the source did not change. */
  contentHash: string;
  /** sha256 of the ordered photo address list. */
  photosHash: string;
}

/** The most photos a vehicle carries (VehicleInputSchema and the fetcher's per-vehicle image cap). */
export const MAX_SYNC_PHOTOS = 20;
const TRIM_MAX = 60;
const DESCRIPTION_MAX = 5000;

/** vehicles column name for each VehicleFacts field; also the field named in issues and in vehicle_changes. */
export const COLUMN_OF = {
  vin: 'vin',
  stockNumber: 'stock_number',
  year: 'year',
  make: 'make',
  model: 'model',
  trim: 'trim',
  mileage: 'mileage',
  priceCents: 'price_cents',
  description: 'description',
} as const satisfies Record<keyof VehicleFacts, string>;

/** Issue code stem per field: MISSING_PRICE, INVALID_MILEAGE, ... */
const CODE_STEM: Record<keyof VehicleFacts, string> = {
  vin: 'VIN',
  stockNumber: 'STOCK_NUMBER',
  year: 'YEAR',
  make: 'MAKE',
  model: 'MODEL',
  trim: 'TRIM',
  mileage: 'MILEAGE',
  priceCents: 'PRICE',
  description: 'DESCRIPTION',
};

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Adds an issue unless an equal one is already there. */
export function addIssue(issues: RecordIssue[], issue: RecordIssue): void {
  if (!issues.some((i) => i.code === issue.code && i.field === issue.field)) issues.push(issue);
}

export function hashOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function photosHashOf(urls: readonly string[]): string {
  return sha256Hex(JSON.stringify(urls));
}

/** The sync's reading of one extracted record. */
export function assessRecord(record: ExtractedVehicle): AssessedRecord {
  const v = record.vehicle;
  const issues: RecordIssue[] = [];

  const vinText = text(v.vin.value);
  const vin = vinText !== null && isValidVin(vinText) ? vinText : null;
  const vinIssue = vinCheckOf(v.vin).issue;
  if (vin === null) addIssue(issues, { code: vinIssue ?? 'INVALID_VIN', field: 'vin' });

  const trim = text(v.trim.value);
  const description = text(v.description.value);
  const values: ObservedValues = {
    vin,
    stockNumber: text(v.stockNumber.value),
    year: num(v.year.value),
    make: text(v.make.value),
    model: text(v.model.value),
    trim: trim === null ? null : cutText(trim, TRIM_MAX),
    mileage: num(v.mileage.value),
    priceCents: num(v.priceCents.value),
    description: description === null ? null : cutText(description, DESCRIPTION_MAX),
  };

  const seenCondition = v.condition.provenance === 'observed' ? v.condition.value : null;
  const condition: StoredCondition | null = seenCondition === 'NEW' || seenCondition === 'USED' || seenCondition === 'CERTIFIED' ? seenCondition : null;
  // A new vehicle without a mileage is still a vehicle. The 0 below only lets the other fields be checked with the
  // staff schema; it is never stored (facts.mileage is null). Any other record without a mileage stays a candidate.
  const newWithoutMileage = values.mileage === null && condition === 'NEW';
  // A vehicle in transit is not on the lot yet: the website usually gives it no stock number and no odometer reading.
  // The placeholders below only let the other fields be checked; they are never stored (facts keep null).
  const inTransit = v.availability.value === 'IN_TRANSIT';
  const withoutMileage = values.mileage === null && (newWithoutMileage || inTransit);
  const withoutStockNumber = values.stockNumber === null && inTransit;

  const parsed = VehicleInputSchema.safeParse({
    dealershipId: 'checked-by-the-sync',
    vin: vin ?? undefined,
    stockNumber: withoutStockNumber ? 'in-transit' : (values.stockNumber ?? undefined),
    year: values.year ?? undefined,
    make: values.make ?? undefined,
    model: values.model ?? undefined,
    trim: values.trim ?? undefined,
    mileage: withoutMileage ? 0 : (values.mileage ?? undefined),
    priceCents: values.priceCents ?? undefined,
    description: values.description ?? undefined,
    photos: [],
  });
  let facts: VehicleFacts | null = null;
  if (parsed.success) {
    if (vin !== null) {
      const d = parsed.data;
      facts = {
        vin: d.vin,
        stockNumber: withoutStockNumber ? null : d.stockNumber,
        year: d.year,
        make: d.make,
        model: d.model,
        trim: d.trim,
        mileage: withoutMileage ? null : d.mileage,
        priceCents: d.priceCents,
        description: d.description,
      };
    }
  } else {
    for (const zodIssue of parsed.error.issues) {
      const name = zodIssue.path[0];
      if (typeof name !== 'string' || name === 'vin') continue; // the VIN check above already said what is wrong
      if (!(name in CODE_STEM)) {
        addIssue(issues, { code: 'INVALID_FIELD', field: name, detail: zodIssue.message });
        continue;
      }
      const field = name as keyof VehicleFacts;
      const absent = values[field] === null;
      addIssue(issues, {
        code: `${absent ? 'MISSING' : 'INVALID'}_${CODE_STEM[field]}`,
        field: COLUMN_OF[field],
        ...(absent ? {} : { detail: zodIssue.message }),
      });
    }
  }

  const listed = v.photos.value ?? [];
  const photoUrls = [...listed]
    .sort((a, b) => a.position - b.position)
    .map((p) => p.url)
    .filter((url, i, all) => typeof url === 'string' && url !== '' && all.indexOf(url) === i)
    .slice(0, MAX_SYNC_PHOTOS);

  const key = vin ?? (values.stockNumber !== null ? `stock:${values.stockNumber}` : `source:${record.sourceKey}`);
  const { observedAt: _observedAt, ...content } = v;
  return {
    key,
    vin,
    stockNumber: values.stockNumber,
    values,
    condition,
    facts,
    issues: facts === null ? issues : [],
    photoUrls,
    sourceUrl: text(v.sourceUrl?.value),
    availability: v.availability.value ?? 'UNKNOWN',
    normalized: v,
    evidence: record.evidence,
    contentHash: hashOf(content),
    photosHash: photosHashOf(photoUrls),
  };
}

/**
 * Groups records by sync key, keeping the source's order. The primary record of a group is its first complete one
 * (else its first); the others are duplicates of it on the same source.
 */
export function groupByKey(records: readonly AssessedRecord[]): { primary: AssessedRecord; duplicates: AssessedRecord[] }[] {
  const groups = new Map<string, AssessedRecord[]>();
  for (const r of records) {
    const list = groups.get(r.key);
    if (list) list.push(r);
    else groups.set(r.key, [r]);
  }
  return [...groups.values()].map((list) => {
    const primary = list.find((r) => r.facts !== null) ?? list[0]!;
    return { primary, duplicates: list.filter((r) => r !== primary) };
  });
}
