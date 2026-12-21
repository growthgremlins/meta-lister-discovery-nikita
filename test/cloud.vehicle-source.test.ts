import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { applySyncedVehicleChanges, buildListingPackage } from '../src/cloud/services/vehicles.js';
import { addTestVehicle, openTestCloud, type TestCloud } from './helpers/cloud.js';

/* Optional vehicle source_url and store_description_sha256 (task store-ui-operator): validation, version bump, the sealed package, sync safety. */

let t: TestCloud;
let server: CloudServer;
let token: string;
const SHA = 'ab12'.repeat(16);

async function call(method: string, path: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(server.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

let n = 0;
const createBody = (extra: Record<string, unknown> = {}) => {
  n += 1;
  return { dealership_id: t.dealershipId, vin: `1M8GDM9AXKP${String(900000 + n)}`, stock_number: `VS${n}`, year: 2020, make: 'Honda', model: 'Civic', mileage: 1000, price_cents: 1_500_000, ...extra };
};

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  token = (await call('POST', '/v1/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1' }, false)).body['token'];
});

afterAll(async () => {
  await server.close();
  await t.close();
});

describe('admin vehicle source fields', () => {
  it('accepts an https source_url and a sha on create, and returns them', async () => {
    const res = await call('POST', '/v1/admin/vehicles', createBody({ source_url: 'https://dealer.example/inventory/42?x=1', store_description_sha256: SHA }));
    expect(res.status).toBe(201);
    expect(res.body['source_url']).toBe('https://dealer.example/inventory/42?x=1');
    expect(res.body['store_description_sha256']).toBe(SHA);
  });

  it.each([
    ['http', 'http://dealer.example/v'],
    ['credentials', 'https://user:pw@dealer.example/v'],
    ['a fragment', 'https://dealer.example/v#top'],
    ['too long', `https://dealer.example/${'a'.repeat(2048)}`],
    ['not a url', 'not a url'],
    ['a number', 42],
  ])('refuses source_url that is %s with 400 and never echoes it', async (_name, value) => {
    const res = await call('POST', '/v1/admin/vehicles', createBody({ source_url: value }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('dealer.example');
    const vehicle = await addTestVehicle(t);
    const patch = await call('PATCH', `/v1/admin/vehicles/${vehicle['vehicle_id']}`, { source_url: value });
    expect(patch.status).toBe(400);
    expect(JSON.stringify(patch.body)).not.toContain('dealer.example');
  });

  it.each([
    ['uppercase', 'A'.repeat(64)],
    ['63 characters', 'a'.repeat(63)],
    ['non-hex', 'g'.repeat(64)],
    ['a number', 7],
  ])('refuses a sha that is %s', async (_name, value) => {
    expect((await call('POST', '/v1/admin/vehicles', createBody({ store_description_sha256: value }))).status).toBe(400);
    const vehicle = await addTestVehicle(t);
    expect((await call('PATCH', `/v1/admin/vehicles/${vehicle['vehicle_id']}`, { store_description_sha256: value })).status).toBe(400);
  });

  it('sets, keeps and clears both fields on PATCH and bumps the version on every accepted patch', async () => {
    const vehicle = await addTestVehicle(t);
    const id = vehicle['vehicle_id'];
    const set = await call('PATCH', `/v1/admin/vehicles/${id}`, { source_url: 'https://dealer.example/v/9', store_description_sha256: SHA });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ source_url: 'https://dealer.example/v/9', store_description_sha256: SHA, version: vehicle['version'] + 1 });
    // A patch that leaves them out keeps them (the version bumps like any content change; updateVehicle has no same-value rule).
    const other = await call('PATCH', `/v1/admin/vehicles/${id}`, { mileage: 43000 });
    expect(other.body).toMatchObject({ source_url: 'https://dealer.example/v/9', store_description_sha256: SHA, version: vehicle['version'] + 2 });
    const cleared = await call('PATCH', `/v1/admin/vehicles/${id}`, { source_url: null, store_description_sha256: null });
    expect(cleared.body).toMatchObject({ source_url: null, store_description_sha256: null, version: vehicle['version'] + 3 });
  });
});

describe('sealed listing package', () => {
  it('omits both keys while the columns are null and includes them when set', async () => {
    const vehicle = await addTestVehicle(t);
    const bare = await buildListingPackage(t.cloud.db, vehicle, 'lst_x');
    expect(Object.keys(bare)).toEqual([
      'listing_id', 'vehicle_id', 'vehicle_version', 'vin', 'stock_number', 'year', 'make', 'model', 'trim', 'mileage', 'price_usd', 'title', 'description', 'photos',
    ]);
    const patched = await call('PATCH', `/v1/admin/vehicles/${vehicle['vehicle_id']}`, { source_url: 'https://dealer.example/v/1', store_description_sha256: SHA });
    const full = await buildListingPackage(t.cloud.db, patched.body, 'lst_x');
    expect(full.source_url).toBe('https://dealer.example/v/1');
    expect(full.expected_description_sha256).toBe(SHA);
  });
});

describe('inventory sync writes', () => {
  it('keep a stored source_url and sha when they change other columns', async () => {
    const vehicle = await addTestVehicle(t);
    await call('PATCH', `/v1/admin/vehicles/${vehicle['vehicle_id']}`, { source_url: 'https://dealer.example/v/2', store_description_sha256: SHA });
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id)
       VALUES ('src_x', $1, $2, 'website_html', 'Site', 'https://dealer.example', 'test', $3)`,
      [t.tenantId, t.dealershipId, t.admin.userId],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, finished_at)
       VALUES ('run_x', $1, $2, 'src_x', 'MANUAL', 'SUCCEEDED', now())`,
      [t.tenantId, t.dealershipId],
    );
    const ctx = { sourceId: 'src_x', runId: 'run_x', at: new Date(), reason: 'test' };
    const after = await t.cloud.db.tx(async (tx) => {
      const locked = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [vehicle['vehicle_id']]))!;
      return applySyncedVehicleChanges(tx, locked, { price_cents: 1_000_000, description: 'New text' }, undefined, 'UPDATED', ctx);
    });
    expect(after?.vehicle).toMatchObject({ price_cents: 1_000_000, source_url: 'https://dealer.example/v/2', store_description_sha256: SHA });
  });
});
