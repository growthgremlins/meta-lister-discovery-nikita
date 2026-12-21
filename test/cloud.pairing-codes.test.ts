import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { isUniqueViolation, type Db } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createPairingCode, pairDevice } from '../src/cloud/services/devices.js';
import { listPairingCodes, revokePairingCode } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { silentLogger } from '../src/shared/log.js';
import { openTestCloud, openTestDb, type TestCloud, type TestDb } from './helpers/cloud.js';
import { scanForSecrets } from './helpers/secret-scan.js';

// Migration 0013_pairing_code_id and the pairing-code list and revoke by that id. PGlite by default; real Postgres
// under test:pg, because the file name starts with cloud.
const ID_SHAPE = /^pc_[0-9a-f]{32}$/;

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe('migration 0013_pairing_code_id', () => {
  let testDb: TestDb;
  let db: Db;

  beforeAll(async () => {
    testDb = await openTestDb();
    db = testDb.db;
  });

  afterAll(async () => {
    await testDb?.close();
  });

  it('is registered after 0012 and before the GHL range', () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('0013_pairing_code_id')).toBe(ids.indexOf('0012_listing_plans') + 1);
    expect(ids.indexOf('0014_listing_approval')).toBe(ids.indexOf('0013_pairing_code_id') + 1);
    expect(ids.indexOf('0015_work_controls')).toBe(ids.indexOf('0014_listing_approval') + 1);
    expect(ids.indexOf('0016_alert_state')).toBe(ids.indexOf('0015_work_controls') + 1);
    expect(ids.indexOf('0017_sign_in_links')).toBe(ids.indexOf('0016_alert_state') + 1);
    expect(ids.indexOf('0020_ghl')).toBe(ids.indexOf('0017_sign_in_links') + 1);
  });

  it('backfills a distinct, non-secret id for codes made before it, then gives every new code one', async () => {
    // A database as it stood before 0013: every earlier migration applied, the way runMigrations records them.
    await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === '0013_pairing_code_id'))) {
      await db.tx(async (tx) => {
        await tx.exec(migration.sql);
        await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      });
    }
    await db.exec(`
      INSERT INTO tenants (tenant_id, name) VALUES ('ten_m', 'M');
      INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ('dlr_m', 'ten_m', 'M Motors');
      INSERT INTO pairing_codes (code_hash, tenant_id, dealership_id, device_name, expires_at) VALUES
        ('${sha256Hex('OLD-CODE-ONE')}', 'ten_m', 'dlr_m', 'box-1', now() + interval '10 minutes'),
        ('${sha256Hex('OLD-CODE-TWO')}', 'ten_m', 'dlr_m', 'box-2', now() - interval '10 minutes');
    `);

    expect(await runMigrations(db)).toEqual(['0013_pairing_code_id', '0014_listing_approval', '0015_work_controls', '0016_alert_state', '0017_sign_in_links', '0020_ghl', '0021_pilot_approvals', '0022_vehicle_source', '0023_pilot_policy', '0024_assistant_config', '0025_vehicle_background', '0026_staff_security', '0027_staff_two_factor', '0028_account_cities', '0029_account_control_holds', '0030_facebook_posting', '0031_pilot_warmup_sheet', '0032_facebook_groups', '0033_device_stats', '0034_sign_in_invites', '0035_dealership_assistant_fields', '0036_reply_review', '0037_lead_listed_facts', '0038_inventory_box_collection', '0039_vehicle_mileage_nullable', '0040_dealership_hidden', '0041_account_removed', '0042_vehicle_in_transit', '0043_vehicle_sales', '0044_rep_sold_access', '0045_listing_description_sha', '0046_vehicle_omit_photos', '0047_lead_booking_hold', '0048_ghl_salesperson_routes', '0049_ghl_after_booking', '0050_unknown_watch_cards', '0051_listing_policy_vehicles', '0052_store_ready_confirmations', '0055_review_booking', '0056_ai_model_spend']);
    expect(await runMigrations(db)).toEqual([]);

    const rows = await db.query<{ id: string; code_hash: string }>('SELECT id, code_hash FROM pairing_codes ORDER BY device_name');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.id).toMatch(ID_SHAPE);
      // Random, not derived: no 8-character piece of the hash appears in the id.
      for (let i = 0; i + 8 <= row.code_hash.length; i++) expect(row.id).not.toContain(row.code_hash.slice(i, i + 8));
    }
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);

    await db.query(
      "INSERT INTO pairing_codes (code_hash, tenant_id, dealership_id, device_name, expires_at) VALUES ($1, 'ten_m', 'dlr_m', 'box-3', now())",
      [sha256Hex('NEW-CODE')],
    );
    const fresh = await db.one<{ id: string }>("SELECT id FROM pairing_codes WHERE device_name = 'box-3'");
    expect(fresh!.id).toMatch(ID_SHAPE);

    expect(isUniqueViolation(await caught(() => db.query("UPDATE pairing_codes SET id = $1 WHERE device_name = 'box-2'", [rows[0]!.id])))).toBe(true);
    await expect(db.query("UPDATE pairing_codes SET id = NULL WHERE device_name = 'box-2'")).rejects.toThrow();
  });
});

describe('pairing codes by id', () => {
  let t: TestCloud;
  let server: CloudServer;
  let other: { tenantId: string; dealershipId: string; staff: StaffPrincipal };
  let adminToken: string;
  let scratch: string;

  beforeAll(async () => {
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    const tenant = await createTenant(t.cloud, 'Other Tenant P');
    const dealership = await createDealership(t.cloud, tenant.tenant_id, 'Other Motors P');
    const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'p-admin@dreidas.test', role: 'tenant_admin', password: 'tenant-p-pass-1' });
    other = { tenantId: tenant.tenant_id, dealershipId: dealership.dealership_id, staff: principalForUser(user) };
    adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
    scratch = mkdtempSync(path.join(os.tmpdir(), 'pairing-codes-'));
  });

  afterAll(async () => {
    await server?.close();
    await t?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  const idOf = async (deviceName: string): Promise<string> =>
    (await t.cloud.db.one<{ id: string }>('SELECT id FROM pairing_codes WHERE device_name = $1', [deviceName]))!.id;

  async function api(method: string, url: string): Promise<{ status: number; text: string }> {
    const res = await fetch(server.url + url, { method, headers: { authorization: `Bearer ${adminToken}` } });
    return { status: res.status, text: await res.text() };
  }

  it('lists pending codes by their stored id; the output carries neither the code nor its hash', async () => {
    const made = [
      await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'list-box-1' }),
      await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'list-box-2' }),
    ];
    const hashes = (await t.cloud.db.query<{ code_hash: string }>("SELECT code_hash FROM pairing_codes WHERE device_name LIKE 'list-box-%'")).map((r) => r.code_hash);
    expect(hashes).toHaveLength(2);

    const listed = await listPairingCodes(t.cloud, t.admin, t.dealershipId);
    for (const name of ['list-box-1', 'list-box-2']) {
      const entry = listed.find((c) => c['device_name'] === name)!;
      expect(entry['ref']).toBe(await idOf(name));
      expect(entry['ref']).toMatch(ID_SHAPE);
      expect(Object.keys(entry).sort()).toEqual(['created_by', 'dealership_id', 'device_name', 'expires_at', 'ref', 'tenant_id']);
    }

    const http = await api('GET', `/v1/admin/pairing-codes?dealership_id=${t.dealershipId}`);
    expect(http.status).toBe(200);
    expect(JSON.parse(http.text)).toEqual(listed);
    writeFileSync(path.join(scratch, 'service-list.json'), JSON.stringify(listed, null, 2));
    writeFileSync(path.join(scratch, 'api-list.json'), http.text);
    const secrets = [...made.map((m) => m.code), ...made.map((m) => m.code.replace(/-/g, '')), ...hashes];
    expect(scanForSecrets(scratch, { knownSecrets: secrets })).toEqual([]);
    for (const hash of hashes) {
      for (let i = 0; i + 8 <= hash.length; i++) expect(http.text).not.toContain(hash.slice(i, i + 8));
    }
  });

  it('revokes one code by id, audited; the others stay pending and the revoked one no longer pairs', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'revoke-box' });
    await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'keep-box' });
    const id = await idOf('revoke-box');

    const http = await api('POST', `/v1/admin/pairing-codes/${id}/revoke`);
    expect(http.status).toBe(200);
    expect(JSON.parse(http.text)).toEqual({ ref: id, revoked: true });
    const audits = await t.cloud.db.query("SELECT tenant_id, target, data FROM audit_events WHERE action = 'PAIRING_CODE_REVOKED' AND target = $1", [id]);
    expect(audits).toEqual([{ tenant_id: t.tenantId, target: id, data: { dealership_id: t.dealershipId } }]);

    const names = (await listPairingCodes(t.cloud, t.admin, t.dealershipId)).map((c) => c['device_name']);
    expect(names).toContain('keep-box');
    expect(names).not.toContain('revoke-box');
    await expect(revokePairingCode(t.cloud, t.admin, id)).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_PAIRING_CODE' });
    await expect(pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem })).rejects.toMatchObject({ code: 'INVALID_PAIRING_CODE' });
  });

  it('answers 404 for another tenant, an unknown id, a used code and an expired code', async () => {
    await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'theirs-box' });
    const id = await idOf('theirs-box');
    await expect(revokePairingCode(t.cloud, other.staff, id)).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_PAIRING_CODE' });
    await expect(listPairingCodes(t.cloud, other.staff, t.dealershipId)).rejects.toMatchObject({ status: 404 });
    expect(await listPairingCodes(t.cloud, other.staff)).toEqual([]);
    expect((await listPairingCodes(t.cloud, t.admin)).map((c) => c['ref'])).toContain(id);

    await expect(revokePairingCode(t.cloud, t.admin, 'pc_00000000000000000000000000000000')).rejects.toMatchObject({ status: 404 });

    const used = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'used-box' });
    await pairDevice(t.cloud, { code: used.code, publicKeyPem: generateEd25519().publicKeyPem });
    await expect(revokePairingCode(t.cloud, t.admin, await idOf('used-box'))).rejects.toMatchObject({ status: 404 });

    await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'old-box' });
    await t.cloud.db.query("UPDATE pairing_codes SET expires_at = now() - interval '1 second' WHERE device_name = 'old-box'");
    await expect(revokePairingCode(t.cloud, t.admin, await idOf('old-box'))).rejects.toMatchObject({ status: 404 });

    // The other tenant's own code is theirs to revoke; the code in tenant A is untouched by the failed attempt.
    await createPairingCode(t.cloud, other.staff, { dealershipId: other.dealershipId, deviceName: 'b-box' });
    const theirId = await idOf('b-box');
    expect(await revokePairingCode(t.cloud, other.staff, theirId)).toEqual({ ref: theirId, revoked: true });
    expect((await listPairingCodes(t.cloud, t.admin, t.dealershipId)).map((c) => c['ref'])).toContain(id);
  });
});
