import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { salespersonRouteFor } from '../src/cloud/ghl/routes.js';
import { openTestDb, type TestDb } from './helpers/cloud.js';

// Migration 0048_ghl_salesperson_routes (issue #362) on PGlite, and on real Postgres under test:pg. The database is
// migrated up to 0047, a link gets the old details.calendars_by_account mapping, and then 0048 runs: it must move each
// well-formed entry into the new table and drop the old key. Every id and value is synthetic.
let testDb: TestDb;
let db: Db;

const MIGRATION = '0048_ghl_salesperson_routes';

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    return e.code ? `${e.code} ${e.constraint ?? '(no constraint name)'}` : `no code: ${String(err)}`;
  }
  return 'none';
}

const FIXTURE = `
  INSERT INTO tenants (tenant_id, name) VALUES ('ten_a', 'Group A'), ('ten_b', 'Group B');
  INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES
    ('dlr_a1', 'ten_a', 'A One Motors'), ('dlr_a2', 'ten_a', 'A Two Motors'), ('dlr_b1', 'ten_b', 'B One Motors');
  INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash) VALUES ('usr_admin', NULL, 'admin@example.test', 'platform_admin', 'x');
  INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem) VALUES
    ('dev_a1', 'ten_a', 'dlr_a1', 'box', 'pem'), ('dev_a2', 'ten_a', 'dlr_a2', 'box', 'pem'), ('dev_b1', 'ten_b', 'dlr_b1', 'box', 'pem');
  INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform) VALUES
    ('acc_a1', 'ten_a', 'dlr_a1', 'dev_a1', 'Founder B', 'facebook_marketplace'),
    ('acc_a1b', 'ten_a', 'dlr_a1', 'dev_a1', 'Sam', 'facebook_marketplace'),
    ('acc_a1c', 'ten_a', 'dlr_a1', 'dev_a1', 'Lee', 'facebook_marketplace'),
    ('acc_a2', 'ten_a', 'dlr_a2', 'dev_a2', 'Pat', 'facebook_marketplace'),
    ('acc_b1', 'ten_b', 'dlr_b1', 'dev_b1', 'Kim', 'facebook_marketplace');
  INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, created_by, calendar_id, details) VALUES
    ('gll_a1', 'ten_a', 'dlr_a1', 'locSyntheticA1', 'production', 'usr_admin', 'calLink01',
     '{"booking": {"slot_duration_min": 60}, "calendars_by_account": {
        "acc_a1": {"calendar_id": "calFounderB01", "user_id": "usrFounderB01"},
        "acc_a1b": {"calendar_id": "calSam01"},
        "acc_a1c": {"calendar_id": "bad id/../x"},
        "acc_a2": {"calendar_id": "calOtherDealer"},
        "acc_gone": {"calendar_id": "calGone01"}}}'),
    ('gll_b1', 'ten_b', 'dlr_b1', 'locSyntheticB1', 'production', 'usr_admin', NULL, '{}');
`;

const insertRoute = (v: { id: string; link?: string; account?: string; dealership?: string; tenant?: string; phone?: string | null; consent?: string | null; minutes?: number; user?: string | null }) =>
  db.query(
    `INSERT INTO ghl_salesperson_routes (route_id, tenant_id, dealership_id, link_id, account_id, salesperson_name, ghl_user_id, calendar_id,
       appointment_minutes, notify_phone_e164, notify_consent_at)
     VALUES ($1, $2, $3, $4, $5, 'Someone', $6, 'calX01', COALESCE($7::integer, 30), $8, $9::timestamptz)`,
    [v.id, v.tenant ?? 'ten_b', v.dealership ?? 'dlr_b1', v.link ?? 'gll_b1', v.account ?? 'acc_b1', v.user === undefined ? 'usrKim01' : v.user,
      v.minutes ?? null, v.phone ?? null, v.consent ?? null],
  );

beforeAll(async () => {
  testDb = await openTestDb();
  db = testDb.db;
  // Migrate up to (not including) 0048, as an existing pilot cloud is today.
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  for (const m of MIGRATIONS) {
    if (m.id === MIGRATION) break;
    await db.tx(async (tx) => {
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
  }
  await db.exec(FIXTURE);
  await runMigrations(db);
});

afterAll(async () => {
  await testDb.close();
});

describe('GHL migration 0048: salesperson routes', () => {
  it('is registered once, after 0046 and before 0049 (which reads the routes), and a second run applies nothing', async () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.filter((id) => id === MIGRATION)).toHaveLength(1);
    expect(ids.indexOf(MIGRATION)).toBeGreaterThan(ids.indexOf('0046_vehicle_omit_photos'));
    expect(ids.indexOf(MIGRATION)).toBeLessThan(ids.indexOf('0049_ghl_after_booking'));
    expect(await runMigrations(db)).toEqual([]);
  });

  it('moves each well-formed calendars_by_account entry of the link into a route, with a 30-minute default', async () => {
    const rows = await db.query<Record<string, unknown>>(
      'SELECT tenant_id, dealership_id, link_id, account_id, salesperson_name, ghl_user_id, calendar_id, appointment_minutes, notify_phone_e164, notify_consent_at, enabled FROM ghl_salesperson_routes ORDER BY account_id',
    );
    expect(rows).toEqual([
      { tenant_id: 'ten_a', dealership_id: 'dlr_a1', link_id: 'gll_a1', account_id: 'acc_a1', salesperson_name: 'Founder B', ghl_user_id: 'usrFounderB01',
        calendar_id: 'calFounderB01', appointment_minutes: 30, notify_phone_e164: null, notify_consent_at: null, enabled: true },
      { tenant_id: 'ten_a', dealership_id: 'dlr_a1', link_id: 'gll_a1', account_id: 'acc_a1b', salesperson_name: 'Sam', ghl_user_id: null,
        calendar_id: 'calSam01', appointment_minutes: 30, notify_phone_e164: null, notify_consent_at: null, enabled: true },
    ]);
    // The malformed entry, another dealership's account and an unknown account are not moved; the old key is gone and
    // the rest of details stays.
    const link = await db.one<{ details: Record<string, unknown> }>("SELECT details FROM ghl_location_links WHERE link_id = 'gll_a1'");
    expect(link!.details).toEqual({ booking: { slot_duration_min: 60 } });
  });

  it('salespersonRouteFor reads the enabled route of one (link, account), and nothing for another pair or a disabled route', async () => {
    const route = await salespersonRouteFor(db, { linkId: 'gll_a1', accountId: 'acc_a1' });
    expect(route).toMatchObject({ link_id: 'gll_a1', account_id: 'acc_a1', tenant_id: 'ten_a', dealership_id: 'dlr_a1', salesperson_name: 'Founder B',
      ghl_user_id: 'usrFounderB01', calendar_id: 'calFounderB01', appointment_minutes: 30, notify_phone_e164: null, notify_consent_at: null, enabled: true });
    expect(typeof route!.route_id).toBe('string');
    expect(typeof route!.updated_at).toBe('string');
    expect(await salespersonRouteFor(db, { linkId: 'gll_b1', accountId: 'acc_a1' })).toBeNull();
    expect(await salespersonRouteFor(db, { linkId: 'gll_a1', accountId: 'acc_a1c' })).toBeNull();
    await db.query("UPDATE ghl_salesperson_routes SET enabled = false WHERE account_id = 'acc_a1b'");
    expect(await salespersonRouteFor(db, { linkId: 'gll_a1', accountId: 'acc_a1b' })).toBeNull();
  });

  it('keeps one route per (link, account), and only an account and link of the same dealership', async () => {
    expect(await outcome(() => insertRoute({ id: 'gsr_x1', account: 'acc_a1' }))).toBe('23503 ghl_routes_account_fk');
    expect(await outcome(() => insertRoute({ id: 'gsr_x2', link: 'gll_a1' }))).toBe('23503 ghl_routes_link_fk');
    expect(await outcome(() => insertRoute({ id: 'gsr_x3', tenant: 'ten_a' }))).toBe('23503 ghl_routes_dealership_fk');
    expect(await outcome(() => insertRoute({ id: 'gsr_ok' }))).toBe('none');
    expect(await outcome(() => insertRoute({ id: 'gsr_dup' }))).toBe('23505 ghl_routes_one_per_account');
  });

  it('accepts only an E.164 notification phone, consent only with a phone, and a sane appointment length', async () => {
    await db.query("DELETE FROM ghl_salesperson_routes WHERE route_id = 'gsr_ok'");
    expect(await outcome(() => insertRoute({ id: 'gsr_p1', phone: '555-1234' }))).toBe('23514 ghl_routes_notify_phone_e164');
    expect(await outcome(() => insertRoute({ id: 'gsr_p2', phone: '+0123456789' }))).toBe('23514 ghl_routes_notify_phone_e164');
    expect(await outcome(() => insertRoute({ id: 'gsr_p3', consent: '2026-12-06T18:00:00Z' }))).toBe('23514 ghl_routes_consent_needs_phone');
    expect(await outcome(() => insertRoute({ id: 'gsr_m1', minutes: 0 }))).toBe('23514 ghl_routes_appointment_minutes');
    expect(await outcome(() => insertRoute({ id: 'gsr_u1', user: 'bad id/x' }))).toBe('23514 ghl_routes_ghl_user_id');
    expect(await outcome(() => insertRoute({ id: 'gsr_p4', phone: '+15125550100', consent: '2026-12-06T18:00:00Z' }))).toBe('none');
    const route = await salespersonRouteFor(db, { linkId: 'gll_b1', accountId: 'acc_b1' });
    expect(route).toMatchObject({ notify_phone_e164: '+15125550100', notify_consent_at: '2026-12-06T18:00:00.000Z' });
  });
});
