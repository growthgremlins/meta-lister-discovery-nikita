import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isUniqueViolation } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { createDealership, createTenant } from '../src/cloud/services/tenancy.js';
import { buildListingPackage, getPhotoForDevice } from '../src/cloud/services/vehicles.js';
import { addTestVehicle, openTestCloud, type TestCloud } from './helpers/cloud.js';

// Migration 0010_inventory on PGlite (and on real Postgres under test:pg, because the file name starts with cloud.).
let t: TestCloud;
let vehicleId: string;
let otherTenantId: string;
let otherDealershipId: string;

const q = (sql: string, params: unknown[] = []) => t.cloud.db.query(sql, params);

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  return undefined;
}

const insertSource = (id: string, baseUrl: string, extra: { kind?: string; note?: string; minutes?: number; tenantId?: string } = {}) =>
  q(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes)
     VALUES ($1, $2, $3, $4, 'Site', $5, $6, $7, $8)`,
    [id, extra.tenantId ?? t.tenantId, t.dealershipId, extra.kind ?? 'website_structured', baseUrl, extra.note ?? 'GM Pat Lee, email 2026-11-10', t.admin.userId, extra.minutes ?? 360],
  );

const insertRun = (id: string, state = 'RUNNING', sourceId = 'src_a', complete = false) =>
  q(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at)
     VALUES ($1, $2, $3, $4, 'MANUAL', $5, $6, CASE WHEN $5 = 'RUNNING' THEN NULL ELSE now() END)`,
    [id, t.tenantId, t.dealershipId, sourceId, state, complete],
  );

beforeAll(async () => {
  t = await openTestCloud();
  vehicleId = (await addTestVehicle(t))['vehicle_id'];
  const other = await createTenant(t.cloud, 'Other Tenant');
  otherTenantId = other['tenant_id'];
  otherDealershipId = (await createDealership(t.cloud, otherTenantId, 'Other Motors'))['dealership_id'];
  await insertSource('src_a', 'https://dealer-a.example/');
});

afterAll(async () => {
  await t.close();
});

describe('inventory migration 0010', () => {
  it('is registered after 0002 and applies nothing on a second run', async () => {
    expect(MIGRATIONS.map((m) => m.id)).toEqual(['0001_init', '0002_enrollment', '0010_inventory', '0011_inventory_sync', '0012_listing_plans', '0013_pairing_code_id', '0014_listing_approval', '0015_work_controls', '0016_alert_state', '0017_sign_in_links', '0020_ghl', '0021_pilot_approvals', '0022_vehicle_source', '0023_pilot_policy', '0024_assistant_config', '0025_vehicle_background', '0026_staff_security', '0027_staff_two_factor', '0028_account_cities', '0029_account_control_holds', '0030_facebook_posting', '0031_pilot_warmup_sheet', '0032_facebook_groups', '0033_device_stats', '0034_sign_in_invites', '0035_dealership_assistant_fields', '0036_reply_review', '0037_lead_listed_facts', '0038_inventory_box_collection', '0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(t.cloud.db)).toEqual([]);
  });

  it('creates every inventory table with tenant and dealership columns', async () => {
    const rows = await q(
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name IN ('tenant_id', 'dealership_id') AND table_name LIKE ANY (ARRAY['inventory_%', 'vehicle_changes'])`,
    );
    const tables = ['inventory_sources', 'inventory_sync_runs', 'inventory_observations', 'inventory_vehicle_state', 'inventory_candidates', 'vehicle_changes'];
    for (const table of tables) {
      expect(rows.filter((r) => r['table_name'] === table).map((r) => `${r['column_name']}:${r['is_nullable']}`).sort()).toEqual([
        'dealership_id:NO',
        'tenant_id:NO',
      ]);
    }
  });

  it('refuses unknown tenants, unknown kinds, a blank authorization, too short a refresh interval and a duplicate address', async () => {
    expect(String(await caught(() => insertSource('src_x1', 'https://x1.example/', { tenantId: 'ten_nobody' })))).toMatch(/foreign key/);
    expect(String(await caught(() => insertSource('src_x2', 'https://x2.example/', { kind: 'ftp_dump' })))).toMatch(/inventory_sources_kind_check/);
    expect(String(await caught(() => insertSource('src_x3', 'https://x3.example/', { note: '   ' })))).toMatch(/check constraint/);
    expect(String(await caught(() => insertSource('src_x4', 'https://x4.example/', { minutes: 5 })))).toMatch(/check constraint/);
    expect(isUniqueViolation(await caught(() => insertSource('src_x5', 'https://dealer-a.example/')))).toBe(true);
    await insertSource('src_feed', 'https://feeds.example/vauto', { kind: 'feed_vauto' }); // future feed kinds already fit the CHECK
  });

  it('keeps a child row in the same tenant and dealership as its source', async () => {
    const err = await caught(() =>
      q(`INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state) VALUES ('isr_cross', $1, $2, 'src_a', 'MANUAL', 'RUNNING')`, [
        otherTenantId,
        otherDealershipId,
      ]),
    );
    expect(String(err)).toMatch(/foreign key/);
  });

  it('allows one RUNNING run per source, and a new one once it finished', async () => {
    await insertRun('isr_1');
    expect(isUniqueViolation(await caught(() => insertRun('isr_2')))).toBe(true);
    await insertRun('isr_other', 'RUNNING', 'src_feed'); // another source may run at the same time
    await q("UPDATE inventory_sync_runs SET state = 'SUCCEEDED', complete = true, finished_at = now() WHERE run_id = 'isr_1'");
    await insertRun('isr_3');
    expect(String(await caught(() => insertRun('isr_4', 'WAITING')))).toMatch(/check constraint/);
    // complete is the traversal fact alone: a full read with record-level problems (PARTIAL) or a failed
    // reconciliation (FAILED) still read every page.
    await insertRun('isr_5', 'PARTIAL', 'src_a', true);
    await insertRun('isr_6', 'FAILED', 'src_a', true);
    expect(String(await caught(() => q("UPDATE inventory_sync_runs SET finished_at = NULL WHERE run_id = 'isr_1'")))).toMatch(/check constraint/);
  });

  it('stores one observation per source key per run', async () => {
    const insertObs = (id: string, runId: string) =>
      q(
        `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, vin, normalized, raw_evidence, content_hash, observed_at)
         VALUES ($1, $2, $3, 'src_a', $4, 'veh-1', NULL, '{"vin":{"value":null,"provenance":"missing"}}', '{"urls":["https://dealer-a.example/v/1"]}', 'h1', now())`,
        [id, t.tenantId, t.dealershipId, runId],
      );
    await insertObs('iob_1', 'isr_1');
    expect(isUniqueViolation(await caught(() => insertObs('iob_2', 'isr_1')))).toBe(true);
    await insertObs('iob_3', 'isr_3');
    expect(String(await caught(() => insertObs('iob_4', 'isr_other')))).toMatch(/foreign key/); // that run belongs to another source
  });

  it('links a vehicle to one source key and keeps missing bookkeeping consistent', async () => {
    const link = (key: string, state: string, missingSince: string | null, misses: number) =>
      q(
        `INSERT INTO inventory_vehicle_state (vehicle_id, tenant_id, dealership_id, source_id, source_key, state, last_seen_run_id, last_seen_at, missing_since, consecutive_missing_runs, facts_hash, photos_hash)
         VALUES ($1, $2, $3, 'src_a', $4, $5, 'isr_1', now(), $6::timestamptz, $7, 'f', 'p')`,
        [vehicleId, t.tenantId, t.dealershipId, key, state, missingSince, misses],
      );
    expect(String(await caught(() => link('veh-1', 'MISSING', null, 1)))).toMatch(/check constraint/);
    expect(String(await caught(() => link('veh-1', 'PRESENT', null, 2)))).toMatch(/check constraint/);
    await link('veh-1', 'PRESENT', null, 0);
    expect(isUniqueViolation(await caught(() => link('veh-2', 'PRESENT', null, 0)))).toBe(true); // one row per vehicle
    await q("UPDATE inventory_vehicle_state SET state = 'MISSING', missing_since = now(), consecutive_missing_runs = 1 WHERE vehicle_id = $1", [vehicleId]);
    const status = await t.cloud.db.one('SELECT status FROM vehicles WHERE vehicle_id = $1', [vehicleId]);
    expect(status!['status']).toBe('IN_STOCK'); // the vehicles vocabulary is untouched
  });

  it('keeps records that cannot become vehicles as candidates with issue codes', async () => {
    const candidate = (id: string, key: string, issues: string, state = 'OPEN') =>
      q(
        `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, issues, normalized, state)
         VALUES ($1, $2, $3, 'src_a', $4, 'isr_1', $5::jsonb, '{}', $6)`,
        [id, t.tenantId, t.dealershipId, key, issues, state],
      );
    await candidate('icd_1', 'k1', '["MISSING_VIN", "MISSING_PRICE"]');
    expect(isUniqueViolation(await caught(() => candidate('icd_2', 'k1', '["MISSING_VIN"]')))).toBe(true);
    expect(String(await caught(() => candidate('icd_3', 'k3', '[]')))).toMatch(/check constraint/); // an open candidate names its problem
    expect(String(await caught(() => candidate('icd_4', 'k4', '{"code":"MISSING_VIN"}')))).toMatch(/check constraint/);
    expect(String(await caught(() => candidate('icd_5', 'k5', '["MISSING_VIN"]', 'LOST')))).toMatch(/check constraint/);
  });

  it('records field-level vehicle changes', async () => {
    const change = (id: string, kind: string, from: number | null, to: number) =>
      q(
        `INSERT INTO vehicle_changes (change_id, tenant_id, dealership_id, vehicle_id, source_id, run_id, from_version, to_version, kind, changes, reason, actor_type)
         VALUES ($1, $2, $3, $4, 'src_a', 'isr_1', $5, $6, $7, '{"price_cents":[1500000,1450000]}', 'price changed on the website', 'sync')`,
        [id, t.tenantId, t.dealershipId, vehicleId, from, to, kind],
      );
    await change('vch_1', 'UPDATED', 1, 2);
    expect(String(await caught(() => change('vch_2', 'REPAINTED', 1, 2)))).toMatch(/check constraint/);
    expect(String(await caught(() => change('vch_3', 'UPDATED', 3, 2)))).toMatch(/check constraint/);
  });

  it('keeps every reference between inventory rows inside one tenant and dealership', async () => {
    // Tenant B's own source, run, observation and vehicle.
    await q(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id)
       VALUES ('src_b', $1, $2, 'website_structured', 'B site', 'https://dealer-b.example/', 'GM approved in writing', $3)`,
      [otherTenantId, otherDealershipId, t.admin.userId],
    );
    await q(`INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state) VALUES ('isr_b', $1, $2, 'src_b', 'MANUAL', 'RUNNING')`, [
      otherTenantId,
      otherDealershipId,
    ]);
    await q(
      `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, normalized, content_hash, observed_at)
       VALUES ('iob_b', $1, $2, 'src_b', 'isr_b', 'b-1', '{}', 'hb', now())`,
      [otherTenantId, otherDealershipId],
    );
    const otherVehicle = (await addTestVehicle(t, otherDealershipId))['vehicle_id'];

    // A tenant-A vehicle's history cannot name tenant B's source or run, and a run always comes with its source.
    const change = (id: string, sourceId: string | null, runId: string | null) =>
      q(
        `INSERT INTO vehicle_changes (change_id, tenant_id, dealership_id, vehicle_id, source_id, run_id, to_version, kind, actor_type)
         VALUES ($1, $2, $3, $4, $5, $6, 2, 'UPDATED', 'sync')`,
        [id, t.tenantId, t.dealershipId, vehicleId, sourceId, runId],
      );
    expect(String(await caught(() => change('vch_x1', 'src_b', 'isr_b')))).toMatch(/foreign key/);
    expect(String(await caught(() => change('vch_x2', 'src_a', 'isr_b')))).toMatch(/foreign key/);
    expect(String(await caught(() => change('vch_x3', null, 'isr_b')))).toMatch(/check constraint/);
    await change('vch_ok1', 'src_a', 'isr_1');
    await change('vch_ok2', null, null); // a staff edit names no source or run

    // A tenant-A candidate cannot be resolved to tenant B's vehicle or point at tenant B's observation.
    const candidate = (id: string, key: string, observationId: string | null, linkedVehicle: string | null) =>
      q(
        `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, last_observation_id, issues, vehicle_id)
         VALUES ($1, $2, $3, 'src_a', $4, 'isr_1', $5, '["IDENTITY_CONFLICT"]', $6)`,
        [id, t.tenantId, t.dealershipId, key, observationId, linkedVehicle],
      );
    expect(String(await caught(() => candidate('icd_x1', 'x1', null, otherVehicle)))).toMatch(/foreign key/);
    expect(String(await caught(() => candidate('icd_x2', 'x2', 'iob_b', null)))).toMatch(/foreign key/);
    await candidate('icd_ok', 'ok', 'iob_1', vehicleId);
  });
});

describe('retired photos', () => {
  it('lets a replacement take the position of a retired photo and leaves listing packages with current photos only', async () => {
    const vehicle = (await t.cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!;
    const [old] = await q('SELECT * FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY position', [vehicleId]);
    const addPhoto = (id: string, position: number) =>
      q(
        `INSERT INTO vehicle_photos (photo_id, tenant_id, vehicle_id, position, sha256, content_type, bytes, source_url)
         VALUES ($1, $2, $3, $4, 'abc', 'image/png', $5, 'https://dealer-a.example/p/1.png')`,
        [id, t.tenantId, vehicleId, position, Buffer.from([1, 2, 3])],
      );
    expect(isUniqueViolation(await caught(() => addPhoto('pho_new', old!['position'])))).toBe(true); // two current photos in one slot
    await q('UPDATE vehicle_photos SET retired_at = now() WHERE photo_id = $1', [old!['photo_id']]);
    await addPhoto('pho_new', old!['position']);

    const pkg = await buildListingPackage(t.cloud.db, vehicle, 'lst_x');
    expect(pkg.photos.map((p) => p.photo_id)).toEqual(['pho_new']);
    // A job sealed before the replacement can still fetch the photo it names: retired rows are never deleted.
    const device = { kind: 'device' as const, deviceId: 'dev_x', tenantId: t.tenantId, dealershipId: t.dealershipId };
    expect((await getPhotoForDevice(t.cloud, device, old!['photo_id'])).contentType).toBe(old!['content_type']);
  });
});
