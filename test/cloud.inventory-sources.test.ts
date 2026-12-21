import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inventoryAddressProblem } from '../src/cloud/inventory/address.js';
import {
  observed,
  missing,
  type ExtractionResult,
  type InventoryRunContext,
  type InventorySource,
  type NormalizedVehicle,
  type RawEvidence,
  type SourceDelivery,
  type SourceKind,
} from '../src/cloud/inventory/model.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import {
  createInventorySource,
  disableInventorySource,
  getInventorySource,
  listInventorySources,
  pauseInventorySource,
  resumeInventorySource,
  updateInventorySource,
} from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;
let server: CloudServer;
let tenantB: string;
let dealerB: string;
let adminA: StaffPrincipal;
let operatorA: StaffPrincipal;
let adminB: StaffPrincipal;

const NOTE = 'General manager Pat Lee approved reading our own public inventory, email 2026-11-10';
const input = (baseUrl: string, extra: Record<string, unknown> = {}) => ({
  dealershipId: t.dealershipId,
  kind: 'website_structured' as const,
  name: 'Main website',
  baseUrl,
  authorizationNote: NOTE,
  ...extra,
});

async function status(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'ok';
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return `${e.status} ${e.code}`;
  }
}

const auditCount = async (action: string, target?: string) =>
  Number((await t.cloud.db.one('SELECT count(*) AS n FROM audit_events WHERE action = $1 AND ($2::text IS NULL OR target = $2)', [action, target ?? null]))!['n']);

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'];
  dealerB = (await createDealership(t.cloud, tenantB, 'B Motors'))['dealership_id'];
  const user = (tenantId: string, email: string, role: 'tenant_admin' | 'operator') =>
    createStaffUser(t.cloud, { tenantId, email, role, password: 'long-password-1' }).then(principalForUser);
  adminA = await user(t.tenantId, 'admin-a@dealer.test', 'tenant_admin');
  operatorA = await user(t.tenantId, 'op-a@dealer.test', 'operator');
  adminB = await user(tenantB, 'admin-b@dealer.test', 'tenant_admin');
});

afterAll(async () => {
  await server.close();
  await t.close();
});

describe('inventory source addresses', () => {
  it('accepts public http(s) sites and refuses private, local and odd addresses', () => {
    expect(inventoryAddressProblem('https://www.dealer-a.example/inventory')).toBeNull();
    expect(inventoryAddressProblem('http://dealer-a.example')).toBeNull();
    for (const bad of [
      'ftp://dealer.example/',
      'file:///etc/passwd',
      'not a url',
      'http://localhost:8080/',
      'http://shop.localhost/',
      'http://127.0.0.1/',
      'http://2130706433/', // 127.0.0.1 in disguise
      'http://10.1.2.3/',
      'http://172.20.0.1/',
      'http://192.168.1.10/',
      'http://169.254.169.254/latest/meta-data', // cloud metadata
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://intranet/',
      'http://printer.local/',
      'http://box.internal/',
      'https://user:secret@dealer.example/',
    ]) {
      expect(inventoryAddressProblem(bad), bad).not.toBeNull();
    }
  });

  it('judges IPv6 forms that embed an IPv4 address by that address (SIIT, NAT64, 6to4, Teredo)', () => {
    for (const bad of [
      'http://[::ffff:0:a00:1]/', // SIIT for 10.0.0.1
      'http://[64:ff9b::a00:1]/', // NAT64 for 10.0.0.1
      'http://[64:ff9b:1::a00:1]/', // local-use NAT64: where the IPv4 address sits cannot be told, so refused
      'http://[2002:c0a8:101::]/', // 6to4 for 192.168.1.1
      'http://[2002:a9fe:a9fe::]/', // 6to4 for 169.254.169.254 (cloud metadata)
      'http://[2001:0:a00:1:8000:63bf:a247:27dd]/', // Teredo with server 10.0.0.1
      'http://[2001:0:4136:e378:8000:63bf:3f57:fefe]/', // Teredo with client 192.168.1.1 (stored inverted)
    ]) {
      expect(inventoryAddressProblem(bad), bad).not.toBeNull();
    }
    for (const good of [
      'http://[2606:4700::1111]/',
      'http://[64:ff9b::5db8:d822]/', // NAT64 for 93.184.216.34
      'http://[2002:5db8:d822::]/', // 6to4 for 93.184.216.34
      'http://[2001:0:4136:e378:8000:63bf:a247:27dd]/', // Teredo, server 65.54.227.120, client 93.184.216.34
    ]) {
      expect(inventoryAddressProblem(good), good).toBeNull();
    }
  });

  it('allows our own fixture sites only when the caller asks for test hosts', () => {
    expect(inventoryAddressProblem('http://127.0.0.1:4100/', { allowTestHosts: true })).toBeNull();
    expect(inventoryAddressProblem('http://169.254.169.254/', { allowTestHosts: true })).not.toBeNull();
  });
});

describe('inventory source service', () => {
  it('creates a source with its authorization, normalizes the address and audits it', async () => {
    const src = await createInventorySource(t.cloud, adminA, input('HTTPS://Dealer-A.example/used#top'));
    expect(src).toMatchObject({
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      kind: 'website_structured',
      base_url: 'https://dealer-a.example/used',
      status: 'ACTIVE',
      authorization_note: NOTE,
      authorized_by_user_id: adminA.userId,
      refresh_interval_minutes: 360,
    });
    expect(src['source_id']).toMatch(/^src_/);
    expect(src['config']).toMatchObject({ listingPaths: ['/'] });
    expect(await auditCount('INVENTORY_SOURCE_CREATED', src['source_id'])).toBe(1);
    expect(await status(() => createInventorySource(t.cloud, adminA, input('https://dealer-a.example/used')))).toBe('409 SOURCE_EXISTS');
  });

  it('refuses bad input before anything is stored', async () => {
    const before = await auditCount('INVENTORY_SOURCE_CREATED');
    expect(await status(() => createInventorySource(t.cloud, adminA, input('http://192.168.0.5/')))).toBe('400 INVALID_INPUT');
    expect(await status(() => createInventorySource(t.cloud, adminA, input('https://b.example/', { authorizationNote: ' ' })))).toBe('400 INVALID_INPUT');
    expect(await status(() => createInventorySource(t.cloud, adminA, input('https://b.example/', { refreshIntervalMinutes: 10 })))).toBe('400 INVALID_INPUT');
    expect(await status(() => createInventorySource(t.cloud, adminA, input('https://b.example/', { config: { surprise: true } })))).toBe('400 INVALID_INPUT');
    expect(await status(() => createInventorySource(t.cloud, adminA, input('https://b.example/', { kind: 'feed_vauto' })))).toBe('400 SOURCE_KIND_NOT_AVAILABLE');
    expect(await status(() => createInventorySource(t.cloud, operatorA, input('https://b.example/')))).toBe('403 ADMIN_ONLY');
    expect(await auditCount('INVENTORY_SOURCE_CREATED')).toBe(before);
  });

  it('accepts a localhost fixture site only through the explicit test-host option', async () => {
    expect(await status(() => createInventorySource(t.cloud, adminA, input('http://127.0.0.1:4100/')))).toBe('400 INVALID_INPUT');
    const src = await createInventorySource(t.cloud, adminA, input('http://127.0.0.1:4100/'), { allowTestHosts: true });
    expect(src['base_url']).toBe('http://127.0.0.1:4100/');
  });

  it('keeps every source invisible to another tenant (404), refuses its changes without a trace, and scopes lists', async () => {
    const mine = await createInventorySource(t.cloud, adminA, input('https://scoped-a.example/'));
    const theirs = await createInventorySource(t.cloud, adminB, { ...input('https://scoped-b.example/'), dealershipId: dealerB });
    const id = mine['source_id'] as string;
    const snapshot = async () => ({
      source: await t.cloud.db.one('SELECT * FROM inventory_sources WHERE source_id = $1', [id]),
      sourcesInDealership: Number((await t.cloud.db.one('SELECT count(*) AS n FROM inventory_sources WHERE dealership_id = $1', [t.dealershipId]))!['n']),
      auditEvents: Number((await t.cloud.db.one('SELECT count(*) AS n FROM audit_events'))!['n']),
    });
    const before = await snapshot();
    // Every call would change the source if it got through: a create in A's dealership, a move to another host with
    // a new note, a pause, a resume with a new note, a disable with a reason.
    const fresh = 'Tenant B says it may read this site, 2026-11-11';
    const refused = [
      await status(() => createInventorySource(t.cloud, adminB, input('https://sneaky.example/'))),
      await status(() => getInventorySource(t.cloud, adminB, id)),
      await status(() =>
        updateInventorySource(t.cloud, adminB, id, { name: 'Mine now', baseUrl: 'https://elsewhere-b.example/', authorizationNote: fresh, refreshIntervalMinutes: 120 }),
      ),
      await status(() => pauseInventorySource(t.cloud, adminB, id)),
      await status(() => resumeInventorySource(t.cloud, adminB, id, { authorizationNote: fresh })),
      await status(() => disableInventorySource(t.cloud, adminB, id, 'tenant B wants it off')),
    ];
    expect.soft(refused).toEqual(Array(refused.length).fill('404 NOT_FOUND'));
    expect.soft(await snapshot()).toEqual(before); // the refused calls changed nothing, created nothing and audited nothing
    const listB = await listInventorySources(t.cloud, adminB);
    expect(listB.map((s) => s['source_id'])).toEqual([theirs['source_id']]);
    const listA = await listInventorySources(t.cloud, adminA);
    expect(listA.every((s) => s['tenant_id'] === t.tenantId)).toBe(true);
    const everything = await listInventorySources(t.cloud, t.admin);
    expect(everything.map((s) => s['source_id'])).toEqual(expect.arrayContaining([mine['source_id'], theirs['source_id']]));
  });

  it('updates fields with an old/new audit trail and re-records who logged a new authorization', async () => {
    const src = await createInventorySource(t.cloud, t.admin, input('https://update.example/'));
    const updated = await updateInventorySource(t.cloud, adminA, src['source_id'], {
      name: 'Used cars',
      refreshIntervalMinutes: 720,
      authorizationNote: 'Owner Sam Diaz re-approved by phone, 2026-11-11',
      config: { listingPaths: ['/used', '/certified'], maxPages: 40 },
    });
    expect(updated).toMatchObject({ name: 'Used cars', refresh_interval_minutes: 720, authorized_by_user_id: adminA.userId });
    expect(updated['config']).toMatchObject({ listingPaths: ['/used', '/certified'], maxPages: 40 });
    const entry = await t.cloud.db.one("SELECT data FROM audit_events WHERE action = 'INVENTORY_SOURCE_UPDATED' AND target = $1", [src['source_id']]);
    expect(entry!['data']['changes']['name']).toEqual(['Main website', 'Used cars']);
    expect(await status(() => updateInventorySource(t.cloud, adminA, src['source_id'], { baseUrl: 'http://10.0.0.8/' }))).toBe('400 INVALID_INPUT');
    expect(await status(() => updateInventorySource(t.cloud, operatorA, src['source_id'], { name: 'x' }))).toBe('403 ADMIN_ONLY');
  });

  it('takes only a new authorization note as a reauthorization, for another host and for a disabled source', async () => {
    const src = await createInventorySource(t.cloud, adminA, input('https://reauth.example/'));
    const id = src['source_id'];
    const stored = src['authorization_note'] as string;
    for (const same of [stored, `  ${stored.toUpperCase()}  `]) {
      // Re-sending the stored note, with other case or spacing, does not cover another host.
      expect(await status(() => updateInventorySource(t.cloud, t.admin, id, { baseUrl: 'https://other-site.example/', authorizationNote: same }))).toBe(
        '409 REAUTHORIZATION_REQUIRED',
      );
    }
    const fresh = 'Owner Sam Diaz approved reading other-site.example, email 2026-11-11';
    const moved = await updateInventorySource(t.cloud, t.admin, id, { baseUrl: 'https://other-site.example/', authorizationNote: fresh });
    expect(moved).toMatchObject({ base_url: 'https://other-site.example/', authorization_note: fresh, authorized_by_user_id: t.admin.userId });
    const entry = await t.cloud.db.one("SELECT data FROM audit_events WHERE action = 'INVENTORY_SOURCE_UPDATED' AND target = $1", [id]);
    expect(entry!['data']['changes']).toEqual({
      base_url: ['https://reauth.example/', 'https://other-site.example/'],
      authorization_note: [stored, fresh],
      authorized_by_user_id: [adminA.userId, t.admin.userId],
    });
    // A disabled source does not come back on the note it was disabled under.
    await disableInventorySource(t.cloud, adminA, id, 'dealership withdrew permission');
    expect(await status(() => resumeInventorySource(t.cloud, adminA, id, { authorizationNote: ` ${fresh}` }))).toBe('409 REAUTHORIZATION_REQUIRED');
    expect((await getInventorySource(t.cloud, adminA, id))['status']).toBe('DISABLED');
    expect(await auditCount('INVENTORY_SOURCE_RESUMED', id)).toBe(0);
  });

  it('pauses (anyone), resumes and disables, and asks for a new authorization to bring a disabled source back', async () => {
    const id = (await createInventorySource(t.cloud, adminA, input('https://states.example/')))['source_id'];
    expect((await pauseInventorySource(t.cloud, operatorA, id))['status']).toBe('PAUSED');
    expect((await pauseInventorySource(t.cloud, operatorA, id))['status']).toBe('PAUSED');
    expect(await auditCount('INVENTORY_SOURCE_PAUSED', id)).toBe(1); // a repeat is not a change
    expect(await status(() => resumeInventorySource(t.cloud, operatorA, id))).toBe('403 ADMIN_ONLY');
    expect((await resumeInventorySource(t.cloud, adminA, id))['status']).toBe('ACTIVE');
    expect((await disableInventorySource(t.cloud, adminA, id, 'dealership withdrew permission'))['status']).toBe('DISABLED');
    expect(await status(() => resumeInventorySource(t.cloud, adminA, id))).toBe('409 REAUTHORIZATION_REQUIRED');
    expect(await status(() => updateInventorySource(t.cloud, adminA, id, { name: 'x' }))).toBe('409 SOURCE_DISABLED');
    expect(await status(() => pauseInventorySource(t.cloud, adminA, id))).toBe('409 SOURCE_DISABLED');
    const back = await resumeInventorySource(t.cloud, adminA, id, { authorizationNote: 'GM Pat Lee re-approved in writing, 2026-11-12' });
    expect(back).toMatchObject({ status: 'ACTIVE', authorization_note: 'GM Pat Lee re-approved in writing, 2026-11-12' });
    expect(await auditCount('INVENTORY_SOURCE_DISABLED', id)).toBe(1);
    expect(await auditCount('INVENTORY_SOURCE_RESUMED', id)).toBe(2);
  });
});

describe('inventory admin JSON API', () => {
  async function call(method: string, path: string, token: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers['authorization'] = `Bearer ${token}`;
    const res = await fetch(server.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  }
  const login = async (email: string, password: string) => (await call('POST', '/v1/admin/login', null, { email, password })).body.token as string;

  it('runs the source lifecycle and the read views within one tenant', async () => {
    const a = await login('admin-a@dealer.test', 'long-password-1');
    const b = await login('admin-b@dealer.test', 'long-password-1');
    expect((await call('GET', '/v1/admin/inventory/sources', null)).status).toBe(401);
    const created = await call('POST', '/v1/admin/inventory/sources', a, {
      dealership_id: t.dealershipId,
      kind: 'website_html',
      name: 'HTML site',
      base_url: 'https://api-a.example/inventory',
      authorization_note: NOTE,
      config: { search: { url: '/inventory/' }, card: { selector: '.car', fields: { vin: '.vin' } } },
    });
    expect(created.status).toBe(201);
    const id = created.body.source_id as string;
    // The config is the website_html adapter's own shape; the old listingPaths/selectors shape and an address on
    // another origin are refused with the failing field named.
    const refusedConfig = async (kind: string, config: unknown, says: string) => {
      const res = await call('POST', '/v1/admin/inventory/sources', a, { dealership_id: t.dealershipId, kind, name: 'Refused', base_url: 'https://refused.example/', authorization_note: NOTE, config });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain(says);
    };
    await refusedConfig('website_html', { listingPaths: ['/inventory'], selectors: { item: '.car', fields: { vin: '.vin' } } }, 'config.search');
    await refusedConfig('website_html', { search: { url: 'https://evil.example/inventory/' }, card: { selector: '.car' } }, 'config.search.url');
    await refusedConfig('website_json', { endpoint: { url: '//evil.example/api/inventory' }, fields: { vin: 'vin' } }, 'config.endpoint.url');
    await refusedConfig('website_json', { endpointPath: '/api/inventory', itemsPath: 'data', fieldPaths: { vin: 'vin' } }, 'config.endpoint');
    expect((await call('POST', '/v1/admin/inventory/sources', a, { dealership_id: t.dealershipId, kind: 'website_html', name: 'x', base_url: 'http://localhost/', authorization_note: NOTE })).status).toBe(400);
    const stored = async () => ({
      source: await t.cloud.db.one('SELECT * FROM inventory_sources WHERE source_id = $1', [id]),
      auditEvents: Number((await t.cloud.db.one('SELECT count(*) AS n FROM audit_events'))!['n']),
    });
    const before = await stored();
    const otherNote = 'Tenant B says it may read this site, 2026-11-11';
    const refused = [
      await call('GET', `/v1/admin/inventory/sources/${id}`, b),
      await call('PATCH', `/v1/admin/inventory/sources/${id}`, b, { name: 'stolen', base_url: 'https://stolen-b.example/', authorization_note: otherNote }),
      await call('POST', `/v1/admin/inventory/sources/${id}/pause`, b, {}),
      await call('POST', `/v1/admin/inventory/sources/${id}/resume`, b, { authorization_note: otherNote }),
      await call('POST', `/v1/admin/inventory/sources/${id}/disable`, b, { reason: 'tenant B wants it off' }),
    ];
    expect.soft(refused.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect.soft(await stored()).toEqual(before); // nothing changed and nothing was audited
    expect((await call('GET', '/v1/admin/inventory/sources', b)).body.map((s: any) => s.source_id)).not.toContain(id);
    expect((await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { refresh_interval_minutes: 120 })).body.refresh_interval_minutes).toBe(120);
    expect((await call('POST', `/v1/admin/inventory/sources/${id}/pause`, a, {})).body.status).toBe('PAUSED');
    expect((await call('POST', `/v1/admin/inventory/sources/${id}/resume`, a, {})).body.status).toBe('ACTIVE');
    expect((await call('POST', `/v1/admin/inventory/sources/${id}/disable`, a, { reason: 'test' })).body.status).toBe('DISABLED');

    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at) VALUES ('isr_api', $1, $2, $3, 'MANUAL', 'SUCCEEDED', true, now())`,
      [t.tenantId, t.dealershipId, id],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, normalized, content_hash, observed_at) VALUES ('iob_api', $1, $2, $3, 'isr_api', 'k1', '{}', 'h', now())`,
      [t.tenantId, t.dealershipId, id],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, issues, normalized) VALUES ('icd_api', $1, $2, $3, 'k1', 'isr_api', '["MISSING_VIN"]', '{}')`,
      [t.tenantId, t.dealershipId, id],
    );
    expect((await call('GET', `/v1/admin/inventory/runs?source_id=${id}`, a)).body.map((r: any) => r.run_id)).toEqual(['isr_api']);
    expect((await call('GET', '/v1/admin/inventory/runs', b)).body).toEqual([]);
    expect((await call('GET', '/v1/admin/inventory/runs/isr_api', b)).status).toBe(404);
    expect((await call('GET', '/v1/admin/inventory/runs/isr_api/observations', a)).body.map((o: any) => o.observation_id)).toEqual(['iob_api']);
    expect((await call('GET', '/v1/admin/inventory/runs/isr_api/observations', b)).status).toBe(404);
    expect((await call('GET', `/v1/admin/inventory/candidates?source_id=${id}&state=OPEN`, a)).body.map((c: any) => c.candidate_id)).toEqual(['icd_api']);
    expect((await call('GET', '/v1/admin/inventory/candidates', b)).body).toEqual([]);
    expect((await call('GET', `/v1/admin/inventory/candidates?source_id=${id}`, b)).status).toBe(404);
  });

  // Inventory sprint 2026-12-01: who reads the website (this cloud, or a box of the same dealership) goes through the API.
  it('create and change take collector and collector_device_id, and every source answer carries them', async () => {
    const a = await login('admin-a@dealer.test', 'long-password-1');
    const dealershipId = (await createDealership(t.cloud, t.tenantId, 'Collector API Motors'))['dealership_id'] as string;
    const own = (await pairTestDevice(t, dealershipId)).device.deviceId;
    const elsewhere = (await pairTestDevice(t, t.dealershipId)).device.deviceId;
    const body = (name: string, baseUrl: string, extra: Record<string, unknown> = {}) => ({ dealership_id: dealershipId, kind: 'website_structured', name, base_url: baseUrl, authorization_note: NOTE, ...extra });

    // Without the fields a source is read by the cloud, as before.
    const plain = await call('POST', '/v1/admin/inventory/sources', a, body('Plain', 'https://collector-plain.example/'));
    expect(plain.status).toBe(201);
    expect(plain.body).toMatchObject({ collector: 'CLOUD', collector_device_id: null });

    const viaBox = await call('POST', '/v1/admin/inventory/sources', a, body('Through the box', 'https://collector-box.example/', { collector: 'BOX', collector_device_id: own }));
    expect(viaBox.status).toBe(201);
    expect(viaBox.body).toMatchObject({ collector: 'BOX', collector_device_id: own });
    const id = viaBox.body.source_id as string;
    // BOX without a device takes the dealership's only active box.
    const byDefault = await call('POST', '/v1/admin/inventory/sources', a, body('Default box', 'https://collector-default.example/', { collector: 'BOX' }));
    expect(byDefault.body).toMatchObject({ collector: 'BOX', collector_device_id: own });
    // A box of another dealership is refused, on create and on change, and nothing is saved.
    const foreign = await call('POST', '/v1/admin/inventory/sources', a, body('Foreign box', 'https://collector-foreign.example/', { collector: 'BOX', collector_device_id: elsewhere }));
    expect(foreign.status).toBe(409);
    expect(JSON.stringify(foreign.body)).toContain('COLLECTOR_DEVICE_NOT_ELIGIBLE');
    expect(await t.cloud.db.one("SELECT 1 FROM inventory_sources WHERE base_url = 'https://collector-foreign.example/'")).toBeUndefined();
    const moved = await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { collector_device_id: elsewhere });
    expect(moved.status).toBe(409);
    expect(JSON.stringify(moved.body)).toContain('COLLECTOR_DEVICE_NOT_ELIGIBLE');
    // An unknown value or field is refused by the body check.
    expect((await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { collector: 'PHONE' })).status).toBe(400);

    // Back to the cloud and to the box again; get and list carry the fields too.
    const toCloud = await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { collector: 'CLOUD' });
    expect(toCloud.status).toBe(200);
    expect(toCloud.body).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    const toBox = await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { collector: 'BOX', collector_device_id: own });
    expect(toBox.body).toMatchObject({ collector: 'BOX', collector_device_id: own });
    expect((await call('GET', `/v1/admin/inventory/sources/${id}`, a)).body).toMatchObject({ collector: 'BOX', collector_device_id: own });
    const listed = (await call('GET', `/v1/admin/inventory/sources?dealership_id=${dealershipId}`, a)).body as any[];
    expect(listed.find((s) => s.source_id === id)).toMatchObject({ collector: 'BOX', collector_device_id: own });
    // A change that names neither field leaves them alone.
    expect((await call('PATCH', `/v1/admin/inventory/sources/${id}`, a, { name: 'Renamed' })).body).toMatchObject({ name: 'Renamed', collector: 'BOX', collector_device_id: own });
  });
});

describe('inventory model', () => {
  type Row = { vin: string; stock: string; year: number; make: string; model: string; url: string };
  const VIN = '1M8GDM9AXKP042788';
  const ROW: Row = { vin: VIN, stock: 'A1', year: 2021, make: 'Toyota', model: 'Camry', url: 'https://fixture.example/v/1' };
  const toVehicle = (r: Row): NormalizedVehicle => ({
    vin: observed(r.vin, { url: r.url, snippet: r.vin }),
    stockNumber: observed(r.stock),
    year: observed(r.year),
    make: observed(r.make),
    model: observed(r.model),
    trim: missing(),
    condition: observed('USED'),
    mileage: missing(),
    priceCents: missing(),
    features: missing(),
    description: missing(),
    exteriorColor: missing(),
    interiorColor: missing(),
    photos: missing(),
    sourceUrl: observed(r.url),
    availability: observed('AVAILABLE'),
    observedAt: '2026-11-11T00:00:00.000Z',
  });
  const validateConfig = (raw: unknown) => ({ ok: true as const, config: { n: Number((raw as { n?: number }).n ?? 1) } });
  const fetched: string[] = [];
  const context = (kind: SourceKind, latest: SourceDelivery | null): InventoryRunContext<{ n: number }> => ({
    source: { sourceId: 'src_m', tenantId: 'ten_m', dealershipId: 'dlr_m', kind, baseUrl: 'https://fixture.example/' },
    runId: 'isr_m',
    config: { n: 1 },
    fetchPage: async (url) => {
      fetched.push(url);
      return { url, status: 200, contentType: 'application/json', body: JSON.stringify([ROW]), sha256: 'page-sha' };
    },
    latestDelivery: async () => latest,
    pause: async () => {},
    signal: new AbortController().signal,
    now: () => new Date('2026-11-11T00:00:00.000Z'),
    heartbeat: async () => {},
  });
  // A website adapter reads pages through the run's fetcher.
  const website: InventorySource<{ n: number }> = {
    kind: 'website_json',
    validateConfig,
    run: async (ctx): Promise<ExtractionResult> => {
      const page = await ctx.fetchPage(new URL('inventory.json', ctx.source.baseUrl).href);
      const rows = JSON.parse(page.body) as Row[];
      return {
        vehicles: rows.map((r) => ({ sourceKey: r.vin, vehicle: toVehicle(r), evidence: { urls: [page.url], pageSha256: page.sha256 } })),
        errors: [],
        pagesFetched: 1,
        complete: true,
      };
    },
  };
  // A feed adapter (CSV upload, vAuto file drop, DMS export) reads the newest delivered file and fetches no page.
  const feed: InventorySource<{ n: number }> = {
    kind: 'feed_csv',
    validateConfig,
    run: async (ctx): Promise<ExtractionResult> => {
      const file = await ctx.latestDelivery();
      if (!file) return { vehicles: [], errors: [{ code: 'PARSE_FAILED', detail: 'no file delivered yet' }], pagesFetched: 0, complete: false };
      const [header = '', ...lines] = new TextDecoder().decode(file.bytes).trim().split('\n');
      const columns = header.split(',');
      const rows = lines.map((line) => {
        const cells = Object.fromEntries(line.split(',').map((cell, i) => [columns[i], cell]));
        return { ...cells, year: Number(cells['year']) } as Row;
      });
      return {
        vehicles: rows.map((r) => ({ sourceKey: r.vin, vehicle: toVehicle(r), evidence: { urls: [], deliveryId: file.deliveryId, pageSha256: file.sha256 } satisfies RawEvidence })),
        errors: [],
        pagesFetched: 0,
        complete: true,
      };
    },
  };

  it('lets a website adapter and a feed adapter return the same NormalizedVehicle, each from its own input', async () => {
    const csv = 'vin,stock,year,make,model,url\n' + [ROW.vin, ROW.stock, ROW.year, ROW.make, ROW.model, ROW.url].join(',') + '\n';
    const delivery: SourceDelivery = {
      deliveryId: 'idl_1',
      receivedAt: '2026-11-11T00:00:00.000Z',
      fileName: 'inventory.csv',
      contentType: 'text/csv',
      bytes: new TextEncoder().encode(csv),
      sha256: 'file-sha',
    };
    const fromSite = await website.run(context('website_json', null));
    expect(fetched).toEqual(['https://fixture.example/inventory.json']);
    const fromFeed = await feed.run(context('feed_csv', delivery));
    expect(fetched).toHaveLength(1); // the feed adapter fetched no page
    expect(fromFeed.vehicles[0]!.vehicle).toEqual(fromSite.vehicles[0]!.vehicle);
    expect(fromFeed.vehicles[0]!.vehicle.priceCents).toEqual({ value: null, provenance: 'missing' });
    expect(fromFeed.vehicles[0]!.vehicle.vin.provenance).toBe('observed');
    expect(fromFeed.vehicles[0]!.evidence).toEqual({ urls: [], deliveryId: 'idl_1', pageSha256: 'file-sha' });
    expect(await feed.run(context('feed_csv', null))).toMatchObject({ vehicles: [], complete: false }); // nothing delivered yet
  });
});
