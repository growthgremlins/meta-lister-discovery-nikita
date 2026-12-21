import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { createJsonSource } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { createSafeFetcher, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { runInventorySync, setSourceSyncRules, type SyncHooks, type SyncResult } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser } from '../src/cloud/services/tenancy.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { IN_TRANSIT_STILL_LISTED } from '../src/cloud/dashboard/words.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * Vehicles in transit (task inv-in-transit-status), over real sync runs: a website_json source with the Dealer.com
 * config reads the trimmed real listing page whose two vehicles carry Dealer.com's "status":"in_transit_at_factory"
 * (no stock number, no odometer). They are kept as IN_TRANSIT vehicles, never IN_STOCK; one arrives (the marker goes
 * and a stock number appears) and turns IN_STOCK on the next complete run, then leaves the website and goes by the
 * normal missing rules. The page is served on 127.0.0.1 port 0 through the stub resolver and the real safe fetcher.
 * Testmarket only: nothing here reads a real dealership website or talks to Facebook.
 */

const FIXTURE = path.resolve('test/fixtures/inventory/dealer-com-in-transit');
const HOST = 'www.pilot-toyota.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const PAGE = '/all-inventory/index.htm?start=0';
const ORIGINAL = readFileSync(path.join(FIXTURE, 'site/all-inventory/index.htm/start=0.html'), 'utf8');
const DEALER_COM = JSON.parse(readFileSync(path.resolve('docs/ops/inventory-configs/dealer-com.json'), 'utf8')) as Record<string, unknown>;
const HOUR = 3_600_000;
const TACOMA = '3TYLB5JN3TT900105';
const RAV4 = '2T36CRAV7TW900104';
const MARKER = '"status":"in_transit_at_factory","statusInt":13';
const ARRIVED = '"status":"live","statusInt":1';
const ITEM_START = '{"trackingAttributes":[';

class FakeClock {
  t = Date.parse('2026-12-02T12:00:00Z');
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let clock: FakeClock;
let fetcher: SafeFetcher;
let site: DealerSite;
let plainSite: DealerSite;
let sourceId: string;
let plainDealership: string;
let plainSourceId: string;

const db = () => t.cloud.db;

/** The page's vehicle objects: [before the first, ...each vehicle, after the last]. Split at each vehicle's opening. */
function recordsOf(html: string): { head: string; items: string[] } {
  const starts: number[] = [];
  for (let at = html.indexOf(ITEM_START); at >= 0; at = html.indexOf(ITEM_START, at + 1)) starts.push(at);
  expect(starts).toHaveLength(2);
  return { head: html.slice(0, starts[0]), items: [html.slice(starts[0], starts[1]), html.slice(starts[1])] };
}

/** The page with one vehicle's object changed; fails when the change does nothing. */
function editRecord(html: string, vin: string, from: string, to: string): string {
  const { head, items } = recordsOf(html);
  const at = items.findIndex((item) => item.includes(`"vin":"${vin}"`));
  expect(at).toBeGreaterThanOrEqual(0);
  const changed = items[at]!.split(from).join(to);
  expect(changed).not.toBe(items[at]);
  items[at] = changed;
  return head + items.join('');
}

/** The page without the Tacoma (the first vehicle object), and a total that says so. */
function withoutTacoma(html: string): string {
  const { head, items } = recordsOf(html);
  expect(items[0]).toContain(`"vin":"${TACOMA}"`);
  const page = head + items[1]!;
  expect(page).toContain('"totalCount":2');
  return page.split('"totalCount":2').join('"totalCount":1');
}

/** Serves a version of the listing page, its photos moved to the fixture host. */
function serve(on: DealerSite, html: string): void {
  const page = html.split('https://pictures.dealer.com/').join(`${on.origin}/pictures/`);
  on.replacePage(PAGE, page);
  for (const [, photo] of page.matchAll(/"uri":"[^"]*?(\/pictures\/[^"]+)"/g)) on.replacePage(photo!, `synthetic photo ${photo}`, 'image/png');
}

const sync = async (id = sourceId, hooks?: SyncHooks): Promise<SyncResult> => {
  clock.t += HOUR;
  return runInventorySync(t.cloud, id, 'MANUAL', { fetcher, clock, adapters: { website_json: createJsonSource() }, ...(hooks ? { hooks } : {}) });
};

const vehicle = async (vin: string, dealershipId = t.dealershipId): Promise<Row> =>
  (await db().one('SELECT vehicle_id, status, stock_number, mileage, condition, price_cents, version FROM vehicles WHERE dealership_id = $1 AND vin = $2', [
    dealershipId,
    vin,
  ]))!;
const observation = async (runId: string, vin: string): Promise<Row> =>
  (await db().one('SELECT outcome, issues FROM inventory_observations WHERE run_id = $1 AND source_key = $2', [runId, vin]))!;
const presence = async (vin: string): Promise<string> =>
  (await db().one('SELECT s.state FROM inventory_vehicle_state s JOIN vehicles v USING (vehicle_id) WHERE v.dealership_id = $1 AND v.vin = $2', [t.dealershipId, vin]))![
    'state'
  ] as string;

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  fetcher = createSafeFetcher({ contactUrl: CONTACT, resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve, clock, allowLoopbackForTests: LOOPBACK_FOR_TESTS, totalTimeoutMs: 2000 });
  site = await serveDealerSite(FIXTURE, { host: HOST });
  plainSite = await serveDealerSite(FIXTURE, { host: HOST });
  serve(site, ORIGINAL);
  serve(plainSite, ORIGINAL);
  sourceId = (
    await createInventorySource(
      t.cloud,
      t.admin,
      { dealershipId: t.dealershipId, kind: 'website_json', name: 'Dealer.com site', baseUrl: `${site.origin}/`, authorizationNote: 'GM approved (test)', config: DEALER_COM },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
  // Gone after two complete misses with no hours to wait, so one test can show a vehicle arrive and then go.
  await setSourceSyncRules(t.cloud, t.admin, sourceId, { missingRunsForGone: 2, missingHoursForGone: 0 });

  // Another dealership's source on the same page with the config staff had before: no availability value map.
  plainDealership = (await createDealership(t.cloud, t.tenantId, 'Plain Motors'))['dealership_id'] as string;
  const { availabilityValues: _map, ...generic } = DEALER_COM;
  plainSourceId = (
    await createInventorySource(
      t.cloud,
      t.admin,
      { dealershipId: plainDealership, kind: 'website_json', name: 'Dealer.com site, no value map', baseUrl: `${plainSite.origin}/`, authorizationNote: 'GM approved (test)', config: generic },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
});

afterAll(async () => {
  await site?.close();
  await plainSite?.close();
  await t?.close();
});

// The steps run in order: each one changes the served page and syncs once or twice.
describe('in-transit vehicles over real website_json sync runs (Dealer.com config, real marker)', () => {
  it('imports both in-transit records as IN_TRANSIT vehicles with no stock number and no mileage, counted apart from held records', async () => {
    const run = await sync();
    expect(run.state).toBe('SUCCEEDED');
    expect(run.counts).toMatchObject({ records: 2, created: 2, candidates: 0, inTransit: 2 });
    for (const [vin, price] of [
      [TACOMA, 4304600],
      [RAV4, 4601300],
    ] as const) {
      expect(await vehicle(vin)).toMatchObject({ status: 'IN_TRANSIT', stock_number: null, mileage: null, condition: 'NEW', price_cents: price, version: 1 });
      expect(await observation(run.runId, vin)).toMatchObject({ outcome: 'CREATED' });
    }
    expect(Number((await db().one("SELECT count(*) AS n FROM inventory_candidates WHERE source_id = $1 AND state = 'OPEN'", [sourceId]))!['n'])).toBe(0);
  });

  it('keeps them IN_TRANSIT on an unchanged run', async () => {
    const run = await sync();
    expect(run.state).toBe('SUCCEEDED');
    expect(run.counts).toMatchObject({ created: 0, updated: 0, unchanged: 2, inTransit: 2 });
    expect((await vehicle(TACOMA))['status']).toBe('IN_TRANSIT');
  });

  it('a record that loses the marker but still has no stock number stays IN_TRANSIT, with ARRIVED_INCOMPLETE on its observation', async () => {
    serve(site, editRecord(ORIGINAL, TACOMA, MARKER, ARRIVED));
    const run = await sync();
    expect(run.state).toBe('SUCCEEDED');
    expect(run.counts).toMatchObject({ inTransit: 2 });
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_TRANSIT', stock_number: null });
    const obs = await observation(run.runId, TACOMA);
    expect(obs['issues']).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'ARRIVED_INCOMPLETE', field: 'stock_number' })]));
  });

  it('a crash while applying the arrival changes nothing, and the next complete run applies it', async () => {
    const arrived = editRecord(editRecord(ORIGINAL, TACOMA, MARKER, ARRIVED), TACOMA, `"vin":"${TACOMA}"`, `"vin":"${TACOMA}","stockNumber":"P1234"`);
    serve(site, arrived);
    const crashed = await sync(sourceId, {
      insideReconcile: (ref) => {
        if (ref.sourceKey === TACOMA) throw new Error('injected crash');
      },
    });
    expect(crashed.state).toBe('FAILED');
    expect(crashed.errorCode).toBe('RECONCILE_FAILED');
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_TRANSIT', stock_number: null, version: 1 });

    const run = await sync();
    expect(run.state).toBe('SUCCEEDED');
    expect(run.counts).toMatchObject({ updated: 1, inTransit: 1 });
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_STOCK', stock_number: 'P1234', mileage: null, version: 2 });
    expect((await vehicle(RAV4))['status']).toBe('IN_TRANSIT');
    const change = (await db().one("SELECT changes FROM vehicle_changes WHERE vehicle_id = $1 AND kind = 'UPDATED' ORDER BY at DESC LIMIT 1", [
      (await vehicle(TACOMA))['vehicle_id'],
    ]))!;
    expect(change['changes']).toMatchObject({ status: ['IN_TRANSIT', 'IN_STOCK'], stock_number: [null, 'P1234'] });
  });

  it('an IN_STOCK vehicle whose record shows the marker again turns IN_TRANSIT and keeps its stock number; without it, IN_STOCK again', async () => {
    const withStock = editRecord(ORIGINAL, TACOMA, `"vin":"${TACOMA}"`, `"vin":"${TACOMA}","stockNumber":"P1234"`);
    serve(site, withStock);
    const back = await sync();
    expect(back.counts).toMatchObject({ inTransit: 2 });
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_TRANSIT', stock_number: 'P1234' });

    serve(site, editRecord(withStock, TACOMA, MARKER, ARRIVED));
    const again = await sync();
    expect(again.counts).toMatchObject({ inTransit: 1 });
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_STOCK', stock_number: 'P1234' });
  });

  it('the arrived vehicle that leaves the website goes by the normal missing rules (SOLD); the one still in transit stays', async () => {
    serve(site, withoutTacoma(ORIGINAL));
    const first = await sync();
    expect(first.state).toBe('SUCCEEDED');
    expect(first.counts).toMatchObject({ markedMissing: 1, inTransit: 1 });
    expect(await presence(TACOMA)).toBe('MISSING');
    expect((await vehicle(TACOMA))['status']).toBe('IN_STOCK');

    const second = await sync();
    expect(second.state).toBe('SUCCEEDED');
    expect(second.counts).toMatchObject({ markedGone: 1 });
    expect(await presence(TACOMA)).toBe('GONE');
    expect((await vehicle(TACOMA))['status']).toBe('SOLD');
    expect(await vehicle(RAV4)).toMatchObject({ status: 'IN_TRANSIT', stock_number: null });
  });

  it('a gone vehicle seen again in transit comes back IN_TRANSIT, never IN_STOCK', async () => {
    serve(site, ORIGINAL);
    const run = await sync();
    expect(run.counts).toMatchObject({ restored: 1, inTransit: 2 });
    expect(await presence(TACOMA)).toBe('PRESENT');
    expect(await vehicle(TACOMA)).toMatchObject({ status: 'IN_TRANSIT', stock_number: 'P1234' });
  });

  it('a source without the value map keeps the old behaviour: the records stay held as data issues (no stock number), nothing in transit', async () => {
    const run = await sync(plainSourceId);
    expect(run.state).toBe('SUCCEEDED');
    expect(run.counts).toMatchObject({ records: 2, created: 0, candidates: 2, inTransit: 0 });
    expect(await db().one('SELECT count(*)::int AS n FROM vehicles WHERE dealership_id = $1', [plainDealership])).toEqual({ n: 0 });
    const issues = (await db().query("SELECT issues FROM inventory_candidates WHERE source_id = $1 AND state = 'OPEN'", [plainSourceId])).map((r) => r['issues']);
    expect(issues).toHaveLength(2);
    for (const list of issues) expect(list).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MISSING_STOCK_NUMBER' })]));
  });
});

// After the steps above: the Tacoma (stock P1234) and the RAV4 (no stock number) are both IN_TRANSIT.
describe('the dashboard shows in-transit vehicles apart (inv-in-transit-status)', () => {
  const PASSWORD = 'fixture-staff-password-1';
  let server: CloudServer;
  let owner: { client: CookieClient; csrf: string };
  let tacomaListing: string;

  const csrfFrom = (html: string): string => {
    const match = /name="csrf" value="([^"]+)"/.exec(html);
    if (!match) throw new Error('no csrf field on the page');
    return match[1]!;
  };
  const page = async (urlPath: string) => {
    const res = await owner.client.request(urlPath);
    return { status: res.status, body: await res.text() };
  };

  beforeAll(async () => {
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    // TEST FIXTURE: a staff member with a labelled fixture password.
    const email = 'in-transit-staff@dashboard.test';
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'tenant_admin', password: PASSWORD });
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf: csrfFrom(form.body), next: '' });
    expect(res.status).toBe(303);
    owner = { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };

    // A listing of the Tacoma that went LIVE while it was in stock, before the website showed it in transit again.
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    tacomaListing = 'lst_intransit_live';
    await db().query(
      `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, verified_vehicle_version)
       VALUES ($1, $2, $3, $4, $5, 'LIVE', 1)`,
      [tacomaListing, t.tenantId, t.dealershipId, account['account_id'], (await vehicle(TACOMA))['vehicle_id']],
    );
  });

  afterAll(async () => {
    await server?.close();
  });

  it('the vehicles page badges them "In transit" and filters by status', async () => {
    const all = await page('/admin/vehicles');
    expect(all.status).toBe(200);
    expect(all.body).toContain('In transit');
    const inTransit = await page('/admin/vehicles?status=IN_TRANSIT');
    expect(inTransit.body).toContain(TACOMA);
    expect(inTransit.body).toContain(RAV4);
    const inStock = await page('/admin/vehicles?status=IN_STOCK');
    expect(inStock.status).toBe(200);
    expect(inStock.body).not.toContain(TACOMA);
    expect(inStock.body).not.toContain(RAV4);
    // An unknown filter is ignored, never echoed.
    const unknown = await page('/admin/vehicles?status=%3Cscript%3E');
    expect(unknown.status).toBe(200);
    expect(unknown.body).not.toContain('<script>');
    expect(unknown.body).toContain(RAV4);
  });

  it('a vehicle page says it cannot be published yet, keeps its status on save, and flags a listing that is still live', async () => {
    const rav4 = (await vehicle(RAV4))['vehicle_id'] as string;
    const detail = await page(`/admin/vehicles/${rav4}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toContain('In-transit vehicles cannot be published until the website shows them in stock.');
    expect(detail.body).not.toContain('Publish to this account');
    expect(detail.body).toContain('<option value="IN_TRANSIT" selected>');

    const saved = await owner.client.postForm(`/admin/vehicles/${rav4}`, { csrf: owner.csrf, price_dollars: '45000', mileage: '', description: 'On its way', status: 'IN_TRANSIT' });
    expect(saved.status).toBe(303);
    expect(await vehicle(RAV4)).toMatchObject({ status: 'IN_TRANSIT', price_cents: 4_500_000, stock_number: null });

    const tacoma = (await vehicle(TACOMA))['vehicle_id'] as string;
    const withListing = await page(`/admin/vehicles/${tacoma}`);
    expect(withListing.body).toContain(esc(IN_TRANSIT_STILL_LISTED));
    const listings = await page('/admin/listings');
    expect(listings.body).toContain(esc(IN_TRANSIT_STILL_LISTED));
    expect((await db().one('SELECT status FROM listings WHERE listing_id = $1', [tacomaListing]))!['status']).toBe('LIVE');
  });

  it('a vehicle that is not in transit cannot be saved as in transit by staff', async () => {
    const target = (await addTestVehicle(t, t.dealershipId))['vehicle_id'] as string;
    const res = await owner.client.postForm(`/admin/vehicles/${target}`, { csrf: owner.csrf, price_dollars: '1000', mileage: '10', description: '', status: 'IN_TRANSIT' });
    expect(res.status).toBe(400);
    expect((await db().one('SELECT status, version FROM vehicles WHERE vehicle_id = $1', [target]))).toEqual({ status: 'IN_STOCK', version: 1 });
  });

  it('the inventory page has an "In transit" filter, and the source page counts in-transit records apart from data issues', async () => {
    const filtered = await page('/admin/inventory?filter=in_transit');
    expect(filtered.status).toBe(200);
    expect(filtered.body).toContain(TACOMA);
    expect(filtered.body).toContain(RAV4);
    const source = await page(`/admin/inventory/sources/${sourceId}`);
    expect(source.status).toBe(200);
    expect(source.body).toContain('<th>In transit</th><th>Data issues</th>');
  });
});
