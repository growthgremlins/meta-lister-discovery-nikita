import { appliedOmit } from './photo-duplicates.js';
import { z } from 'zod';
import { sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { BG_SCENE_ID, isBgPhotoIndexes, type ListingPackage } from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { syncRulesOf } from '../inventory/sync/rules.js';
import { sharedPhotoSql, STOCK_PHOTO_SQL } from './stock-photos.js';
import { assertTenantAccess, audit, notFound, parseOr400 } from './util.js';

/** The largest photo the cloud stores, from a staff upload or an inventory sync. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const SOURCE_URL_MAX = 2048;
/** The dealer's own https page: no credentials, no fragment, at most 2048 characters. Never echoes the value. */
export const SourceUrlSchema = z
  .string()
  .max(SOURCE_URL_MAX, 'source_url is too long')
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hash === '';
    } catch {
      return false;
    }
  }, 'source_url must be an https address without credentials or a fragment');
export const DescriptionShaSchema = z.string().regex(/^[0-9a-f]{64}$/, 'store_description_sha256 must be 64 lowercase hex characters');

export const VehicleInputSchema = z.object({
  dealershipId: z.string().min(1),
  vin: z
    .string()
    .transform((v) => v.trim().toUpperCase())
    .pipe(z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/, 'VIN must be 17 characters without I, O or Q')),
  stockNumber: z.string().trim().min(1).max(40),
  year: z.number().int().min(1900).max(2100),
  make: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(60),
  trim: z.string().trim().max(60).default(''),
  mileage: z.number().int().min(0).max(2_000_000),
  priceCents: z.number().int().min(0).refine((c) => c % 100 === 0, 'price must be whole dollars'),
  description: z.string().max(5000).default(''),
  photos: z
    .array(
      z.object({
        contentType: z.string().regex(/^image\//),
        bytes: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'photo bytes required'),
      }),
    )
    .max(20)
    .default([]),
  sourceUrl: SourceUrlSchema.nullable().optional(),
  storeDescriptionSha256: DescriptionShaSchema.nullable().optional(),
});
export type VehicleInput = z.input<typeof VehicleInputSchema>;

export const BgSceneSchema = z
  .string()
  .regex(BG_SCENE_ID, 'bg_scene must be a short lower-case scene id')
  .refine((s) => s !== 'off', "bg_scene must not be 'off' (clear both fields instead)");
export const BgPhotoIndexesSchema = z.custom<number[]>(isBgPhotoIndexes, 'bg_photo_indexes must be 1 to 8 whole numbers from 1 to 10, ascending, no repeats');

/** A plain object, so the inventory sync can reuse single fields (`.shape`); updateVehicle parses with the both-or-neither check below. */
export const VehiclePatchSchema = z.object({
  priceCents: z.number().int().min(0).refine((c) => c % 100 === 0, 'price must be whole dollars').optional(),
  mileage: z.number().int().min(0).max(2_000_000).optional(),
  description: z.string().max(5000).optional(),
  trim: z.string().trim().max(60).optional(),
  status: z.enum(['IN_STOCK', 'SOLD']).optional(),
  /** undefined leaves the column alone; null clears it. */
  sourceUrl: SourceUrlSchema.nullable().optional(),
  storeDescriptionSha256: DescriptionShaSchema.nullable().optional(),
  /** Both or neither: both set, both null (cleared) or both left out. */
  bgScene: BgSceneSchema.nullable().optional(),
  bgPhotoIndexes: BgPhotoIndexesSchema.nullable().optional(),
});
const CheckedVehiclePatchSchema = VehiclePatchSchema.refine(
  (p) => (p.bgScene === undefined) === (p.bgPhotoIndexes === undefined) && (p.bgScene === null) === (p.bgPhotoIndexes === null),
  { path: ['bg_scene'], message: 'bg_scene and bg_photo_indexes are set together or cleared together' },
);
export type VehiclePatch = z.infer<typeof VehiclePatchSchema>;

/**
 * The class (first key) of lockVin's advisory lock, issue #468. A two-key lock never meets a one-key lock (the
 * migrations' 7314001, tenancy.ts's hashtext keys); the other two-key classes are 7314002 (one cloud per database,
 * #459), 7314024 (assistant config) and 7314035 (dealership fields).
 */
export const VIN_LOCK_CLASS = 7314468;

/**
 * Takes the transaction-scoped advisory lock on one VIN at one dealership, held until `tx` commits or rolls back
 * (issue #468, concurrency audit R3). Every path that may create a vehicle takes it before it reads or writes the
 * vehicles of that VIN: the inventory sync before its same-VIN read, and both creates before their INSERT. Without it
 * two syncs of different sources, or a sync and a staff create, could both see no vehicle and both insert one: the
 * only unique key is (dealership_id, vin, stock_number), and FOR UPDATE locks only rows that already exist. Taking it
 * again in the same transaction does not wait. The second key is hashtext(dealership_id ':' upper(trimmed VIN)); two
 * VINs that share a hash only wait for each other. Each transaction takes at most one VIN, so it cannot deadlock on
 * these locks. `tx` must be a transaction: outside one the lock would end with the statement.
 */
export async function lockVin(tx: Db, dealershipId: string, vin: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(${VIN_LOCK_CLASS}, hashtext($1::text || ':' || upper(btrim($2::text))))`, [dealershipId, vin]);
}

export async function createVehicle(cloud: Cloud, staff: StaffPrincipal, raw: VehicleInput): Promise<Row> {
  const input = parseOr400(VehicleInputSchema, raw);
  for (const photo of input.photos) if (photo.bytes.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, 'PHOTO_TOO_LARGE');
  const dealership = await cloud.db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [input.dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  return cloud.db.tx(async (tx) => {
    // A sync that is between its same-VIN read and its create finishes first, and a sync that starts now sees this row.
    await lockVin(tx, dealership['dealership_id'], input.vin);
    const vehicle = await tx.one(
      `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, trim, mileage, price_cents, description,
         source_url, store_description_sha256, source_url_set_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      // An address a person gave is theirs: the inventory sync never replaces it (source_url_set_by 'STAFF').
      [newId('veh'), dealership['tenant_id'], dealership['dealership_id'], input.vin, input.stockNumber, input.year, input.make, input.model, input.trim, input.mileage, input.priceCents, input.description, input.sourceUrl ?? null, input.storeDescriptionSha256 ?? null, input.sourceUrl ? 'STAFF' : null],
    );
    for (const [position, photo] of input.photos.entries()) {
      await tx.query(
        `INSERT INTO vehicle_photos (photo_id, tenant_id, vehicle_id, position, sha256, content_type, bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [newId('pho'), dealership['tenant_id'], vehicle!['vehicle_id'], position, sha256Hex(photo.bytes), photo.contentType, Buffer.from(photo.bytes)],
      );
    }
    await audit(tx, { tenantId: dealership['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'VEHICLE_CREATED', target: vehicle!['vehicle_id'] });
    return vehicle!;
  }).catch(refuseDuplicate);
}

/** One vehicle per VIN and stock number at a dealership (UNIQUE in 0001_init): a duplicate is the caller's mistake, not a crash. */
function refuseDuplicate(err: unknown): never {
  if (isUniqueViolation(err)) throw new HttpError(409, 'VEHICLE_EXISTS');
  throw err;
}

/** Every accepted change bumps the version, so jobs can name exactly which facts they publish. */
export async function updateVehicle(cloud: Cloud, staff: StaffPrincipal, vehicleId: string, raw: VehiclePatch): Promise<Row> {
  const patch = parseOr400(CheckedVehiclePatchSchema, raw);
  return cloud.db.tx(async (tx) => {
    const vehicle = await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [vehicleId]);
    if (!vehicle) throw notFound('NO_SUCH_VEHICLE');
    assertTenantAccess(staff, vehicle['tenant_id']);
    const updated = await tx.one(
      `UPDATE vehicles SET price_cents = COALESCE($2, price_cents), mileage = COALESCE($3, mileage),
         description = COALESCE($4, description), trim = COALESCE($5, trim), status = COALESCE($6, status),
         source_url = CASE WHEN $7::boolean THEN $8 ELSE source_url END,
         -- A person set the address (STAFF: the sync keeps it) or cleared it (NULL: the sync may fill it in again).
         source_url_set_by = CASE WHEN $7::boolean THEN (CASE WHEN $8::text IS NULL THEN NULL ELSE 'STAFF' END) ELSE source_url_set_by END,
         store_description_sha256 = CASE WHEN $9::boolean THEN $10 ELSE store_description_sha256 END,
         bg_scene = CASE WHEN $11::boolean THEN $12 ELSE bg_scene END,
         bg_photo_indexes = CASE WHEN $11::boolean THEN $13::jsonb ELSE bg_photo_indexes END,
         version = version + 1, updated_at = now()
       WHERE vehicle_id = $1 RETURNING *`,
      [
        vehicleId, patch.priceCents ?? null, patch.mileage ?? null, patch.description ?? null, patch.trim ?? null, patch.status ?? null,
        patch.sourceUrl !== undefined, patch.sourceUrl ?? null, patch.storeDescriptionSha256 !== undefined, patch.storeDescriptionSha256 ?? null,
        patch.bgScene !== undefined, patch.bgScene ?? null, patch.bgPhotoIndexes ? JSON.stringify(patch.bgPhotoIndexes) : null,
      ],
    );
    await audit(tx, { tenantId: vehicle['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'VEHICLE_UPDATED', target: vehicleId, data: patch });
    return updated!;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Changes written by the inventory sync (src/cloud/inventory/sync). Unlike updateVehicle, these compare first: the
// version bumps exactly once per accepted change set and never when nothing changed, and every change writes a
// vehicle_changes row with the old and new values and the reason. They run inside the caller's transaction, on a
// vehicle row the caller has locked, and never reach the network (photos arrive already fetched).

/** The principal the inventory sync acts as, in vehicle_changes and audit_events. */
export const SYNC_ACTOR = Object.freeze({ type: 'system', id: 'inventory-sync' } as const);

export type VehicleChangeKind = 'CREATED' | 'UPDATED' | 'MARKED_MISSING' | 'MARKED_GONE' | 'RESTORED' | 'LINKED';

/** Where a synced change came from and why; `reason` is stored in vehicle_changes.reason. */
export interface SyncChangeContext {
  sourceId: string;
  runId: string;
  at: Date;
  reason: string;
}

/** A photo the sync fetched, in its position order. */
export interface SyncedPhoto {
  url: string;
  sha256: string;
  contentType: string;
  bytes: Uint8Array;
}

/** The facts of a vehicle the sync creates (already checked against VehicleInputSchema). */
export interface SyncedVehicleFacts {
  vin: string;
  /** null only for a vehicle the source shows in transit without a stock number yet (status IN_TRANSIT). */
  stockNumber: string | null;
  year: number;
  make: string;
  model: string;
  trim: string;
  /** null only for a NEW vehicle whose source lists no mileage: stored as NULL, never as a made-up number. */
  mileage: number | null;
  priceCents: number;
  description: string;
  /** The condition the source itself showed, or null/absent when it showed none. */
  condition?: SyncedCondition | null;
  /** IN_TRANSIT for a vehicle the source shows in transit (never listed); absent means IN_STOCK. */
  status?: 'IN_STOCK' | 'IN_TRANSIT';
}

/** vehicles.condition: only what an inventory source showed. */
export type SyncedCondition = 'NEW' | 'USED' | 'CERTIFIED';

/** The columns the sync may change on an existing vehicle; identity columns are never changed by the sync. */
export interface SyncedVehiclePatch {
  price_cents?: number;
  mileage?: number;
  trim?: string;
  description?: string;
  status?: 'IN_STOCK' | 'SOLD' | 'IN_TRANSIT';
  /** Only to fill the stock number of a vehicle that had none (one first seen in transit); never to change one. */
  stock_number?: string;
  /** The vehicle's own page, as syncedSourceUrl accepted it. Only set for a row whose address staff did not set. */
  source_url?: string;
}

/**
 * The vehicle page address the sync may store for a record, or null: it must be an https address that SourceUrlSchema
 * accepts (no credentials, no fragment) on the host of the source's own website. Anything else is ignored, never
 * "repaired": an address on another host is not this dealership's page.
 */
export function syncedSourceUrl(observed: string | null | undefined, sourceBaseUrl: string): string | null {
  if (typeof observed !== 'string' || observed === '') return null;
  const checked = SourceUrlSchema.safeParse(observed);
  if (!checked.success) return null;
  try {
    return new URL(checked.data).hostname.toLowerCase() === new URL(sourceBaseUrl).hostname.toLowerCase() ? checked.data : null;
  } catch {
    return null;
  }
}

/**
 * True when the sync must leave the row's source_url alone: a person set it. Rows from before source_url_set_by
 * existed have NULL there; the sync never wrote an address then, so an address on such a row is a person's too.
 */
export function sourceUrlIsStaffs(vehicle: Row): boolean {
  if (vehicle['source_url_set_by'] === 'STAFF') return true;
  return vehicle['source_url_set_by'] !== 'SYNC' && typeof vehicle['source_url'] === 'string' && vehicle['source_url'] !== '';
}

export type FieldChanges = Record<string, [unknown, unknown]>;

async function insertChange(
  tx: Db,
  vehicle: Row,
  kind: VehicleChangeKind,
  fromVersion: number | null,
  toVersion: number,
  changes: FieldChanges,
  ctx: SyncChangeContext,
): Promise<void> {
  await tx.query(
    `INSERT INTO vehicle_changes (change_id, tenant_id, dealership_id, vehicle_id, source_id, run_id, from_version, to_version, kind,
       changes, reason, actor_type, actor_id, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14)`,
    [
      newId('chg'),
      vehicle['tenant_id'],
      vehicle['dealership_id'],
      vehicle['vehicle_id'],
      ctx.sourceId,
      ctx.runId,
      fromVersion,
      toVersion,
      kind,
      JSON.stringify(changes),
      ctx.reason,
      SYNC_ACTOR.type,
      SYNC_ACTOR.id,
      ctx.at,
    ],
  );
}

async function insertPhotos(tx: Db, vehicle: Row, photos: readonly SyncedPhoto[], at: Date): Promise<void> {
  for (const [position, photo] of photos.entries()) {
    await tx.query(
      `INSERT INTO vehicle_photos (photo_id, tenant_id, vehicle_id, position, sha256, content_type, bytes, source_url, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [newId('pho'), vehicle['tenant_id'], vehicle['vehicle_id'], position, photo.sha256, photo.contentType, Buffer.from(photo.bytes), photo.url, at],
    );
  }
}

/** A vehicle first seen on a source: version 1, its photos, and a CREATED change listing every value. */
export async function createSyncedVehicle(
  tx: Db,
  scope: { tenantId: string; dealershipId: string },
  facts: SyncedVehicleFacts,
  photos: readonly SyncedPhoto[],
  ctx: SyncChangeContext,
  /** The vehicle's own page (already checked with syncedSourceUrl), or null when the source gave none that may be stored. */
  sourceUrl: string | null = null,
): Promise<Row> {
  // The sync took it before its same-VIN read (no wait here); any other caller gets it too.
  await lockVin(tx, scope.dealershipId, facts.vin);
  const vehicle = (await tx.one(
    `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, trim, mileage, price_cents, description,
       created_at, updated_at, source_url, source_url_set_by, condition, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $14, $15, $16, $17) RETURNING *`,
    [newId('veh'), scope.tenantId, scope.dealershipId, facts.vin, facts.stockNumber, facts.year, facts.make, facts.model, facts.trim, facts.mileage, facts.priceCents, facts.description, ctx.at, sourceUrl, sourceUrl === null ? null : 'SYNC', facts.condition ?? null, facts.status ?? 'IN_STOCK'],
  ))!;
  await insertPhotos(tx, vehicle, photos, ctx.at);
  const changes: FieldChanges = {
    vin: [null, facts.vin],
    stock_number: [null, facts.stockNumber],
    year: [null, facts.year],
    make: [null, facts.make],
    model: [null, facts.model],
    trim: [null, facts.trim],
    mileage: [null, facts.mileage],
    price_cents: [null, facts.priceCents],
    description: [null, facts.description],
    photos: [null, photos.map((p) => p.sha256)],
    ...(sourceUrl === null ? {} : { source_url: [null, sourceUrl] as [unknown, unknown] }),
    ...(facts.condition ? { condition: [null, facts.condition] as [unknown, unknown] } : {}),
    ...(facts.status === 'IN_TRANSIT' ? { status: [null, 'IN_TRANSIT'] as [unknown, unknown] } : {}),
  };
  await insertChange(tx, vehicle, 'CREATED', null, 1, changes, ctx);
  await audit(tx, {
    tenantId: scope.tenantId,
    actorType: SYNC_ACTOR.type,
    actorId: SYNC_ACTOR.id,
    action: 'VEHICLE_CREATED',
    target: vehicle['vehicle_id'],
    data: { sourceId: ctx.sourceId, runId: ctx.runId },
  });
  return vehicle;
}

/**
 * Stores the condition the source showed for a vehicle it already tracks. A record that shows none changes nothing.
 * The version is not bumped and no change row is written: the condition is not part of what a listing publishes, and
 * bumping would ask for an update of every live listing on the first run after the column was added.
 */
export async function recordSyncedCondition(tx: Db, vehicleId: string, condition: SyncedCondition | null): Promise<void> {
  if (condition === null) return;
  await tx.query('UPDATE vehicles SET condition = $2 WHERE vehicle_id = $1 AND condition IS DISTINCT FROM $2', [vehicleId, condition]);
}

/** The current (not retired) photos of a vehicle, in position order. */
export async function currentPhotos(db: Db, vehicleId: string): Promise<Row[]> {
  return db.query('SELECT photo_id, position, sha256, source_url FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position', [vehicleId]);
}

/**
 * Stores the first photos of a vehicle that has no current photo (the caller has locked the vehicle). This completes
 * the vehicle's import, it is not a change to it: the version is not bumped and no change row is written, whether the
 * photos arrive in the run that created the vehicle or in a later one. An audit event records it. Returns false, and
 * stores nothing, when the vehicle already has a current photo: replacing photos is applySyncedVehicleChanges' job.
 */
export async function storeFirstSyncedPhotos(tx: Db, vehicle: Row, photos: readonly SyncedPhoto[], ctx: SyncChangeContext): Promise<boolean> {
  if (photos.length === 0 || (await currentPhotos(tx, vehicle['vehicle_id'])).length > 0) return false;
  await insertPhotos(tx, vehicle, photos, ctx.at);
  await audit(tx, {
    tenantId: vehicle['tenant_id'],
    actorType: SYNC_ACTOR.type,
    actorId: SYNC_ACTOR.id,
    action: 'VEHICLE_FIRST_PHOTOS_STORED',
    target: vehicle['vehicle_id'],
    data: { sourceId: ctx.sourceId, runId: ctx.runId, photos: photos.length },
  });
  return true;
}

/** True when staff recorded a sale of the vehicle that is not undone (vehicle_sales, task sold-1). */
export async function activeSaleOf(db: Db, vehicleId: string): Promise<boolean> {
  return (await db.one('SELECT 1 FROM vehicle_sales WHERE vehicle_id = $1 AND undone_at IS NULL', [vehicleId])) !== undefined;
}

/**
 * Applies what the sync observed to a vehicle the caller has locked (SELECT ... FOR UPDATE). Compares first: when no
 * column and no photo differs it writes nothing and returns null (the same photos under new addresses only refresh
 * their source_url). Otherwise it bumps the version once, retires every current photo and inserts the new list when
 * the photos differ (by sha256, in order), and writes one change row with the old and new values.
 */
export async function applySyncedVehicleChanges(
  tx: Db,
  vehicle: Row,
  patch: SyncedVehiclePatch,
  photos: readonly SyncedPhoto[] | undefined,
  kind: Exclude<VehicleChangeKind, 'CREATED' | 'LINKED' | 'MARKED_MISSING'>,
  ctx: SyncChangeContext,
): Promise<{ vehicle: Row; changes: FieldChanges } | null> {
  // sold-1 (D56): a vehicle staff marked sold stays SOLD while the website still shows it; the sync's other facts
  // (price, photos, ...) still apply, and the run stays complete. Undo of the sale (same day) restores it.
  if (patch.status !== undefined && patch.status !== 'SOLD' && vehicle['status'] === 'SOLD' && (await activeSaleOf(tx, vehicle['vehicle_id']))) {
    const { status: _kept, ...rest } = patch;
    patch = rest;
  }
  const changes: FieldChanges = {};
  for (const [column, value] of Object.entries(patch) as [keyof SyncedVehiclePatch, unknown][]) {
    if (value !== undefined && value !== vehicle[column]) changes[column] = [vehicle[column], value];
  }
  const stored = await currentPhotos(tx, vehicle['vehicle_id']);
  const storedShas = stored.map((p) => p['sha256'] as string);
  const photosChanged = photos !== undefined && (photos.length !== stored.length || photos.some((p, i) => p.sha256 !== storedShas[i]));
  if (photos !== undefined && !photosChanged) {
    for (const [i, row] of stored.entries()) {
      if (row['source_url'] !== photos[i]!.url) await tx.query('UPDATE vehicle_photos SET source_url = $2 WHERE photo_id = $1', [row['photo_id'], photos[i]!.url]);
    }
  }
  if (photosChanged) changes['photos'] = [storedShas, photos.map((p) => p.sha256)];
  const columns = Object.keys(changes);
  if (columns.length === 0) return null;

  const updated = (await tx.one(
    `UPDATE vehicles SET price_cents = COALESCE($2, price_cents), mileage = COALESCE($3, mileage), trim = COALESCE($4, trim),
       description = COALESCE($5, description), status = COALESCE($6, status), version = version + 1, updated_at = $7,
       source_url = COALESCE($8, source_url), source_url_set_by = CASE WHEN $8::text IS NULL THEN source_url_set_by ELSE 'SYNC' END,
       stock_number = COALESCE(stock_number, $9)
     WHERE vehicle_id = $1 RETURNING *`,
    [
      vehicle['vehicle_id'],
      'price_cents' in changes ? patch.price_cents : null,
      'mileage' in changes ? patch.mileage : null,
      'trim' in changes ? patch.trim : null,
      'description' in changes ? patch.description : null,
      'status' in changes ? patch.status : null,
      ctx.at,
      'source_url' in changes ? patch.source_url : null,
      'stock_number' in changes ? patch.stock_number : null,
    ],
  ))!;
  if (photosChanged) {
    await tx.query('UPDATE vehicle_photos SET retired_at = $2 WHERE vehicle_id = $1 AND retired_at IS NULL', [vehicle['vehicle_id'], ctx.at]);
    await insertPhotos(tx, updated, photos, ctx.at);
  }
  await insertChange(tx, updated, kind, vehicle['version'], updated['version'], changes, { ...ctx, reason: `${ctx.reason} (changed: ${columns.join(', ')})` });
  await audit(tx, {
    tenantId: vehicle['tenant_id'],
    actorType: SYNC_ACTOR.type,
    actorId: SYNC_ACTOR.id,
    action: 'VEHICLE_UPDATED',
    target: vehicle['vehicle_id'],
    data: { sourceId: ctx.sourceId, runId: ctx.runId, kind, changed: columns },
  });
  return { vehicle: updated, changes };
}

/** A change row that does not touch the vehicle's facts (LINKED, MARKED_MISSING, RESTORED from MISSING): no bump. */
export async function recordVehicleChange(
  tx: Db,
  vehicle: Row,
  kind: Extract<VehicleChangeKind, 'LINKED' | 'MARKED_MISSING' | 'RESTORED'>,
  changes: FieldChanges,
  ctx: SyncChangeContext,
): Promise<void> {
  await insertChange(tx, vehicle, kind, vehicle['version'], vehicle['version'], changes, ctx);
}

export function listingTitle(v: Row): string {
  return [v['year'], v['make'], v['model'], v['trim']].filter((part) => part !== '' && part !== null && part !== undefined).join(' ');
}

/** Why a new vehicle without a mileage is not listed while its source's rule is off (plans page, refused requests). */
export const NEW_WITHOUT_MILEAGE_HOLD =
  "New vehicle: the website lists no mileage. Turn on 'list new vehicles without mileage' for this source, or enter the mileage.";

/**
 * Whether a vehicle stored without a mileage may be listed: only a NEW vehicle (as its inventory source showed it)
 * whose source has the rule listNewWithoutMileage on. `syncRules` is that source's stored rules, or null/undefined
 * for a vehicle no source tracks.
 */
export function mayListWithoutMileage(vehicle: Row, syncRules: unknown): boolean {
  return vehicle['condition'] === 'NEW' && syncRules !== null && syncRules !== undefined && syncRulesOf(syncRules).listNewWithoutMileage;
}

function withThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Builds the sealed package from the vehicle's current version. Only dealer-supplied facts, nothing invented.
 * Retired photos (replaced by an inventory sync) are left out; getPhotoForDevice still serves them to older jobs.
 */
/** The stored jsonb (parsed by the driver, or text on a driver that does not parse it), re-checked before it is sealed. */
function bgPhotoIndexes(stored: unknown): number[] {
  const value: unknown = typeof stored === 'string' ? JSON.parse(stored) : stored;
  if (!isBgPhotoIndexes(value)) throw new Error('vehicles.bg_photo_indexes holds an invalid value');
  return [...value];
}

export async function buildListingPackage(db: Db, vehicle: Row, listingId: string): Promise<ListingPackage> {
  const photos = await db.query(
    'SELECT photo_id, sha256, content_type FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position',
    [vehicle['vehicle_id']],
  );
  // A vehicle stored without a mileage is packaged only as a NEW vehicle whose source rule allows it: the package
  // (whose mileage the posting form needs as a number) then says 0 and the description does not invent a line. Every
  // other request for it is refused here, whoever asks, so a 0 never stands in for a mileage nobody gave.
  const mileage: number | null = typeof vehicle['mileage'] === 'number' ? vehicle['mileage'] : null;
  if (mileage === null) {
    const source = await db.one(
      'SELECT src.sync_rules FROM inventory_vehicle_state s JOIN inventory_sources src ON src.source_id = s.source_id WHERE s.vehicle_id = $1',
      [vehicle['vehicle_id']],
    );
    if (!mayListWithoutMileage(vehicle, source?.['sync_rules'])) {
      throw new HttpError(409, 'MILEAGE_MISSING', vehicle['condition'] === 'NEW' ? NEW_WITHOUT_MILEAGE_HOLD : 'The mileage is missing.');
    }
  }
  const applied = vehicle['bg_scene'] ? appliedOmit(bgPhotoIndexes(vehicle['bg_photo_indexes']), vehicle['omit_photo_indexes']) : { bg: [], omit: [] };
  const facts = [...(mileage === null ? [] : [`Mileage: ${withThousands(mileage)}`]), `VIN: ${vehicle['vin']}`, `Stock #: ${vehicle['stock_number']}`];
  return {
    listing_id: listingId,
    vehicle_id: vehicle['vehicle_id'],
    vehicle_version: vehicle['version'],
    vin: vehicle['vin'],
    stock_number: vehicle['stock_number'],
    year: vehicle['year'],
    make: vehicle['make'],
    model: vehicle['model'],
    trim: vehicle['trim'] ?? '',
    mileage: mileage ?? 0,
    price_usd: Math.round(vehicle['price_cents'] / 100),
    title: listingTitle(vehicle),
    description: [vehicle['description'], facts.join('\n')].filter(Boolean).join('\n\n'),
    photos: photos.map((p) => ({ photo_id: p['photo_id'], sha256: p['sha256'], content_type: p['content_type'] })),
    // Keys are left out while the column is NULL, so a package without them keeps its exact bytes and payload hash.
    ...(vehicle['source_url'] ? { source_url: vehicle['source_url'] as string } : {}),
    ...(vehicle['store_description_sha256'] ? { expected_description_sha256: vehicle['store_description_sha256'] as string } : {}),
    ...(vehicle['bg_scene'] ? { bg_scene: vehicle['bg_scene'] as string, bg_photo_indexes: applied.bg } : {}),
    // D67: a photo that shows the same shot as another is left out. The key is absent when nothing is left out.
    ...(vehicle['bg_scene'] && applied.omit.length > 0 ? { omit_photo_indexes: applied.omit } : {}),
  };
}

/** With the default background photo 2 is left out only of a car that still has a few photos without it. */
const DEFAULT_OMIT_MIN_PHOTOS = 4;

/**
 * The vehicle a new listing is built from, with the dealership's photo rules (listing_policies) applied (#374). Nothing is
 * stored on the vehicle.
 * - default_background: a vehicle without a background setting of its own gets this one on its cover photo. Its first two
 *   photos were not compared (photo-duplicates.ts), and at this kind of dealership the second is mostly the same shot (159
 *   of 244 used cars at Pilot Dealer, 2026-12-09), so it is left out: D67, a listing does not show the same shot twice.
 * - leave_out_shared_photos: the dealership's ad (sharedPhotoSql) is left out; the planner holds a car with nothing else
 *   (ONLY_SHARED_PHOTOS, #409). The box leaves photos out in the Store's picker, which opens only with a background, so
 *   a car without one keeps every photo.
 */
export async function withPolicyPhotos(db: Db, vehicle: Row): Promise<Row> {
  const policy = await db.one<{ default_background: string; leave_out_shared_photos: boolean }>(
    'SELECT default_background, leave_out_shared_photos FROM listing_policies WHERE dealership_id = $1',
    [vehicle['dealership_id']],
  );
  if (!policy) return vehicle;
  const own = Boolean(vehicle['bg_scene']);
  if (!own && policy.default_background === 'NONE') return vehicle;
  if (own && !policy.leave_out_shared_photos) return vehicle;
  // Numbered as the Store's picker numbers them: it shows only the dealership's own photos, not the maker's pictures.
  const photos = await db.query<{ shared: boolean }>(
    `SELECT ${sharedPhotoSql('$2')} AS shared
     FROM vehicle_photos p WHERE p.vehicle_id = $1 AND p.retired_at IS NULL AND ${STOCK_PHOTO_SQL} IS NOT TRUE ORDER BY p.position LIMIT 20`,
    [vehicle['vehicle_id'], vehicle['dealership_id']],
  );
  const shared = policy.leave_out_shared_photos ? photos.flatMap((p, i) => (p.shared ? [i + 1] : [])) : [];
  const cover = photos.findIndex((_, i) => !shared.includes(i + 1)) + 1;
  // Every picture is shared (or there is none): nothing of it can be left out.
  if (cover === 0) return own ? vehicle : { ...vehicle, bg_scene: policy.default_background, bg_photo_indexes: [1], omit_photo_indexes: null };
  const bg: number[] = own ? bgPhotoIndexes(vehicle['bg_photo_indexes']) : [cover];
  const stored: number[] = own ? (Array.isArray(vehicle['omit_photo_indexes']) ? vehicle['omit_photo_indexes'] : []) : cover === 1 && photos.length >= DEFAULT_OMIT_MIN_PHOTOS ? [2] : [];
  const omit = [...new Set([...shared, ...stored])].slice(0, 4).sort((x, y) => x - y);
  return {
    ...vehicle,
    bg_scene: own ? vehicle['bg_scene'] : policy.default_background,
    // An ad as the cover: the first photo of the car itself takes its place and the background.
    bg_photo_indexes: bg.every((n) => omit.includes(n)) ? [photos.findIndex((_, i) => !omit.includes(i + 1)) + 1] : bg,
    omit_photo_indexes: omit.length > 0 ? omit : null,
  };
}

export async function getPhotoForDevice(cloud: Cloud, device: DevicePrincipal, photoId: string): Promise<{ contentType: string; bytes: Buffer }> {
  const photo = await cloud.db.one(
    `SELECT p.content_type, p.bytes FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
     WHERE p.photo_id = $1 AND v.tenant_id = $2 AND v.dealership_id = $3`,
    [photoId, device.tenantId, device.dealershipId],
  );
  if (!photo) throw notFound('NO_SUCH_PHOTO');
  return { contentType: photo['content_type'], bytes: Buffer.from(photo['bytes']) };
}

export async function listVehicles(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    'SELECT * FROM vehicles WHERE ($1::text IS NULL OR tenant_id = $1) ORDER BY created_at',
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
}
