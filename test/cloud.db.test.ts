import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isUniqueViolation, type Db } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { openTestDb, type TestDb } from './helpers/cloud.js';

// PGlite by default; a fresh real Postgres database when TEST_DATABASE_URL is set (see test/helpers/cloud.ts).
let testDb: TestDb;
let db: Db;

beforeAll(async () => {
  testDb = await openTestDb();
  db = testDb.db;
});

afterAll(async () => {
  await testDb.close();
});

async function expectUniqueViolation(run: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(isUniqueViolation(caught)).toBe(true);
}

describe('migrations', () => {
  it('applies the schema once and is safe to run again', async () => {
    expect(await runMigrations(db)).toEqual(['0001_init', '0002_enrollment', '0010_inventory', '0011_inventory_sync', '0012_listing_plans', '0013_pairing_code_id', '0014_listing_approval', '0015_work_controls', '0016_alert_state', '0017_sign_in_links', '0020_ghl', '0021_pilot_approvals', '0022_vehicle_source', '0023_pilot_policy', '0024_assistant_config', '0025_vehicle_background', '0026_staff_security', '0027_staff_two_factor', '0028_account_cities', '0029_account_control_holds', '0030_facebook_posting', '0031_pilot_warmup_sheet', '0032_facebook_groups', '0033_device_stats', '0034_sign_in_invites', '0035_dealership_assistant_fields', '0036_reply_review', '0037_lead_listed_facts', '0038_inventory_box_collection', '0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(db)).toEqual([]);
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    expect(tables.map((t) => t.table_name)).toEqual(
      expect.arrayContaining(['tenants', 'dealerships', 'devices', 'accounts', 'vehicles', 'listings', 'business_operations', 'jobs', 'job_events', 'leads', 'listing_policies', 'listing_plans']),
    );
    // 0020_ghl adds exactly these GHL tables. The underscore is escaped with '!' (a JS string drops a lone backslash).
    const ghlTables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'ghl!_%' ESCAPE '!' ORDER BY table_name",
    );
    expect(ghlTables.map((t) => t.table_name)).toEqual([
      'ghl_appointments',
      'ghl_attention',
      'ghl_contacts',
      'ghl_credentials',
      'ghl_lead_opportunities',
      'ghl_lead_sync',
      'ghl_location_links',
      'ghl_notify_settings',
      'ghl_operations',
      'ghl_opportunities',
      'ghl_rate_buckets',
      'ghl_salesperson_routes',
      'ghl_staff_contacts',
    ]);
  });

  it('rolls back everything in a failed transaction', async () => {
    await expect(
      db.tx(async (tx) => {
        await tx.query("INSERT INTO tenants (tenant_id, name) VALUES ('ten_rollback', 'x')");
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.one("SELECT 1 FROM tenants WHERE tenant_id = 'ten_rollback'")).toBeUndefined();
  });
});

describe('database-enforced safety rules', () => {
  beforeAll(async () => {
    await db.exec(`
      INSERT INTO tenants VALUES ('ten_a', 'A', now());
      INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_a', 'ten_a', 'A Motors');
      INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem) VALUES ('dev_a', 'ten_a', 'dlr_a', 'box', 'pem');
      INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform)
        VALUES ('acc_a', 'ten_a', 'dlr_a', 'dev_a', 'Sam', 'testmarket');
      INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
        VALUES ('op_1', 'ten_a', 'dlr_a', 'acc_a', 'CREATE_LISTING', 'k1', 't1', '{}', 'h', 'PENDING'),
               ('op_2', 'ten_a', 'dlr_a', 'acc_a', 'CREATE_LISTING', 'k2', 't2', '{}', 'h', 'PENDING');
    `);
  });

  const insertJob = (jobId: string, operationId: string, state: string, targetKey = 't1') =>
    db.query(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state)
       VALUES ($1, 'ten_a', 'dlr_a', 'dev_a', 'acc_a', $2, 'CREATE_LISTING', $4, true, '{}', 'h', $3)`,
      [jobId, operationId, state, targetKey],
    );

  it('refuses a second live job for the same business operation', async () => {
    await insertJob('job_1', 'op_1', 'QUEUED');
    await expectUniqueViolation(() => insertJob('job_2', 'op_1', 'QUEUED'));
  });

  it('allows a fresh job only after the previous one failed', async () => {
    await db.query("UPDATE jobs SET state = 'FAILED' WHERE job_id = 'job_1'");
    await insertJob('job_3', 'op_1', 'QUEUED');
  });

  it('refuses a new job for an operation that already succeeded', async () => {
    await db.query("UPDATE jobs SET state = 'VERIFIED' WHERE job_id = 'job_3'");
    await expectUniqueViolation(() => insertJob('job_4', 'op_1', 'QUEUED'));
  });

  it('allows only one claimed or sending job per account', async () => {
    await insertJob('job_5', 'op_2', 'CLAIMED', 't2');
    await db.query("INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state) VALUES ('op_3', 'ten_a', 'dlr_a', 'acc_a', 'CREATE_LISTING', 'k3', 't3', '{}', 'h', 'PENDING')");
    await expectUniqueViolation(() => insertJob('job_6', 'op_3', 'SENDING', 't3'));
  });
});

describe('upgrading a 0020_ghl database to 0021_pilot_approvals (task pil-3)', () => {
  let old: TestDb;

  beforeAll(async () => {
    // A database as it stood at 0020_ghl: every earlier migration applied and recorded the way runMigrations does.
    old = await openTestDb();
    await old.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === '0020_ghl') + 1)) {
      await old.db.tx(async (tx) => {
        await tx.exec(migration.sql);
        await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      });
    }
    await old.db.exec(`
      INSERT INTO tenants (tenant_id, name) VALUES ('ten_u', 'U');
      INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_u', 'ten_u', 'U Motors');
      INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem) VALUES ('dev_u', 'ten_u', 'dlr_u', 'box', 'pem');
      INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform)
        VALUES ('acc_u', 'ten_u', 'dlr_u', 'dev_u', 'Sam', 'facebook_marketplace');
      INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
        VALUES ('op_u', 'ten_u', 'dlr_u', 'acc_u', 'CREATE_LISTING', 'k', 't', '{}', 'h', 'PENDING');
      INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state)
        VALUES ('job_u', 'ten_u', 'dlr_u', 'dev_u', 'acc_u', 'op_u', 'CREATE_LISTING', 't', true, '{}', 'h', 'QUEUED');
    `);
  });

  afterAll(async () => {
    await old?.close();
  });

  const approval = (id: string, extra = '') =>
    `INSERT INTO pilot_approvals (approval_id, tenant_id, dealership_id, account_id, kind, payload_sha256, approved_by_actor, expires_at${extra ? ', used_job_id, used_at' : ''})
     VALUES ('${id}', 'ten_u', 'dlr_u', 'acc_u', 'CREATE_LISTING', '${'a'.repeat(64)}', 'usr_u', now() + interval '30 minutes'${extra})`;

  it('applies only 0021 to 0026, keeps every existing row, and a second run applies nothing', async () => {
    expect(await runMigrations(old.db)).toEqual(['0021_pilot_approvals', '0022_vehicle_source', '0023_pilot_policy', '0024_assistant_config', '0025_vehicle_background', '0026_staff_security', '0027_staff_two_factor', '0028_account_cities', '0029_account_control_holds', '0030_facebook_posting', '0031_pilot_warmup_sheet', '0032_facebook_groups', '0033_device_stats', '0034_sign_in_invites', '0035_dealership_assistant_fields', '0036_reply_review', '0037_lead_listed_facts', '0038_inventory_box_collection', '0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(old.db)).toEqual([]);
    expect(await old.db.one("SELECT state FROM jobs WHERE job_id = 'job_u'")).toEqual({ state: 'QUEUED' });
    expect(await old.db.query('SELECT * FROM pilot_approvals')).toEqual([]);
  });

  it('stores an approval, lets it cover one job only, and refuses a use time without a job', async () => {
    await old.db.exec(approval('pap_u1'));
    await old.db.exec(approval('pap_u2', ", 'job_u', now()"));
    await expectUniqueViolation(() => old.db.exec(approval('pap_u3', ", 'job_u', now()")));
    await expect(old.db.exec(approval('pap_u4', ", NULL, now()"))).rejects.toThrow(/pilot_approvals_used/);
  });
});

describe('upgrading a 0038 database with vehicles to 0039_vehicle_mileage_nullable', () => {
  let old: TestDb;

  beforeAll(async () => {
    old = await openTestDb();
    await old.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === '0038_inventory_box_collection') + 1)) {
      await old.db.tx(async (tx) => {
        await tx.exec(migration.sql);
        await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      });
    }
    await old.db.exec(`
      INSERT INTO tenants (tenant_id, name) VALUES ('ten_m', 'M');
      INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_m', 'ten_m', 'M Motors');
      INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents)
        VALUES ('veh_m1', 'ten_m', 'dlr_m', 'VINM1', 'M1', 2020, 'Honda', 'Civic', 41250, 1800000),
               ('veh_m2', 'ten_m', 'dlr_m', 'VINM2', 'M2', 2026, 'Honda', 'Prologue', 0, 4800000);
    `);
  });

  afterAll(async () => {
    await old?.close();
  });

  const insert = (id: string, mileage: string, condition: string) =>
    old.db.query(
      `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents, condition)
       VALUES ('${id}', 'ten_m', 'dlr_m', 'VIN${id}', '${id}', 2026, 'Honda', 'Prologue', ${mileage}, 4800000, ${condition})`,
    );

  it('before it, a vehicle without a mileage is refused', async () => {
    await expect(old.db.query("UPDATE vehicles SET mileage = NULL WHERE vehicle_id = 'veh_m1'")).rejects.toThrow();
  });

  it('applies on a database with rows: every mileage is kept (a stored 0 stays 0) and the condition starts empty', async () => {
    expect(await runMigrations(old.db)).toEqual(['0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(old.db)).toEqual([]);
    expect(await old.db.query('SELECT vehicle_id, mileage, condition FROM vehicles ORDER BY vehicle_id')).toEqual([
      { vehicle_id: 'veh_m1', mileage: 41250, condition: null },
      { vehicle_id: 'veh_m2', mileage: 0, condition: null },
    ]);
  });

  it('after it, a mileage may be NULL but not negative, and the condition is NEW, USED, CERTIFIED or empty', async () => {
    await insert('m3', 'NULL', "'NEW'");
    await insert('m4', '12', "'CERTIFIED'");
    await insert('m5', '12', 'NULL');
    expect(await old.db.one("SELECT mileage, condition FROM vehicles WHERE vehicle_id = 'm3'")).toEqual({ mileage: null, condition: 'NEW' });
    await expect(insert('m6', '-1', "'USED'")).rejects.toThrow();
    await expect(insert('m7', '12', "'UNKNOWN'")).rejects.toThrow();
  });
});

describe('upgrading a 0041 database with vehicles to 0042_vehicle_in_transit', () => {
  let old: TestDb;

  beforeAll(async () => {
    old = await openTestDb();
    await old.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === '0041_account_removed') + 1)) {
      await old.db.tx(async (tx) => {
        await tx.exec(migration.sql);
        await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      });
    }
    await old.db.exec(`
      INSERT INTO tenants (tenant_id, name) VALUES ('ten_t', 'T');
      INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_t', 'ten_t', 'T Motors');
      INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents, status)
        VALUES ('veh_t1', 'ten_t', 'dlr_t', 'VINT1', 'T1', 2020, 'Toyota', 'Camry', 41250, 1800000, 'IN_STOCK'),
               ('veh_t2', 'ten_t', 'dlr_t', 'VINT2', 'T2', 2026, 'Toyota', 'Tacoma', NULL, 4282100, 'SOLD');
    `);
  });

  afterAll(async () => {
    await old?.close();
  });

  const insert = (id: string, stock: string, status: string) =>
    old.db.query(
      `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents, status)
       VALUES ('${id}', 'ten_t', 'dlr_t', 'VIN${id}', ${stock}, 2026, 'Toyota', 'RAV4', NULL, 4578800, '${status}')`,
    );

  it('before it, an in-transit status and a vehicle without a stock number are refused', async () => {
    await expect(insert('t3', "'T3'", 'IN_TRANSIT')).rejects.toThrow();
    await expect(insert('t4', 'NULL', 'IN_STOCK')).rejects.toThrow();
  });

  it('applies on a database with rows: every status and stock number is kept, and a second run changes nothing', async () => {
    expect(await runMigrations(old.db)).toEqual(['0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(old.db)).toEqual([]);
    expect(await old.db.query('SELECT vehicle_id, stock_number, status FROM vehicles ORDER BY vehicle_id')).toEqual([
      { vehicle_id: 'veh_t1', stock_number: 'T1', status: 'IN_STOCK' },
      { vehicle_id: 'veh_t2', stock_number: 'T2', status: 'SOLD' },
    ]);
  });

  it('after it, a vehicle may be IN_TRANSIT without a stock number; other statuses are still refused', async () => {
    await insert('t5', 'NULL', 'IN_TRANSIT');
    expect(await old.db.one("SELECT stock_number, status FROM vehicles WHERE vehicle_id = 't5'")).toEqual({ stock_number: null, status: 'IN_TRANSIT' });
    await insert('t6', "'T6'", 'IN_TRANSIT');
    await expect(insert('t7', "'T7'", 'PENDING')).rejects.toThrow(/vehicles_status_check/);
    // The arrival the sync applies: the stock number is filled and the status turns IN_STOCK.
    await old.db.query("UPDATE vehicles SET stock_number = 'T5', status = 'IN_STOCK' WHERE vehicle_id = 't5'");
    expect(await old.db.one("SELECT stock_number, status FROM vehicles WHERE vehicle_id = 't5'")).toEqual({ stock_number: 'T5', status: 'IN_STOCK' });
  });
});

describe('vehicles source columns (0022_vehicle_source)', () => {
  const insert = (id: string, cols: string, vals: string) =>
    db.query(
      `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents${cols})
       VALUES ('${id}', 'ten_src', 'dlr_src', 'VIN${id}', '${id}', 2020, 'Honda', 'Civic', 1, 100${vals})`,
    );

  it('refuses a source_url that is not https or is longer than 2048, and a sha that is not 64 lowercase hex', async () => {
    await db.query("INSERT INTO tenants (tenant_id, name) VALUES ('ten_src', 'S')");
    await db.query("INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_src', 'ten_src', 'S Motors')");
    await insert('s1', ', source_url, store_description_sha256', `, 'https://dealer.example/v/1', '${'a'.repeat(64)}'`);
    await insert('s2', '', '');
    await expect(insert('s3', ', source_url', ", 'http://dealer.example/v/1'")).rejects.toThrow();
    await expect(insert('s4', ', source_url', `, 'https://${'x'.repeat(2041)}'`)).rejects.toThrow();
    await expect(insert('s5', ', store_description_sha256', `, '${'A'.repeat(64)}'`)).rejects.toThrow();
    await expect(db.query("UPDATE vehicles SET store_description_sha256 = 'abc' WHERE vehicle_id = 's2'")).rejects.toThrow();
    await expect(db.query("UPDATE vehicles SET source_url = 'ftp://x' WHERE vehicle_id = 's2'")).rejects.toThrow();
  });
});

describe('vehicles background columns (0025_vehicle_background)', () => {
  const insert = (id: string, scene: string, indexes: string) =>
    db.query(
      `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, stock_number, year, make, model, mileage, price_cents, bg_scene, bg_photo_indexes)
       VALUES ('${id}', 'ten_src', 'dlr_src', 'VIN${id}', '${id}', 2020, 'Honda', 'Civic', 1, 100, ${scene}, ${indexes})`,
    );

  it.each([
    ['one photo', "'[1]'"],
    ['three ascending', "'[1, 3, 10]'"],
    ['eight', "'[1,2,3,4,5,6,7,8]'"],
    ['ten alone', "'[10]'"],
  ])('stores %s with a scene', async (name, indexes) => {
    await insert(`b_ok_${name.replace(/ /g, '_')}`, "'curb'", `${indexes}::jsonb`);
  });

  it.each([
    ['an empty array', "'[]'"],
    ['zero', "'[0]'"],
    ['eleven', "'[11]'"],
    ['a negative', "'[-1]'"],
    ['a fraction', "'[1.5]'"],
    ['1.0', "'[1.0]'"],
    ['a string', `'["1"]'`],
    ['a nested array', "'[[1]]'"],
    ['a duplicate', "'[2, 2]'"],
    ['descending', "'[3, 1]'"],
    ['nine of them', "'[1,2,3,4,5,6,7,8,9]'"],
    ['an object', `'{"a": 1}'`],
    ['a scalar', "'3'"],
  ])('refuses indexes that are %s', async (name, indexes) => {
    await expect(insert(`b_bad_${name.replace(/[ .]/g, '_')}`, "'curb'", `${indexes}::jsonb`)).rejects.toThrow();
  });

  it.each([["'off'"], ["'Curb'"], ["''"], ["'curb street'"], [`'${'a'.repeat(33)}'`]])('refuses the scene %s', async (scene) => {
    await expect(insert(`b_scene_${scene.length}_${scene.charCodeAt(1)}`, scene, "'[1]'::jsonb")).rejects.toThrow();
  });

  it('refuses one without the other and stores neither', async () => {
    await expect(insert('b_half1', "'curb'", 'NULL')).rejects.toThrow(/vehicles_bg_both_or_neither/);
    await expect(insert('b_half2', 'NULL', "'[1]'::jsonb")).rejects.toThrow(/vehicles_bg_both_or_neither/);
    await insert('b_none', 'NULL', 'NULL');
  });
});
