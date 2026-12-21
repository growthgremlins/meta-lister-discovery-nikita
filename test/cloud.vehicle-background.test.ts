import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { applySyncedVehicleChanges, buildListingPackage } from '../src/cloud/services/vehicles.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import { addTestVehicle, openTestCloud, type TestCloud } from './helpers/cloud.js';

/* Optional vehicle bg_scene and bg_photo_indexes (store-ui background edits): both or neither, validation, version bump, the sealed package and its hash, sync safety. */

let t: TestCloud;
let server: CloudServer;
let token: string;

async function call(method: string, path: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(server.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const patch = (id: string, body: unknown) => call('PATCH', `/v1/admin/vehicles/${id}`, body);

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  token = (await call('POST', '/v1/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1' }, false)).body['token'];
});

afterAll(async () => {
  await server.close();
  await t.close();
});

describe('admin vehicle background fields', () => {
  it('sets, keeps and clears both together, bumping the version on every accepted patch', async () => {
    const vehicle = await addTestVehicle(t);
    const id = vehicle['vehicle_id'];
    const set = await patch(id, { bg_scene: 'curb', bg_photo_indexes: [1, 3, 10] });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1, 3, 10], version: vehicle['version'] + 1 });
    const other = await patch(id, { mileage: 43000 });
    expect(other.body).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1, 3, 10], version: vehicle['version'] + 2 });
    const changed = await patch(id, { bg_scene: 'driveway', bg_photo_indexes: [2] });
    expect(changed.body).toMatchObject({ bg_scene: 'driveway', bg_photo_indexes: [2], version: vehicle['version'] + 3 });
    const cleared = await patch(id, { bg_scene: null, bg_photo_indexes: null });
    expect(cleared.body).toMatchObject({ bg_scene: null, bg_photo_indexes: null, version: vehicle['version'] + 4 });
  });

  it.each([
    ['a scene alone', { bg_scene: 'curb' }],
    ['indexes alone', { bg_photo_indexes: [1] }],
    ['a scene with cleared indexes', { bg_scene: 'curb', bg_photo_indexes: null }],
    ['cleared scene with indexes', { bg_scene: null, bg_photo_indexes: [1] }],
    ['only the scene cleared', { bg_scene: null }],
  ])('refuses %s (both or neither) and changes nothing', async (_name, body) => {
    const vehicle = await addTestVehicle(t);
    await patch(vehicle['vehicle_id'], { bg_scene: 'curb', bg_photo_indexes: [4] });
    const res = await patch(vehicle['vehicle_id'], body);
    expect(res.status).toBe(400);
    expect(res.body['error']).toBe('INVALID_INPUT');
    const row = await t.cloud.db.one('SELECT bg_scene, bg_photo_indexes, version FROM vehicles WHERE vehicle_id = $1', [vehicle['vehicle_id']]);
    expect(row).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [4], version: vehicle['version'] + 1 });
  });

  it.each([
    ['off', 'off'],
    ['upper case', 'Curb'],
    ['empty', ''],
    ['a space', 'curb street'],
    ['33 characters', 'a'.repeat(33)],
    ['a number', 7],
  ])('refuses the scene %s', async (_name, scene) => {
    const vehicle = await addTestVehicle(t);
    expect((await patch(vehicle['vehicle_id'], { bg_scene: scene, bg_photo_indexes: [1] })).status).toBe(400);
  });

  it.each([
    ['empty', []],
    ['zero', [0]],
    ['eleven', [11]],
    ['descending', [3, 1]],
    ['a duplicate', [2, 2]],
    ['a fraction', [1.5]],
    ['nine of them', [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ['a string', ['1']],
    ['not an array', 1],
  ])('refuses indexes that are %s', async (_name, indexes) => {
    const vehicle = await addTestVehicle(t);
    expect((await patch(vehicle['vehicle_id'], { bg_scene: 'curb', bg_photo_indexes: indexes })).status).toBe(400);
  });

  it('is not accepted on create (PATCH only)', async () => {
    const res = await call('POST', '/v1/admin/vehicles', {
      dealership_id: t.dealershipId, vin: '1M8GDM9AXKP990001', stock_number: 'BG1', year: 2020, make: 'Honda', model: 'Civic', mileage: 1000, price_cents: 1_500_000,
      bg_scene: 'curb', bg_photo_indexes: [1],
    });
    if (res.status === 201) expect(res.body).toMatchObject({ bg_scene: null, bg_photo_indexes: null });
    else expect(res.status).toBe(400);
  });
});

describe('sealed listing package', () => {
  it('omits both keys while the columns are null, so an existing package keeps its exact hash', async () => {
    const vehicle = await addTestVehicle(t);
    const bare = await buildListingPackage(t.cloud.db, vehicle, 'lst_x');
    expect(Object.keys(bare)).toEqual([
      'listing_id', 'vehicle_id', 'vehicle_version', 'vin', 'stock_number', 'year', 'make', 'model', 'trim', 'mileage', 'price_usd', 'title', 'description', 'photos',
    ]);
    expect(canonicalJson(bare)).not.toContain('bg_');
  });

  it('includes both when set, and a different scene or index list gives a different approval hash', async () => {
    const vehicle = await addTestVehicle(t);
    const a = await patch(vehicle['vehicle_id'], { bg_scene: 'curb', bg_photo_indexes: [1, 3] });
    const pa = await buildListingPackage(t.cloud.db, a.body, 'lst_x');
    expect(pa.bg_scene).toBe('curb');
    expect(pa.bg_photo_indexes).toEqual([1, 3]);
    const hashOf = (p: unknown, version: number) => sha256Hex(canonicalJson({ ...(p as object), vehicle_version: version }));
    const b = await patch(vehicle['vehicle_id'], { bg_scene: 'curb', bg_photo_indexes: [1, 4] });
    const pb = await buildListingPackage(t.cloud.db, b.body, 'lst_x');
    const c = await patch(vehicle['vehicle_id'], { bg_scene: 'driveway', bg_photo_indexes: [1, 4] });
    const pc = await buildListingPackage(t.cloud.db, c.body, 'lst_x');
    const hashes = new Set([hashOf(pa, 0), hashOf(pb, 0), hashOf(pc, 0)]);
    expect(hashes.size).toBe(3);
  });
});

describe('inventory sync writes', () => {
  it('keep a stored scene and indexes when they change other columns', async () => {
    const vehicle = await addTestVehicle(t);
    await patch(vehicle['vehicle_id'], { bg_scene: 'curb', bg_photo_indexes: [2, 5] });
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id)
       VALUES ('src_bg', $1, $2, 'website_html', 'Site', 'https://dealer.example', 'test', $3)`,
      [t.tenantId, t.dealershipId, t.admin.userId],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, finished_at)
       VALUES ('run_bg', $1, $2, 'src_bg', 'MANUAL', 'SUCCEEDED', now())`,
      [t.tenantId, t.dealershipId],
    );
    const ctx = { sourceId: 'src_bg', runId: 'run_bg', at: new Date(), reason: 'test' };
    const after = await t.cloud.db.tx(async (tx) => {
      const locked = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [vehicle['vehicle_id']]))!;
      return applySyncedVehicleChanges(tx, locked, { price_cents: 1_000_000, description: 'New text' }, undefined, 'UPDATED', ctx);
    });
    expect(after?.vehicle).toMatchObject({ price_cents: 1_000_000, bg_scene: 'curb', bg_photo_indexes: [2, 5] });
  });
});
