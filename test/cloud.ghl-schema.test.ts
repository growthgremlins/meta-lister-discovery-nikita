import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { openTestDb, type TestDb } from './helpers/cloud.js';

// Migration 0020_ghl (task ghl-0-schema) on PGlite, and on real Postgres under test:pg (the file name starts with
// cloud.). Schema only: no GHL server, fake or real, is involved. Every id and value is synthetic.
let testDb: TestDb;
let db: Db;

const GHL_TABLES = [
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
];

const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

/**
 * How a statement ended: 'none' when it succeeded, otherwise '<SQLSTATE> <constraint>' (23503 foreign key, 23505
 * unique, 23514 check). Both drivers, PGlite and pg, report the constraint's name. Every refused statement below breaks
 * exactly one constraint, so the name says which rule refused it.
 */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    return e.code ? `${e.code} ${e.constraint ?? '(no constraint name)'}` : `no code: ${String(err)}`;
  }
  return 'none';
}

// Fixture: tenant A with dealerships A1-A4, tenant B with dealerships B1 and B2. Dealership A1 has two leads (led_a1 and
// led_a1b). Synthetic locations only.
const SQL_FIXTURE = `
  INSERT INTO tenants (tenant_id, name) VALUES ('ten_a', 'Group A'), ('ten_b', 'Group B');
  INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES
    ('dlr_a1', 'ten_a', 'A One Motors'), ('dlr_a2', 'ten_a', 'A Two Motors'), ('dlr_a3', 'ten_a', 'A Three Motors'),
    ('dlr_a4', 'ten_a', 'A Four Motors'), ('dlr_b1', 'ten_b', 'B One Motors'), ('dlr_b2', 'ten_b', 'B Two Motors');
  INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash) VALUES
    ('usr_admin', NULL, 'admin@example.test', 'platform_admin', 'x');
  INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem) VALUES
    ('dev_a1', 'ten_a', 'dlr_a1', 'box', 'pem'), ('dev_a3', 'ten_a', 'dlr_a3', 'box', 'pem'), ('dev_b1', 'ten_b', 'dlr_b1', 'box', 'pem');
  INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform) VALUES
    ('acc_a1', 'ten_a', 'dlr_a1', 'dev_a1', 'Sam', 'testmarket'), ('acc_a3', 'ten_a', 'dlr_a3', 'dev_a3', 'Lee', 'testmarket'),
    ('acc_b1', 'ten_b', 'dlr_b1', 'dev_b1', 'Kim', 'testmarket');
  INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, buyer_handle, first_external_message_id, first_message_body, status) VALUES
    ('led_a1', 'ten_a', 'dlr_a1', 'acc_a1', 'th_1', 'buyer1', 'm1', 'Is it available?', 'NEW'),
    ('led_a1b', 'ten_a', 'dlr_a1', 'acc_a1', 'th_4', 'buyer4', 'm4', 'Is it available?', 'NEW'),
    ('led_a3', 'ten_a', 'dlr_a3', 'acc_a3', 'th_3', 'buyer3', 'm3', 'Is it available?', 'NEW'),
    ('led_b1', 'ten_b', 'dlr_b1', 'acc_b1', 'th_2', 'buyer2', 'm2', 'Is it available?', 'NEW');
`;

const insertLink = (
  id: string,
  v: { tenant?: string; dealership?: string; location?: string; environment?: string; writeMode?: string; state?: string } = {},
) =>
  q(
    `INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, state, write_mode, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'OFF'), 'usr_admin')`,
    [id, v.tenant ?? 'ten_a', v.dealership ?? 'dlr_a1', v.location ?? 'locSyntheticA1', v.environment ?? 'sandbox', v.state ?? 'ACTIVE', v.writeMode ?? null],
  );

const insertOp = (
  id: string,
  v: {
    key?: string; state?: string; scope?: string | null; tenant?: string; dealership?: string; link?: string; location?: string;
    lead?: string | null; environment?: string; kind?: string; appointment?: string; syntheticRef?: string;
  } = {},
) =>
  q(
    `INSERT INTO ghl_operations (ghl_op_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id,
                                 kind, operation_key, dedupe_scope, payload, payload_hash, state, attempt_no, executor_id, sent_lease_until,
                                 appointment_id)
     VALUES ($1, $2, $3, $4, $5, $10,
             CASE WHEN $6::text IS NULL THEN 'SYNTHETIC' ELSE 'LEAD' END, COALESCE($6::text, $13::text), $6::text,
             $11, $7, $8, '{}', 'h', $9,
             CASE WHEN $9 = 'PREPARED' THEN 0 ELSE 1 END,
             CASE WHEN $9 = 'SENT' THEN 'runner_1' END,
             CASE WHEN $9 = 'SENT' THEN now() + interval '90 seconds' END,
             $12)`,
    [id, v.tenant ?? 'ten_a', v.dealership ?? 'dlr_a1', v.link ?? 'gll_a1', v.location ?? 'locSyntheticA1', v.lead === undefined ? 'led_a1' : v.lead, v.key ?? `key_${id}`, v.scope === undefined ? null : v.scope, v.state ?? 'PREPARED', v.environment ?? 'sandbox',
      v.kind ?? 'CONTACT_CREATE', v.appointment ?? null, v.syntheticRef ?? 'syn_verify_1'],
  );

const insertAppointment = (
  id: string,
  v: {
    lead?: string | null; state?: string; requestId?: string; tenant?: string; dealership?: string; link?: string; location?: string;
    environment?: string;
  } = {},
) =>
  q(
    `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id,
                                   ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state, approved_by, approval_ref)
     VALUES ($1, $2, $6, $7, $8, $9,
             CASE WHEN $3::text IS NULL THEN 'SYNTHETIC' ELSE 'LEAD' END, COALESCE($3::text, 'syn_verify_1'), $3::text, 'ctc_1', 'cal_1',
             '2026-11-20T16:00:00Z', '2026-11-20T16:30:00Z', 'America/Chicago', $4, $5, 'operator', 'usr_admin')`,
    [id, v.tenant ?? 'ten_a', v.lead === undefined ? 'led_a1' : v.lead, v.requestId ?? `req_${id}`, v.state ?? 'REQUESTED',
      v.dealership ?? 'dlr_a1', v.link ?? 'gll_a1', v.location ?? 'locSyntheticA1', v.environment ?? 'sandbox'],
  );

beforeAll(async () => {
  testDb = await openTestDb();
  db = testDb.db;
  await runMigrations(db);
  await db.exec(SQL_FIXTURE);
  await insertLink('gll_a1');
  await insertLink('gll_b1', { tenant: 'ten_b', dealership: 'dlr_b1', location: 'locSyntheticB1' });
});

afterAll(async () => {
  await testDb.close();
});

describe('GHL migration 0020', () => {
  it('is registered after every earlier migration (0021_pilot_approvals, 0022_vehicle_source, 0023_pilot_policy, 0024_assistant_config, 0025_vehicle_background, 0026_staff_security, 0027_staff_two_factor, 0028_account_cities, 0029_account_control_holds, 0030_facebook_posting, 0031_pilot_warmup_sheet, 0032_facebook_groups, 0033_device_stats, 0034_sign_in_invites and 0035_dealership_assistant_fields follow it) and a second run applies nothing', async () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('0020_ghl')).toBe(ids.indexOf('0017_sign_in_links') + 1);
    expect(ids.slice(ids.indexOf('0020_ghl') + 1)).toEqual(['0021_pilot_approvals', '0022_vehicle_source', '0023_pilot_policy', '0024_assistant_config', '0025_vehicle_background', '0026_staff_security', '0027_staff_two_factor', '0028_account_cities', '0029_account_control_holds', '0030_facebook_posting', '0031_pilot_warmup_sheet', '0032_facebook_groups', '0033_device_stats', '0034_sign_in_invites', '0035_dealership_assistant_fields', '0036_reply_review', '0037_lead_listed_facts', '0038_inventory_box_collection', '0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(db)).toEqual([]);
  });

  it('creates exactly the GHL tables, each with tenant_id and dealership_id NOT NULL', async () => {
    const tables = await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'ghl\\_%' ORDER BY table_name`);
    expect(tables.map((t) => t['table_name'])).toEqual(GHL_TABLES);
    const cols = await q(
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name LIKE 'ghl\\_%' AND column_name IN ('tenant_id', 'dealership_id')`,
    );
    for (const table of GHL_TABLES) {
      expect(cols.filter((c) => c['table_name'] === table).map((c) => `${c['column_name']}:${c['is_nullable']}`).sort()).toEqual([
        'dealership_id:NO',
        'tenant_id:NO',
      ]);
    }
  });

  it('keeps buyer phone and email only in ghl_lead_sync (the one other phone is the salesperson notification phone, 0048)', async () => {
    const rows = await q(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name LIKE 'ghl\\_%' AND (column_name LIKE '%phone%' OR column_name LIKE '%email%')`,
    );
    const plain = rows.filter((r) => !String(r['column_name']).endsWith('_sha256'))
      .filter((r) => !(r['table_name'] === 'ghl_salesperson_routes' && r['column_name'] === 'notify_phone_e164'));
    expect(plain.map((r) => r['table_name']).every((t) => t === 'ghl_lead_sync')).toBe(true);
    expect(plain.map((r) => r['column_name']).sort()).toEqual(['buyer_email', 'buyer_phone_e164']);
  });
});

describe('ghl_credentials', () => {
  it('has no plaintext token column', async () => {
    const cols = await q(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ghl_credentials'`,
    );
    const byName = new Map(cols.map((c) => [String(c['column_name']), String(c['data_type'])]));
    // The token exists only as AES-256-GCM ciphertext.
    expect(byName.get('token_ciphertext')).toBe('bytea');
    expect(byName.get('token_iv')).toBe('bytea');
    expect(byName.get('token_auth_tag')).toBe('bytea');
    // Any other column whose name suggests a secret is either binary or the short display fingerprint.
    const suspicious = [...byName].filter(([name]) => /token|secret|pit|plain|access|refresh|password|key/.test(name));
    for (const [name, type] of suspicious) {
      if (type === 'bytea' || name === 'token_fingerprint' || name === 'key_id') continue;
      throw new Error(`ghl_credentials.${name} (${type}) could hold a plaintext secret`);
    }
    for (const forbidden of ['token', 'access_token', 'pit', 'private_integration_token', 'plaintext', 'api_key']) {
      expect(byName.has(forbidden)).toBe(false);
    }
  });

  const insertCredential = (
    id: string,
    v: { state?: string; tenant?: string; dealership?: string; link?: string; location?: string; fingerprint?: string; aad?: string } = {},
  ) => {
    const link = v.link ?? 'gll_a1';
    const location = v.location ?? 'locSyntheticA1';
    return q(
      `INSERT INTO ghl_credentials (credential_id, tenant_id, dealership_id, link_id, ghl_location_id, token_ciphertext, token_iv, token_auth_tag,
                                    key_id, aad, token_fingerprint, state, created_by)
       VALUES ($1, $2, $3, $4, $5, '\\x00ff'::bytea, decode(repeat('ab', 12), 'hex'), decode(repeat('cd', 16), 'hex'),
               'kek_test_1', $6, $7, $8, 'usr_admin')`,
      [id, v.tenant ?? 'ten_a', v.dealership ?? 'dlr_a1', link, location, v.aad ?? `ghl-pit|${link}|${location}`, v.fingerprint ?? 'a1b2c3d4e5f6', v.state ?? 'ACTIVE'],
    );
  };
  const revoke = (id: string) =>
    q(
      `UPDATE ghl_credentials SET state = 'REVOKED', revoked_at = now(), token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL
       WHERE credential_id = $1`,
      [id],
    );

  it('holds one live PIT per location and refuses a wrong-tenant pairing', async () => {
    expect(await outcome(() => insertCredential('gcr_1'))).toBe('none');
    expect(await outcome(() => insertCredential('gcr_2'))).toBe('23505 ghl_credentials_one_live_per_location');
    expect(await outcome(() => insertCredential('gcr_3', { state: 'ROTATING' }))).toBe('none');
    // INVALID from here on, so the one-live index cannot fire first: unique indexes are checked before foreign keys.
    expect(await outcome(() => insertCredential('gcr_4', { tenant: 'ten_b', state: 'INVALID' }))).toBe('23503 ghl_credentials_dealership_fk');
    expect(await outcome(() => insertCredential('gcr_5', { link: 'gll_b1', state: 'INVALID' }))).toBe('23503 ghl_credentials_link_fk');
    expect(await outcome(() => insertCredential('gcr_6', { state: 'INVALID', fingerprint: 'not-hex!' }))).toBe('23514 ghl_credentials_token_fingerprint_check');
    // The ciphertext's additional data must name the row's own link and location.
    expect(await outcome(() => insertCredential('gcr_7', { state: 'INVALID', aad: 'ghl-pit|gll_b1|locSyntheticB1' }))).toBe('23514 ghl_credentials_aad_binds_link');
  });

  it('drops the ciphertext when a credential is revoked', async () => {
    expect(await outcome(() => q(`UPDATE ghl_credentials SET state = 'REVOKED', revoked_at = now() WHERE credential_id = 'gcr_3'`))).toBe(
      '23514 ghl_credentials_ciphertext_by_state',
    );
    expect(await outcome(() => revoke('gcr_3'))).toBe('none');
  });

  it('gives a relinked location a live PIT only after the old link’s PIT is revoked', async () => {
    // locSyntheticR was linked to tenant A's dealership A4, then that link was disabled and tenant B's B2 linked it.
    expect(await outcome(() => insertLink('gll_r_old', { dealership: 'dlr_a4', location: 'locSyntheticR' }))).toBe('none');
    expect(await outcome(() => insertCredential('gcr_r_old', { dealership: 'dlr_a4', link: 'gll_r_old', location: 'locSyntheticR' }))).toBe('none');
    expect(await outcome(() => q(`UPDATE ghl_location_links SET state = 'DISABLED', disabled_at = now() WHERE link_id = 'gll_r_old'`))).toBe('none');
    expect(await outcome(() => insertLink('gll_r_new', { tenant: 'ten_b', dealership: 'dlr_b2', location: 'locSyntheticR' }))).toBe('none');
    const newCredential = () =>
      insertCredential('gcr_r_new', { tenant: 'ten_b', dealership: 'dlr_b2', link: 'gll_r_new', location: 'locSyntheticR' });
    // The old link's PIT is still ACTIVE, so the location would have two live tokens.
    expect(await outcome(newCredential)).toBe('23505 ghl_credentials_one_live_per_location');
    expect(await outcome(() => revoke('gcr_r_old'))).toBe('none');
    expect(await outcome(newCredential)).toBe('none');
  });
});

describe('ghl_location_links', () => {
  it('starts read-only with no automatic sync', async () => {
    const row = await db.one(`SELECT write_mode, auto_sync_trigger, appointment_status_on_create FROM ghl_location_links WHERE link_id = 'gll_a1'`);
    expect(row).toEqual({ write_mode: 'OFF', auto_sync_trigger: 'NONE', appointment_status_on_create: 'confirmed' });
  });

  it('refuses a link that pairs tenant A with a dealership of tenant B', async () => {
    // DISABLED so the one-live-link-per-dealership index cannot fire first (dlr_b1 already has gll_b1).
    expect(await outcome(() => insertLink('gll_x', { tenant: 'ten_a', dealership: 'dlr_b1', location: 'locSyntheticX', state: 'DISABLED' }))).toBe(
      '23503 ghl_links_dealership_fk',
    );
  });

  it('refuses TESTMARKET write mode on a production link', async () => {
    const production = { dealership: 'dlr_a2', location: 'locSyntheticP', environment: 'production' };
    expect(await outcome(() => insertLink('gll_p', { ...production, writeMode: 'TESTMARKET' }))).toBe('23514 ghl_links_testmarket_only_sandbox');
    expect(await outcome(() => insertLink('gll_p', { ...production, writeMode: 'SYNTHETIC_ONLY' }))).toBe('none');
    expect(await outcome(() => q(`UPDATE ghl_location_links SET write_mode = 'TESTMARKET' WHERE link_id = 'gll_p'`))).toBe('23514 ghl_links_testmarket_only_sandbox');
    expect(await outcome(() => q(`UPDATE ghl_location_links SET write_mode = 'TESTMARKET' WHERE link_id = 'gll_a1'`))).toBe('none');
  });

  it('refuses a second live link for the same location or the same dealership', async () => {
    // Same location as gll_a1, from dealership A4, whose only link (gll_r_old) is DISABLED.
    expect(await outcome(() => insertLink('gll_dup_loc', { dealership: 'dlr_a4', location: 'locSyntheticA1' }))).toBe('23505 ghl_links_one_per_location');
    // Same dealership as gll_a1, an unused location (also when PAUSED).
    expect(await outcome(() => insertLink('gll_dup_dlr', { location: 'locSyntheticA9', state: 'PAUSED' }))).toBe('23505 ghl_links_one_per_dealership');
    // A DISABLED link does not count.
    expect(await outcome(() => insertLink('gll_old', { location: 'locSyntheticA1', state: 'DISABLED' }))).toBe('none');
  });
});

describe('ghl_operations', () => {
  it('refuses an operation whose dealership, link or lead belongs elsewhere', async () => {
    expect(await outcome(() => insertOp('gop_x1', { tenant: 'ten_b' }))).toBe('23503 ghl_ops_dealership_fk'); // tenant B with dealership A1
    expect(await outcome(() => insertOp('gop_x2', { link: 'gll_b1' }))).toBe('23503 ghl_ops_link_fk'); // dealership A1 with B's link
    expect(await outcome(() => insertOp('gop_x3', { location: 'locSyntheticB1' }))).toBe('23503 ghl_ops_link_fk'); // not its link's location
    expect(await outcome(() => insertOp('gop_x4', { lead: 'led_b1' }))).toBe('23503 ghl_ops_lead_fk'); // B's lead
  });

  it('makes operation_key unique per tenant', async () => {
    expect(await outcome(() => insertOp('gop_1', { key: 'ghl_contact:led_a1' }))).toBe('none');
    expect(await outcome(() => insertOp('gop_2', { key: 'ghl_contact:led_a1' }))).toBe('23505 ghl_ops_one_per_key');
    // The same key in another tenant is a different operation.
    expect(
      await outcome(() => insertOp('gop_3', { key: 'ghl_contact:led_a1', tenant: 'ten_b', dealership: 'dlr_b1', link: 'gll_b1', location: 'locSyntheticB1', lead: 'led_b1' })),
    ).toBe('none');
  });

  it('allows only one SENT operation per dedupe scope', async () => {
    const scope = 'contact:locSyntheticA1:abc';
    expect(await outcome(() => insertOp('gop_s1', { scope, state: 'SENT' }))).toBe('none');
    expect(await outcome(() => insertOp('gop_s2', { scope, state: 'SENT', lead: null }))).toBe('23505 ghl_ops_one_sent_per_scope');
    expect(await outcome(() => insertOp('gop_s3', { scope, state: 'PREPARED', lead: null }))).toBe('none');
    expect(
      await outcome(() => q(`UPDATE ghl_operations SET state = 'SENT', attempt_no = 1, executor_id = 'r2', sent_lease_until = now() WHERE ghl_op_id = 'gop_s3'`)),
    ).toBe('23505 ghl_ops_one_sent_per_scope');
  });

  it('refuses a SENT row without a lease and a finished state without finished_at', async () => {
    expect(await outcome(() => q(`UPDATE ghl_operations SET state = 'SENT', attempt_no = 1 WHERE ghl_op_id = 'gop_1'`))).toBe('23514 ghl_ops_sent_is_leased');
    expect(await outcome(() => q(`UPDATE ghl_operations SET state = 'CONFIRMED' WHERE ghl_op_id = 'gop_1'`))).toBe('23514 ghl_ops_finished_at');
    expect(await outcome(() => q(`UPDATE ghl_operations SET state = 'CONFIRMED', finished_at = now() WHERE ghl_op_id = 'gop_1'`))).toBe('none');
  });
});

describe('ghl_appointments', () => {
  it('allows one open appointment per lead and one row per booking request', async () => {
    expect(await outcome(() => insertAppointment('gap_1', { requestId: 'req_1' }))).toBe('none');
    // A second open appointment for led_a1.
    expect(await outcome(() => insertAppointment('gap_2'))).toBe('23505 ghl_appointments_one_open_per_subject');
    expect(await outcome(() => q(`UPDATE ghl_appointments SET state = 'SLOT_TAKEN' WHERE appointment_id = 'gap_1'`))).toBe('none');
    // The same booking request again.
    expect(await outcome(() => insertAppointment('gap_3', { requestId: 'req_1' }))).toBe('23505 ghl_appointments_one_per_request');
    expect(await outcome(() => insertAppointment('gap_3', { requestId: 'req_3' }))).toBe('none');
  });

  it('refuses BOOKED before a verified and matched read-back', async () => {
    const book = (more: string) =>
      q(`UPDATE ghl_appointments SET state = 'BOOKED', ghl_event_id = 'evt_1'${more} WHERE appointment_id = 'gap_3'`);
    expect(await outcome(() => book(''))).toBe('23514 ghl_appointments_booked_verified');
    expect(await outcome(() => book(`, verified_at = now(), verified_status = 'confirmed'`))).toBe('23514 ghl_appointments_booked_verified');
    expect(await outcome(() => book(`, verified_at = now(), verified_status = 'confirmed', match_basis = 'MARKER'`))).toBe('none');
  });

  it('refuses a wrong-tenant pairing and another dealership’s lead', async () => {
    expect(await outcome(() => insertAppointment('gap_4', { tenant: 'ten_b', lead: null }))).toBe('23503 ghl_appointments_dealership_fk');
    expect(await outcome(() => insertAppointment('gap_5', { lead: 'led_b1' }))).toBe('23503 ghl_appointments_lead_fk');
  });

  it('keeps the verification facts of spec 12.3', async () => {
    const cols = await q(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'ghl_appointments'
         AND column_name IN ('match_basis', 'external_starts_at', 'external_ends_at', 'last_checked_at', 'changed_externally')
       ORDER BY column_name`,
    );
    expect(cols.map((c) => `${c['column_name']}:${c['data_type']}:${c['is_nullable']}`)).toEqual([
      'changed_externally:boolean:NO',
      'external_ends_at:timestamp with time zone:YES',
      'external_starts_at:timestamp with time zone:YES',
      'last_checked_at:timestamp with time zone:YES',
      'match_basis:text:YES',
    ]);
    expect(await db.one(`SELECT changed_externally FROM ghl_appointments WHERE appointment_id = 'gap_1'`)).toEqual({ changed_externally: false });
    expect(await outcome(() => q(`UPDATE ghl_appointments SET match_basis = 'GUESS' WHERE appointment_id = 'gap_1'`))).toBe(
      '23514 ghl_appointments_match_basis_check',
    );
    expect(await outcome(() => q(`UPDATE ghl_appointments SET external_starts_at = now() WHERE appointment_id = 'gap_1'`))).toBe(
      '23514 ghl_appointments_external_times',
    );
    expect(
      await outcome(() =>
        q(`UPDATE ghl_appointments SET external_starts_at = slot_start, external_ends_at = slot_end + interval '15 minutes',
                                       last_checked_at = now(), changed_externally = true
           WHERE appointment_id = 'gap_3'`),
      ),
    ).toBe('none');
    // The re-check reads (V2 and V4) find the BOOKED appointments by start time.
    const recheck = await db.one<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE indexname = 'ghl_appointments_recheck'`);
    expect(recheck?.indexdef).toMatch(/ON (public\.)?ghl_appointments USING btree \(slot_start\) WHERE \(state = 'BOOKED'::text\)$/);
  });

  const close = (id: string, set: string) => q(`UPDATE ghl_appointments SET state = 'CLOSED', ${set} WHERE appointment_id = $1`, [id]);

  it('closes only a verified booking, and only once its slot has ended', async () => {
    // gap_3 is a verified booking (BOOKED, its event read back and matched).
    expect(await outcome(() => close('gap_3', 'closed_at = NULL'))).toBe('23514 ghl_appointments_closed_at');
    expect(await outcome(() => q(`UPDATE ghl_appointments SET closed_at = slot_end WHERE appointment_id = 'gap_3'`))).toBe('23514 ghl_appointments_closed_at');
    expect(await outcome(() => close('gap_3', `closed_at = slot_end - interval '1 second'`))).toBe('23514 ghl_appointments_closed_after_slot');
    // A closed booking keeps its contact.
    expect(await outcome(() => close('gap_3', 'closed_at = slot_end, ghl_contact_id = NULL'))).toBe('23514 ghl_appointments_contact_before_booking');
    // gap_1 ended SLOT_TAKEN: it has no event, or no read-back that matched one, so it cannot close.
    expect(await outcome(() => close('gap_1', 'closed_at = slot_end'))).toBe('23514 ghl_appointments_booked_verified');
    expect(await outcome(() => close('gap_1', `closed_at = slot_end, ghl_event_id = 'evt_x'`))).toBe('23514 ghl_appointments_booked_verified');
    expect(await outcome(() => close('gap_1', `closed_at = slot_end, ghl_event_id = 'evt_x', verified_at = now()`))).toBe(
      '23514 ghl_appointments_booked_verified',
    );
  });

  it('frees the lead for a new appointment once its booking is CLOSED', async () => {
    // gap_3 is led_a1's open (BOOKED) appointment.
    expect(await outcome(() => insertAppointment('gap_6'))).toBe('23505 ghl_appointments_one_open_per_subject');
    // The slot has ended. The outcome GHL reported last (spec 12.2 V4) stays in verified_status.
    expect(await outcome(() => close('gap_3', `closed_at = slot_end, verified_status = 'showed'`))).toBe('none');
    expect(await outcome(() => insertAppointment('gap_6'))).toBe('none');
    // gap_6 is open, so a second open appointment for led_a1 is refused again.
    expect(await outcome(() => insertAppointment('gap_7'))).toBe('23505 ghl_appointments_one_open_per_subject');
    const rows = await q(`SELECT appointment_id, state, verified_status FROM ghl_appointments WHERE subject_ref = 'led_a1' ORDER BY appointment_id`);
    expect(rows).toEqual([
      { appointment_id: 'gap_1', state: 'SLOT_TAKEN', verified_status: null },
      { appointment_id: 'gap_3', state: 'CLOSED', verified_status: 'showed' },
      { appointment_id: 'gap_6', state: 'REQUESTED', verified_status: null },
    ]);
  });

  it('binds an operation to its appointment’s subject', async () => {
    // led_a1b is a second lead of dealership A1, on the same link as led_a1.
    expect(await outcome(() => insertAppointment('gap_b', { lead: 'led_a1b' }))).toBe('none');
    const cancel = (id: string, v: { lead: string | null; syntheticRef?: string }) =>
      insertOp(id, { ...v, kind: 'APPOINTMENT_CANCEL', appointment: 'gap_b' });
    // An operation for lead A that names lead B's appointment.
    expect(await outcome(() => cancel('gop_ap1', { lead: 'led_a1' }))).toBe('23503 ghl_ops_appointment_fk');
    // The same subject_ref, but a synthetic subject.
    expect(await outcome(() => cancel('gop_ap2', { lead: null, syntheticRef: 'led_a1b' }))).toBe('23503 ghl_ops_appointment_fk');
    expect(await outcome(() => cancel('gop_ap3', { lead: 'led_a1b' }))).toBe('none');
    // The appointment's subject cannot change under its operation.
    expect(
      await outcome(() =>
        q(`UPDATE ghl_appointments SET subject_kind = 'SYNTHETIC', subject_ref = 'syn_verify_9', lead_id = NULL WHERE appointment_id = 'gap_b'`),
      ),
    ).toBe('23503 ghl_ops_appointment_fk');
  });
});

describe('the other GHL tables', () => {
  it('refuse rows that pair tenant A with a dealership, link or lead of tenant B', async () => {
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_contacts (contact_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id, ghl_contact_id, match_basis)
           VALUES ('gct_x', 'ten_a', 'dlr_a1', 'gll_a1', 'locSyntheticA1', 'sandbox', 'LEAD', 'led_b1', 'led_b1', 'ctc_x', 'CREATED')`),
      ),
    ).toBe('23503 ghl_contacts_lead_fk');
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment) VALUES ('led_a1', 'gll_b1', 'ten_a', 'dlr_a1', 'locSyntheticB1', 'sandbox')`),
      ),
    ).toBe('23503 ghl_lead_sync_link_fk');
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, summary) VALUES ('gat_x', 'ten_b', 'dlr_a1', 'gll_a1', 'GHL_AUTH_REQUIRED', 'x')`),
      ),
    ).toBe('23503 ghl_attention_dealership_fk');
  });

  it('store only hashes of buyer identity in ghl_contacts and E.164 phones in ghl_lead_sync', async () => {
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_contacts (contact_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id, ghl_contact_id, match_basis, phone_sha256)
           VALUES ('gct_1', 'ten_a', 'dlr_a1', 'gll_a1', 'locSyntheticA1', 'sandbox', 'LEAD', 'led_a1', 'led_a1', 'ctc_1', 'CREATED', '+15555550100')`),
      ),
    ).toBe('23514 ghl_contacts_phone_sha256_check');
    const sync = (columns: string, values: string) =>
      q(`INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment, ${columns})
         VALUES ('led_a1', 'gll_a1', 'ten_a', 'dlr_a1', 'locSyntheticA1', 'sandbox', ${values})`);
    expect(await outcome(() => sync('buyer_phone_e164, contact_facts_by, contact_facts_at', `'555-0100', 'usr_admin', now()`))).toBe(
      '23514 ghl_lead_sync_buyer_phone_e164_check',
    );
    // Buyer facts always come with their provenance.
    expect(await outcome(() => sync('buyer_phone_e164', `'+15555550100'`))).toBe('23514 ghl_lead_sync_facts_provenance');
    expect(await outcome(() => sync('buyer_phone_e164, contact_facts_by, contact_facts_at', `'+15555550100', 'usr_admin', now()`))).toBe('none');
  });

  it('keep one opportunity per contact and pipeline, and link leads only to their own link’s opportunity', async () => {
    const insertOpp = (id: string, oppId: string) =>
      q(
        `INSERT INTO ghl_opportunities (opp_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, ghl_opportunity_id, ghl_contact_id, pipeline_id,
                                        origin, first_subject_kind, first_subject_ref, first_lead_id)
         VALUES ($1, 'ten_a', 'dlr_a1', 'gll_a1', 'locSyntheticA1', 'sandbox', $2, 'ctc_1', 'pip_1', 'CREATED', 'LEAD', 'led_a1', 'led_a1')`,
        [id, oppId],
      );
    expect(await outcome(() => insertOpp('gor_1', 'opp_1'))).toBe('none');
    expect(await outcome(() => insertOpp('gor_2', 'opp_2'))).toBe('23505 ghl_opportunities_one_per_contact_pipeline');
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_lead_opportunities (link_id, lead_id, tenant_id, dealership_id, environment, opp_row_id) VALUES ('gll_a1', 'led_a1', 'ten_a', 'dlr_a1', 'sandbox', 'gor_1')`),
      ),
    ).toBe('none');
    expect(
      await outcome(() =>
        q(`INSERT INTO ghl_lead_opportunities (link_id, lead_id, tenant_id, dealership_id, environment, opp_row_id) VALUES ('gll_b1', 'led_b1', 'ten_b', 'dlr_b1', 'sandbox', 'gor_1')`),
      ),
    ).toBe('23503 ghl_lead_opps_opp_fk');
  });

  it('key rate buckets by location and link, so a relinked location never shares a row across tenants', async () => {
    const insertBucket = (location: string, tenant: string, dealership: string, link: string) =>
      q(
        `INSERT INTO ghl_rate_buckets (ghl_location_id, bucket_key, kind, tenant_id, dealership_id, link_id, limit_max, window_ms)
         VALUES ($1, 'pitday', 'daily', $2, $3, $4, 200000, 86400000)`,
        [location, tenant, dealership, link],
      );
    expect(await outcome(() => insertBucket('locSyntheticA1', 'ten_a', 'dlr_a1', 'gll_a1'))).toBe('none');
    expect(await outcome(() => insertBucket('locSyntheticA1', 'ten_a', 'dlr_a1', 'gll_a1'))).toBe('23505 ghl_rate_buckets_pkey');
    // locSyntheticB1 was linked to tenant A's dealership A2 (now DISABLED) and is now linked to tenant B (gll_b1).
    expect(await outcome(() => insertLink('gll_a2_old', { dealership: 'dlr_a2', location: 'locSyntheticB1', state: 'DISABLED' }))).toBe('none');
    expect(await outcome(() => insertBucket('locSyntheticB1', 'ten_a', 'dlr_a2', 'gll_a2_old'))).toBe('none');
    expect(await outcome(() => insertBucket('locSyntheticB1', 'ten_b', 'dlr_b1', 'gll_b1'))).toBe('none');
    const rows = await q(`SELECT tenant_id, link_id FROM ghl_rate_buckets WHERE ghl_location_id = 'locSyntheticB1' ORDER BY tenant_id`);
    expect(rows).toEqual([{ tenant_id: 'ten_a', link_id: 'gll_a2_old' }, { tenant_id: 'ten_b', link_id: 'gll_b1' }]);
  });
});

describe('the environment wall (safety rule 2)', () => {
  // A production link takes writes only for synthetic subjects, so no lead row of any kind may point at it.
  const prod = { dealership: 'dlr_a3', link: 'gll_prod', location: 'locSyntheticProd' };
  beforeAll(async () => {
    await insertLink('gll_prod', { dealership: 'dlr_a3', location: 'locSyntheticProd', environment: 'production', writeMode: 'SYNTHETIC_ONLY' });
  });

  it('refuses a lead operation on a production link, whatever environment the row claims', async () => {
    expect(await outcome(() => insertOp('gop_p1', { ...prod, lead: 'led_a3', environment: 'production' }))).toBe('23514 ghl_ops_leads_only_sandbox');
    expect(await outcome(() => insertOp('gop_p2', { ...prod, lead: 'led_a3', environment: 'sandbox' }))).toBe('23503 ghl_ops_link_fk');
    expect(await outcome(() => insertOp('gop_p3', { ...prod, lead: null, environment: 'production' }))).toBe('none');
  });

  it('refuses lead appointments, contacts, sync rows and opportunities on a production link', async () => {
    expect(await outcome(() => insertAppointment('gap_p1', { ...prod, lead: 'led_a3', environment: 'production' }))).toBe(
      '23514 ghl_appointments_leads_only_sandbox',
    );
    expect(await outcome(() => insertAppointment('gap_p2', { ...prod, lead: 'led_a3', environment: 'sandbox' }))).toBe('23503 ghl_appointments_link_fk');
    expect(await outcome(() => insertAppointment('gap_p3', { ...prod, lead: null, environment: 'production' }))).toBe('none');
    const contact = (id: string, kind: string, lead: string | null, environment: string) =>
      q(
        `INSERT INTO ghl_contacts (contact_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id, ghl_contact_id, match_basis)
         VALUES ($1, 'ten_a', 'dlr_a3', 'gll_prod', 'locSyntheticProd', $2, $3, COALESCE($4::text, 'syn_verify_1'), $4::text, 'ctc_p', 'CREATED')`,
        [id, environment, kind, lead],
      );
    expect(await outcome(() => contact('gct_p1', 'LEAD', 'led_a3', 'production'))).toBe('23514 ghl_contacts_leads_only_sandbox');
    expect(await outcome(() => contact('gct_p2', 'LEAD', 'led_a3', 'sandbox'))).toBe('23503 ghl_contacts_link_fk');
    expect(await outcome(() => contact('gct_p3', 'SYNTHETIC', null, 'production'))).toBe('none');
    const sync = (environment: string) =>
      q(
        `INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment)
         VALUES ('led_a3', 'gll_prod', 'ten_a', 'dlr_a3', 'locSyntheticProd', $1)`,
        [environment],
      );
    expect(await outcome(() => sync('production'))).toBe('23514 ghl_lead_sync_only_sandbox');
    expect(await outcome(() => sync('sandbox'))).toBe('23503 ghl_lead_sync_link_fk');
    const opp = (id: string, kind: string, lead: string | null) =>
      q(
        `INSERT INTO ghl_opportunities (opp_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, ghl_opportunity_id, ghl_contact_id,
                                        pipeline_id, origin, first_subject_kind, first_subject_ref, first_lead_id)
         VALUES ($1, 'ten_a', 'dlr_a3', 'gll_prod', 'locSyntheticProd', 'production', $1, 'ctc_p', 'pip_p', 'CREATED', $2, COALESCE($3::text, 'syn_verify_1'), $3::text)`,
        [id, kind, lead],
      );
    expect(await outcome(() => opp('gor_p1', 'LEAD', 'led_a3'))).toBe('23514 ghl_opportunities_leads_only_sandbox');
    expect(await outcome(() => opp('gor_p2', 'SYNTHETIC', null))).toBe('none');
    const leadOpp = (environment: string) =>
      q(
        `INSERT INTO ghl_lead_opportunities (link_id, lead_id, tenant_id, dealership_id, environment, opp_row_id)
         VALUES ('gll_prod', 'led_a3', 'ten_a', 'dlr_a3', $1, 'gor_p2')`,
        [environment],
      );
    expect(await outcome(() => leadOpp('production'))).toBe('23514 ghl_lead_opps_only_sandbox');
    expect(await outcome(() => leadOpp('sandbox'))).toBe('23503 ghl_lead_opps_link_fk');
  });

  it('keeps a link’s environment fixed while rows point at it', async () => {
    // Several tables point at each link; which of their link keys Postgres reports first is not fixed.
    const someLinkKey = /^23503 ghl_[a-z_]+_link_fk$/;
    expect(await outcome(() => q(`UPDATE ghl_location_links SET environment = 'sandbox' WHERE link_id = 'gll_prod'`))).toMatch(someLinkKey);
    expect(await outcome(() => q(`UPDATE ghl_location_links SET environment = 'production', write_mode = 'OFF' WHERE link_id = 'gll_a1'`))).toMatch(
      someLinkKey,
    );
  });
});

describe('buyer phone and email outside ghl_lead_sync', () => {
  // ghl_lead_sync is the only table that stores them. Everywhere else a payload names them by reference and hash.
  const phone = '+15555550100';
  const email = 'Buyer.One@example.test';
  const testAddress = 'dreidas-test-run1@example.com'; // RFC 2606 reserves example.com: no buyer has this address
  const hash = 'ab'.repeat(32);
  beforeAll(async () => {
    await insertOp('gop_pii', { lead: null, key: 'pii_probe' }); // a SYNTHETIC subject
    await insertOp('gop_pii_lead', { lead: 'led_a1', key: 'pii_probe_lead' }); // a LEAD subject
  });
  const setOp = (column: string, value: unknown, op = 'gop_pii') =>
    q(`UPDATE ghl_operations SET ${column} = $1 WHERE ghl_op_id = $2`, [typeof value === 'string' ? value : JSON.stringify(value), op]);
  const PAYLOAD = '23514 ghl_ops_payload_no_contact';

  it('refuses them in an operation payload, result, details, failure reason, key or scope, at any depth', async () => {
    expect(await outcome(() => setOp('payload', { phone }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { contact: { emails: [email] } }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { body: `Call me at ${phone} tomorrow` }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { byPhone: { [phone]: true } }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('result', { contact: { id: 'ctc_1', email } }))).toBe('23514 ghl_ops_result_no_contact');
    expect(await outcome(() => setOp('details', { matched: phone }))).toBe('23514 ghl_ops_details_no_contact');
    expect(await outcome(() => setOp('failure_reason', `duplicate contact ${email}`))).toBe('23514 ghl_ops_failure_no_contact');
    expect(await outcome(() => setOp('dedupe_scope', `contact:locSyntheticA1:${phone}`))).toBe('23514 ghl_ops_dedupe_scope_no_contact');
    expect(await outcome(() => setOp('operation_key', `ghl_contact:${email}`))).toBe('23514 ghl_ops_key_no_contact');
  });

  it('accepts a payload that names them by reference and hash', async () => {
    const payload = {
      locationId: 'locSyntheticA1',
      firstName: 'Buyer',
      phone: { ref: 'ghl_lead_sync', sha256: hash },
      email: { ref: 'ghl_lead_sync', sha256: hash },
      startTime: '2026-11-20T10:00:00-06:00',
      endTime: '2026-11-20T16:30:00+05:30',
      title: 'Test drive ML-a1b2c3',
      count: 15555550100,
    };
    expect(await outcome(() => setOp('payload', payload))).toBe('none');
    expect(await outcome(() => setOp('payload', payload, 'gop_pii_lead'))).toBe('none');
    expect(await outcome(() => setOp('dedupe_scope', `contact:locSyntheticA1:${hash}`))).toBe('none');
  });

  it('lets a synthetic subject’s payload carry a reserved example address, but never a phone', async () => {
    // The operator tool's synthetic test contact (ghl-5): a name and at most an address at example.com, .net or .org.
    expect(await outcome(() => setOp('payload', { firstName: 'Dreidas', lastName: 'TEST run1', email: testAddress }))).toBe('none');
    expect(await outcome(() => setOp('payload', { contact: { email: 'QA.Run-2@EXAMPLE.ORG' } }))).toBe('none');
    expect(await outcome(() => setOp('payload', { email: testAddress, phone }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { email: 'buyer@example.test' }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { email: 'buyer@mail.example.com' }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { email: 'test+15555550100@example.com' }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { note: `write to ${testAddress}` }))).toBe(PAYLOAD);
    expect(await outcome(() => setOp('payload', { [testAddress]: true }))).toBe(PAYLOAD);
    // The result, details and texts stay strict, and so does a lead's payload.
    expect(await outcome(() => setOp('result', { email: testAddress }))).toBe('23514 ghl_ops_result_no_contact');
    expect(await outcome(() => setOp('details', { email: testAddress }))).toBe('23514 ghl_ops_details_no_contact');
    expect(await outcome(() => setOp('failure_reason', `duplicate contact ${testAddress}`))).toBe('23514 ghl_ops_failure_no_contact');
    expect(await outcome(() => setOp('payload', { email: testAddress }, 'gop_pii_lead'))).toBe(PAYLOAD);
    // An operation that carries the address cannot become a lead's.
    expect(
      await outcome(() => q(`UPDATE ghl_operations SET subject_kind = 'LEAD', subject_ref = 'led_a1', lead_id = 'led_a1' WHERE ghl_op_id = 'gop_pii'`)),
    ).toBe(PAYLOAD);
  });

  it('refuses them in the details and texts of contacts, appointments, opportunities and attention items', async () => {
    expect(await outcome(() => q(`UPDATE ghl_contacts SET details = $1 WHERE contact_row_id = 'gct_p3'`, [JSON.stringify({ phone })]))).toBe(
      '23514 ghl_contacts_details_no_contact',
    );
    // Strict for synthetic rows too: only an operation payload may carry the reserved example address.
    expect(await outcome(() => q(`UPDATE ghl_appointments SET details = $1 WHERE appointment_id = 'gap_p3'`, [JSON.stringify({ email: testAddress })]))).toBe(
      '23514 ghl_appointments_details_no_contact',
    );
    expect(await outcome(() => q(`UPDATE ghl_opportunities SET details = $1 WHERE opp_row_id = 'gor_p2'`, [JSON.stringify({ phone })]))).toBe(
      '23514 ghl_opportunities_details_no_contact',
    );
    const attention = (id: string, v: { summary?: string; details?: unknown; openKey?: string; resolution?: string }) =>
      q(
        `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, summary, details, open_key, resolution)
         VALUES ($1, 'ten_a', 'dlr_a1', 'gll_a1', 'GHL_OP_UNKNOWN', $2, $3, $4, $5)`,
        [id, v.summary ?? 'No answer for the contact create', JSON.stringify(v.details ?? {}), v.openKey ?? null, v.resolution ?? null],
      );
    expect(await outcome(() => attention('gat_1', { summary: `No answer for ${email}` }))).toBe('23514 ghl_attention_summary_no_contact');
    expect(await outcome(() => attention('gat_2', { details: { phone } }))).toBe('23514 ghl_attention_details_no_contact');
    expect(await outcome(() => attention('gat_3', { openKey: `GHL_OP_UNKNOWN:${phone}` }))).toBe('23514 ghl_attention_open_key_no_contact');
    expect(await outcome(() => attention('gat_4', { resolution: `called ${phone}` }))).toBe('23514 ghl_attention_resolution_no_contact');
    expect(await outcome(() => attention('gat_5', { details: { phone_sha256: hash } }))).toBe('none');
  });
});
