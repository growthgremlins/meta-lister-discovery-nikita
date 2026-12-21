import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { createJsonSource } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { vinCheckDigit } from '../src/cloud/inventory/normalize/index.js';
import { inventorySyncFor } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { principalForUser } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { DashboardViewer } from './helpers/dashboard.js';
import { SUMMIT_JSON_CONFIG } from './helpers/dealer-site-configs.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';
import { scanForSecrets } from './helpers/secret-scan.js';
import { adminCall, sleep, Stack } from './helpers/stack.js';
import { WorkerBox } from './helpers/worker-box.js';

/*
 * E2E-1: from a dealership's own website to testmarket listings, for two dealerships in two tenants, on the real
 * stack: the cloud server (with its inventory sync and listing planner), a real worker process per dealership box,
 * each with its own persistent Chromium profile, and testmarket behind a fault proxy. The dealer websites are the
 * synthetic fixtures under test/fixtures/dealer-sites (original content), served on 127.0.0.1 port 0 and reached
 * through the stub resolver and the real safe fetcher. Nothing here touches Facebook or any real website.
 *
 * Every gate is recorded PASS/FAIL with its real counts in the run's evidence folder (evidence/runs/<run>/summary.md).
 * TESTMARKET ONLY: this proves the controlled test app, not live Marketplace publishing (O01/O02 stay closed).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const LEASES = { claimLeaseSeconds: 10, sendLeaseSeconds: 20 };
const RIDGELINE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const SUMMIT = path.resolve('test/fixtures/dealer-sites/summit-cars');
const HOST = 'www.ridgeline-motors.test';
const SUMMIT_HOST = 'www.summit-cars.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';

/** TEST FIXTURES: staff and testmarket identities of the two synthetic dealerships (owned test data only). */
const A_ADMIN = { email: 'gm@ridgeline-motors.test', password: 'e2e-ridgeline-gm-password-1' };
const B_ADMIN = { email: 'gm@summit-cars.test', password: 'e2e-summit-gm-password-1' };
const SUE = { username: 'sue.summit', password: 'e2e-sue-password-1', displayName: 'Sue Summit' };
const SAM_USERNAME = 'sam.seller';

const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  tacoma: '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
  f150: '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
  equinox: '/inventory/certified-2020-chevrolet-equinox-lt-2GNAXUEV0L6123456/',
  rogue: '/inventory/used-2018-nissan-rogue-sv-5N1AT2MV7JC812345/',
};
const VIN = {
  outback: '4S4BSANC6K3212345',
  tacoma: '3TMCZ5AN1NM412345',
  f150: '1FTFW1E85RFA12345',
  cx5: 'JM3KFBCM1M0412345',
  equinox: '2GNAXUEV0L6123456',
  crv: '7FARW2H5XLE012345',
};

const SUMMIT_PHOTOS = ['sc2001-1', 'sc2001-2', 'sc2001-3', 'sc2002-1', 'sc2003-1', 'placeholder', 'sc2004-1', 'sc2005-1', 'malibu-1', 'malibu-2'];

// Fault-injection paths (same shapes as test/e2e.faults.test.ts).
const LISTINGS_POST = /^\/listings$/;
const LISTING_PAGE = /^\/listings\/tml_[a-z0-9]+$/;
const BEGIN_SEND = /^\/v1\/device\/jobs\/[^/]+\/begin-send$/;

/** The sync's and the fetcher's clock: real time plus whatever the polite delays "slept", so runs take no wall time. */
class OffsetClock {
  offset = 0;
  now = (): number => Date.now() + this.offset;
  sleep = async (ms: number): Promise<void> => {
    this.offset += ms;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The fixture sites

const photoBody = (stock: string, n: number) => `synthetic photo ${stock}/${n}`;

function serveRidgelinePhotos(site: DealerSite): void {
  for (let i = 1; i <= 9; i++) for (let n = 1; n <= 9; n++) site.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, photoBody(`RM100${i}`, n), 'image/jpeg');
}

function serveSummitPhotos(site: DealerSite): void {
  for (const name of SUMMIT_PHOTOS) site.replacePage(`/media/${name}.jpg`, `synthetic photo ${name}`, 'image/jpeg');
}

function fixtureFile(pagePath: string): string {
  const rel = pagePath.endsWith('/') ? path.join(pagePath, 'index.html') : pagePath;
  return readFileSync(path.join(RIDGELINE, 'site', rel), 'utf8');
}

/** The dealership edits one of its pages: the fixture file with one exact change, served in its place. */
function editPage(site: DealerSite, pagePath: string, ...edits: Array<(html: string) => string>): void {
  const before = fixtureFile(pagePath);
  const after = edits.reduce((html, edit) => edit(html), before);
  if (after === before) throw new Error(`edit of ${pagePath} changed nothing`);
  site.replacePage(pagePath, after);
}
const swap = (from: string, to: string) => (html: string) => {
  if (!html.includes(from)) throw new Error(`fixture text not found: ${from}`);
  return html.split(from).join(to);
};

/** Takes vehicle pages off the dealership's sitemaps (the way a sold car disappears from its website) or back. */
const SITEMAPS = ['/sitemaps/inventory.xml', '/sitemaps/pages.xml'];
const unlisted = new Set<string>();
function setListed(site: DealerSite, pagePaths: string[], listed: boolean): void {
  for (const p of pagePaths) (listed ? unlisted.delete(p) : unlisted.add(p));
  for (const map of SITEMAPS) {
    const lines = fixtureFile(map)
      .split('\n')
      .filter((line) => ![...unlisted].some((p) => line.includes(`{{origin}}${p}</loc>`)));
    site.replacePage(map, lines.join('\n'), 'application/xml; charset=utf-8');
  }
}

function validVin(prefix: string): string {
  return prefix.slice(0, 8) + vinCheckDigit(prefix)! + prefix.slice(9);
}

interface ExpectedVehicle {
  page: string;
  sourceKey: string;
  fields: Record<string, { value: Json }>;
}
function expectedOf(folder: string, site: DealerSite): { vehicles: ExpectedVehicle[]; complete: boolean; pagesFetched: number } {
  return JSON.parse(readFileSync(path.join(folder, 'expected.json'), 'utf8').split('{{origin}}').join(site.origin));
}

// ---------------------------------------------------------------------------------------------------------------
// Shared state of the one long scenario

let s: Stack;
let clock: OffsetClock;
let ridgeline: DealerSite;
let summit: DealerSite;
let staffA: StaffPrincipal;
let tokenA: string;
let sourceA: string;
let dealerA: string;
let tenantB: string;
let dealerB: string;
let staffB: StaffPrincipal;
let tokenB: string;
let sourceB: string;
let box: WorkerBox | null = null;
let viewerA: DashboardViewer | null = null;
let viewerB: DashboardViewer | null = null;
let summaryWritten = false;
const summaryLines: string[] = [];
/** Product gaps the run worked around, listed in the summary and reported as follow-ups. */
const knownGaps: string[] = [];
/** Ids the later gates and the dashboard refer to. */
const seen: { runs: string[]; firstRun?: string; failedRun?: string; listingId?: string; vehicleId?: string; heldPlanIds: string[] } = { runs: [], heldPlanIds: [] };
let proxyHitsSeen = { tm: 0, cloud: 0 };

const db = () => s.t.cloud.db;
const shotsDir = () => path.join(s.evidence.dir, 'screenshots');

/** Runs one gate: PASS with its real counts, or FAIL with the first line of the error (then the test fails). */
async function gate(id: string, title: string, fn: () => Promise<{ line: string; details?: Json }>): Promise<void> {
  try {
    const { line, details } = await fn();
    s.evidence.gate(id, title, true, { line, ...(details ?? {}) });
    summaryLines.push(`- **${id} PASS** (${title}): ${line}`);
  } catch (err) {
    const first = String((err as Error)?.message ?? err).split('\n')[0]!;
    s.evidence.gate(id, title, false, { error: first });
    summaryLines.push(`- **${id} FAIL** (${title}): ${first}`);
    throw err;
  }
}

function api(token: string, method: string, p: string, body?: unknown): Promise<Json> {
  return adminCall(s.cloud.url, token, method, p, body);
}

/** Status only, for the cross-tenant checks (adminCall throws on every non-2xx answer). */
async function rawStatus(token: string, method: string, p: string, body?: unknown): Promise<number> {
  const res = await fetch(s.cloud.url + p, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await res.arrayBuffer();
  return res.status;
}

/** Staff press "read now"; the test waits until the run and the planning after it are done. */
async function syncNow(token: string, sourceId: string, label: string): Promise<Json> {
  const started = await api(token, 'POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
  await inventorySyncFor(s.t.cloud)!.idle();
  const run = await api(token, 'GET', `/v1/admin/inventory/runs/${started.run_id}`);
  seen.runs.push(run.run_id);
  s.evidence.record(`sync.${label}`, { run_id: run.run_id, state: run.state, complete: run.complete, counts: run.counts, error_code: run.error_code });
  return run;
}

async function vehiclesOf(dealershipId: string): Promise<Json[]> {
  return db().query(
    `SELECT v.*, st.state AS inventory_state, st.source_key FROM vehicles v
     LEFT JOIN inventory_vehicle_state st ON st.vehicle_id = v.vehicle_id
     WHERE v.dealership_id = $1 ORDER BY v.created_at, v.vehicle_id`,
    [dealershipId],
  );
}

async function vehicleByVin(dealershipId: string, vin: string): Promise<Json> {
  const row = await db().one(
    `SELECT v.*, st.state AS inventory_state FROM vehicles v LEFT JOIN inventory_vehicle_state st ON st.vehicle_id = v.vehicle_id
     WHERE v.dealership_id = $1 AND v.vin = $2`,
    [dealershipId, vin],
  );
  if (!row) throw new Error(`no vehicle with VIN ${vin} in ${dealershipId}`);
  return row;
}

const activePhotos = (vehicleId: string): Promise<Json[]> =>
  db().query('SELECT * FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position', [vehicleId]);

const plansOf = (dealershipId: string): Promise<Json[]> =>
  db().query(
    `SELECT p.*, v.vin FROM listing_plans p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
     WHERE p.dealership_id = $1 ORDER BY p.created_at, p.plan_id`,
    [dealershipId],
  );

async function planFor(dealershipId: string, vin: string, intent: string, state: string): Promise<Json> {
  const plans = (await plansOf(dealershipId)).filter((p) => p['vin'] === vin && p['intent'] === intent && p['state'] === state);
  if (plans.length !== 1) throw new Error(`expected one ${state} ${intent} plan for ${vin}, found ${plans.length}`);
  return plans[0];
}

async function jobOfPlan(plan: Json): Promise<string> {
  if (!plan['operation_id']) throw new Error(`plan ${plan['plan_id']} has no operation`);
  const row = await db().one<{ job_id: string }>(
    "SELECT job_id FROM jobs WHERE operation_id = $1 AND kind <> 'VERIFY_OPERATION' ORDER BY created_at DESC LIMIT 1",
    [plan['operation_id']],
  );
  if (!row) throw new Error(`plan ${plan['plan_id']} has no job`);
  return row.job_id;
}

const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await db().one<{ n: unknown }>(sql, params))!.n);

/** Everything that a repeat import must leave alone, for one dealership. */
async function footprint(dealershipId: string): Promise<Record<string, number>> {
  const one = (sql: string) => count(sql, [dealershipId]);
  return {
    vehicles: await one('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1'),
    vehicle_versions: await one('SELECT coalesce(sum(version), 0) AS n FROM vehicles WHERE dealership_id = $1'),
    vehicle_photos: await one('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE v.dealership_id = $1'),
    vehicle_changes: await one('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1'),
    listing_plans: await one('SELECT count(*) AS n FROM listing_plans WHERE dealership_id = $1'),
    business_operations: await one('SELECT count(*) AS n FROM business_operations WHERE dealership_id = $1'),
    jobs: await one('SELECT count(*) AS n FROM jobs WHERE dealership_id = $1'),
    listings: await one('SELECT count(*) AS n FROM listings WHERE dealership_id = $1'),
    testmarket_listings: s.truth().listings.length,
  };
}

/** The testmarket oracle for one vehicle: exactly one listing, the right owner and status, the cloud's own facts. */
async function onTestmarket(dealershipId: string, vin: string, seller: string, status: 'ACTIVE' | 'SOLD'): Promise<Json> {
  const vehicle = await vehicleByVin(dealershipId, vin);
  const truth = s.truth();
  const listings = truth.listings.filter((l) => l.vin === vin);
  if (listings.length !== 1) throw new Error(`testmarket has ${listings.length} listings for ${vin}, wanted exactly 1`);
  const listing = listings[0]!;
  const owner = truth.users.find((u) => u.username === seller);
  expect(listing.ownerUserId, `owner of ${vin}`).toBe(owner?.userId);
  expect(listing.status, `status of ${vin}`).toBe(status);
  const photos = await activePhotos(vehicle['vehicle_id']);
  if (status === 'ACTIVE') {
    expect(listing.price, `price of ${vin}`).toBe(Number(vehicle['price_cents']) / 100);
    expect(listing.mileage, `mileage of ${vin}`).toBe(Number(vehicle['mileage']));
    const shas = listing.photoIds.map((id) => truth.photos.find((p) => p.photoId === id)?.sha256);
    expect(shas, `photos of ${vin}`).toEqual(photos.map((p) => p['sha256']));
  }
  const cloudListing = await db().one('SELECT * FROM listings WHERE vehicle_id = $1 AND external_listing_id = $2', [vehicle['vehicle_id'], listing.listingId]);
  if (!cloudListing) throw new Error(`the cloud has no listing for ${vin} pointing at ${listing.listingId}`);
  return { vehicle, listing, cloudListing, photos: photos.length };
}

const job = (jobId: string) => s.admin('GET', `/v1/admin/jobs/${jobId}`);
const actions = (j: Json): string[] => j.history.map((h: Json) => h.action);

async function reconcile(targetJobId: string): Promise<Json> {
  const r = await s.admin('POST', `/v1/admin/jobs/${targetJobId}/reconcile`);
  expect(r.job.kind).toBe('VERIFY_OPERATION');
  return s.waitForJob(r.job.job_id, ['VERIFIED'], 90_000);
}

/** Writes a dashboard page's visible text next to its screenshots, for reading the evidence without images. */
function saveText(name: string, text: string): void {
  writeFileSync(path.join(shotsDir(), `${name}.txt`), text);
}

const TESTMARKET_BANNER = 'Test accounts run on testmarket, our test app';

/** Opens one dashboard page at both widths, saves it, and checks it answers 200 and shows what it should. */
async function look(viewer: DashboardViewer, pathname: string, name: string, mustShow: string[]): Promise<string> {
  const view = await viewer.visit(pathname, name);
  saveText(name, view.text);
  if (view.status !== 200) throw new Error(`${pathname} answered ${view.status}`);
  // Every dashboard page carries the banner; this run has no Facebook account on, so it says testmarket is the test tool.
  const missing = [TESTMARKET_BANNER, ...mustShow].filter((text) => !view.text.includes(text));
  if (missing.length > 0) throw new Error(`${pathname} does not show ${JSON.stringify(missing)}`);
  return view.text;
}

// ---------------------------------------------------------------------------------------------------------------

describe('E2E-1: dealership websites to testmarket, two dealerships (testmarket only)', () => {
  beforeAll(async () => {
    clock = new OffsetClock();
    ridgeline = await serveDealerSite(RIDGELINE, { host: HOST });
    serveRidgelinePhotos(ridgeline);
    summit = await serveDealerSite(SUMMIT, { host: SUMMIT_HOST });
    serveSummitPhotos(summit);
    const fetcher = createSafeFetcher({
      contactUrl: CONTACT,
      resolver: dnsStub({ [HOST]: ['127.0.0.1'], [SUMMIT_HOST]: ['127.0.0.1'] }).resolve,
      clock,
      allowLoopbackForTests: LOOPBACK_FOR_TESTS,
      totalTimeoutMs: 2_000,
    });
    // Both loops are driven by the test (interval 0): the sync on "read now", the planner after each successful run.
    s = await Stack.start('inventory-e2e', LEASES, {
      inventorySync: { fetcher, clock, intervalMs: 0, adapters: { website_json: createJsonSource() } },
      listingPlanner: { intervalMs: 0 },
    });
    dealerA = s.t.dealershipId;
    const gm = await s.admin('POST', '/v1/admin/staff', { tenant_id: s.t.tenantId, email: A_ADMIN.email, role: 'tenant_admin', password: A_ADMIN.password });
    staffA = principalForUser(gm);
    tokenA = (await api('', 'POST', '/v1/admin/login', A_ADMIN)).token;
    // The listing policy defaults are conservative placeholders (D11); this run lists the whole small fixture lot.
    await setListingPolicy(s.t.cloud, staffA, dealerA, { dailyCreateCapPerAccount: 50, rampInitialDailyCap: null, maxOpenListingsPerAccount: 50 });
    await s.startWorker();
  }, 180_000);

  afterEach(() => {
    // Every fault the proxies served goes into the evidence; then no fault outlives its scenario.
    const tmHits = s.tmProxy.hits();
    const cloudHits = s.cloudProxy.hits();
    s.evidence.record('proxy.hits', { testmarket: tmHits.slice(proxyHitsSeen.tm), cloud: cloudHits.slice(proxyHitsSeen.cloud) });
    proxyHitsSeen = { tm: tmHits.length, cloud: cloudHits.length };
    s.tmProxy.clear();
    s.cloudProxy.clear();
  });

  afterAll(async () => {
    await viewerA?.close().catch(() => undefined);
    await viewerB?.close().catch(() => undefined);
    await box?.stop().catch(() => undefined);
    if (s && !summaryWritten) s.evidence.writeSummary(['', '## Gates (incomplete run)', '', ...summaryLines, '', 'Testmarket only.']);
    await s?.close();
    await ridgeline?.close();
    await summit?.close();
  }, 120_000);

  it('G1-G4: configures the Ridgeline website, extracts several vehicles and imports them normalized', async () => {
    await gate('G1', 'Website source configured', async () => {
      const created = await createInventorySource(
        s.t.cloud,
        staffA,
        { dealershipId: dealerA, kind: 'website_structured', name: 'Ridgeline Motors website', baseUrl: `${ridgeline.origin}/`, authorizationNote: NOTE, config: { minDelayMs: 250 } },
        { allowTestHosts: true },
      );
      sourceA = created['source_id'];
      // Gone after one complete run without the car (instead of two runs and 24 hours), so the scenario stays short.
      await api(tokenA, 'PUT', `/v1/admin/inventory/sources/${sourceA}/sync-rules`, { missingRunsForGone: 1, missingHoursForGone: 0 });
      const viaApi = await api(tokenA, 'GET', `/v1/admin/inventory/sources/${sourceA}`);
      expect(JSON.stringify(viaApi)).toContain(sourceA);
      const list = await api(tokenA, 'GET', '/v1/admin/inventory/sources');
      expect(list.map((r: Json) => r.source_id)).toEqual([sourceA]);
      return { line: `source ${sourceA} (website_structured) visible to the dealership's own admin; sync rules set`, details: { source_id: sourceA } };
    });

    const expected = expectedOf(RIDGELINE, ridgeline);
    let run: Json;
    await gate('G2', 'Several vehicles extracted', async () => {
      run = await syncNow(tokenA, sourceA, 'first');
      seen.firstRun = run.run_id;
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(run.counts).toMatchObject({ created: 5, soldNotImported: 1 });
      const observations = await api(tokenA, 'GET', `/v1/admin/inventory/runs/${run.run_id}/observations`);
      const keys = [...new Set(observations.map((o: Json) => o.source_key))].sort();
      expect(keys).toEqual([...new Set(expected.vehicles.map((v) => v.sourceKey))].sort());
      return { line: `run ${run.state}, ${observations.length} observations of ${keys.length} distinct vehicles, ${run.counts.pagesFetched} pages; counts ${JSON.stringify(run.counts)}`, details: { counts: run.counts } };
    });

    await gate('G3', 'Normalized inventory imported', async () => {
      const vehicles = await vehiclesOf(dealerA);
      // The new F-150 has no mileage on the site: it is a vehicle with mileage NULL (migration 0039), not a candidate.
      expect(vehicles.map((v) => v['vin']).sort()).toEqual([VIN.outback, VIN.cx5, VIN.equinox, VIN.crv, VIN.f150].sort());
      expect(vehicles.find((v) => v['vin'] === VIN.f150)).toMatchObject({ mileage: null, condition: 'NEW' });
      for (const v of vehicles) expect(v, v['vin']).toMatchObject({ version: 1, status: 'IN_STOCK', inventory_state: 'PRESENT', tenant_id: s.t.tenantId });
      return { line: `${vehicles.length} vehicles imported (version 1, IN_STOCK, PRESENT); the other records stay candidates or are sold` };
    });

    await gate('G4', 'VIN, price, mileage and photos match expected.json', async () => {
      const vehicles = await vehiclesOf(dealerA);
      let photoCount = 0;
      for (const v of vehicles) {
        const options = expected.vehicles.filter((e) => e.sourceKey === v['vin'] && e.fields['priceCents']?.value != null);
        expect(options.length, `expected entry for ${v['vin']}`).toBeGreaterThan(0);
        const photos = await activePhotos(v['vehicle_id']);
        photoCount += photos.length;
        const matches = options.some((e) => {
          const wantPhotos = (e.fields['photos']?.value ?? []) as { url: string }[];
          const shaOf = (url: string) => {
            const m = /\/media\/inventory\/(RM\d+)\/(\d+)\.jpg$/.exec(url);
            return m ? sha256Hex(photoBody(m[1]!, Number(m[2]))) : null;
          };
          return (
            v['vin'] === e.fields['vin']!.value &&
            Number(v['price_cents']) === e.fields['priceCents']!.value &&
            (v['mileage'] === null ? null : Number(v['mileage'])) === e.fields['mileage']!.value &&
            JSON.stringify(photos.map((p) => [p['source_url'], p['sha256'], p['content_type']])) ===
              JSON.stringify(wantPhotos.map((w) => [w.url, shaOf(w.url), 'image/jpeg']))
          );
        });
        if (!matches) {
          throw new Error(
            `${v['vin']} differs from expected.json: price ${v['price_cents']}, mileage ${v['mileage']}, photos ${JSON.stringify(photos.map((p) => p['source_url']))}`,
          );
        }
      }
      return { line: `${vehicles.length} vehicles and ${photoCount} photos match expected.json (VIN, price, mileage, photo URL, sha256, type)` };
    });
  }, 180_000);

  it('G5-G7: plans the listings, the worker publishes them, the testmarket oracle confirms each one', async () => {
    await gate('G5', 'Listings planned', async () => {
      const plans = await plansOf(dealerA);
      // The new vehicle without a mileage is held (the source rule listNewWithoutMileage is off by default).
      expect(plans.map((p) => `${p['vin']}:${p['intent']}:${p['state']}`).sort()).toEqual(
        [...[VIN.outback, VIN.cx5, VIN.equinox, VIN.crv].map((vin) => `${vin}:CREATE:QUEUED`), `${VIN.f150}:CREATE:HELD`].sort(),
      );
      const queued = plans.filter((p) => p['state'] === 'QUEUED');
      for (const p of queued) expect(p['account_id']).toBe(s.accountId);
      expect(plans.find((p) => p['vin'] === VIN.f150)!['hold_reasons']).toEqual(['MILEAGE_MISSING']);
      return { line: `${queued.length} CREATE plans QUEUED on the dealership's one ready account; the new vehicle without a mileage is HELD (MILEAGE_MISSING)` };
    });

    await gate('G6', 'Executed through the testmarket workflow', async () => {
      const plans = (await plansOf(dealerA)).filter((p) => p['state'] !== 'HELD');
      const jobs: Json[] = [];
      for (const plan of plans) jobs.push(await s.waitForJob(await jobOfPlan(plan), ['VERIFIED'], 150_000));
      for (const j of jobs) expect(j).toMatchObject({ kind: 'CREATE_LISTING', device_id: s.deviceId, account_id: s.accountId, attempt_no: 1 });
      return { line: `${jobs.length} CREATE_LISTING jobs VERIFIED on the box's worker, each on its first attempt` };
    });

    await gate('G7', 'Independently verified with the testmarket oracle', async () => {
      let photos = 0;
      for (const vin of [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv]) {
        const r = await onTestmarket(dealerA, vin, SAM_USERNAME, 'ACTIVE');
        expect(r.cloudListing['status']).toBe('LIVE');
        photos += r.photos;
        seen.listingId ??= r.cloudListing['listing_id'];
        seen.vehicleId ??= r.vehicle['vehicle_id'];
      }
      const settle = await planListings(s.t.cloud, dealerA);
      const plans = await plansOf(dealerA);
      expect(plans.map((p) => p['state']).sort()).toEqual(['DONE', 'DONE', 'DONE', 'DONE', 'HELD']); // HELD: the new F-150 without a mileage
      expect(s.truth().listings).toHaveLength(4);
      return { line: `testmarket store holds exactly 4 ACTIVE listings owned by ${SAM_USERNAME}, price/mileage/${photos} photo hashes equal to the cloud; ${settle.settled.length} plans settled DONE` };
    });
  }, 600_000);

  it('G8: a price change and a removed car are found by the next read and reach testmarket', async () => {
    await gate('G8', 'Price change and removal detected, updated and retired', async () => {
      editPage(ridgeline, V.outback, swap('"price": "24995"', '"price": "23995"'));
      setListed(ridgeline, [V.cx5], false);
      const run = await syncNow(tokenA, sourceA, 'price-and-removal');
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(run.counts).toMatchObject({ created: 0, markedGone: 1 });
      expect(run.counts.updated).toBeGreaterThanOrEqual(1);
      const outback = await vehicleByVin(dealerA, VIN.outback);
      expect(outback).toMatchObject({ version: 2, price_cents: 2_399_500 });
      expect((await vehicleByVin(dealerA, VIN.cx5))['inventory_state']).toBe('GONE');
      const update = await s.waitForJob(await jobOfPlan(await planFor(dealerA, VIN.outback, 'UPDATE', 'QUEUED')), ['VERIFIED'], 120_000);
      const retire = await s.waitForJob(await jobOfPlan(await planFor(dealerA, VIN.cx5, 'RETIRE', 'QUEUED')), ['VERIFIED'], 120_000);
      expect(update.kind).toBe('UPDATE_LISTING');
      expect(retire.kind).toBe('RETIRE_LISTING');
      const o = await onTestmarket(dealerA, VIN.outback, SAM_USERNAME, 'ACTIVE');
      expect(o.listing.price).toBe(23_995);
      const c = await onTestmarket(dealerA, VIN.cx5, SAM_USERNAME, 'SOLD');
      expect(c.cloudListing['status']).toBe('RETIRED');
      return {
        line: `run counts updated ${run.counts.updated}, markedGone ${run.counts.markedGone}; UPDATE_LISTING and RETIRE_LISTING VERIFIED; testmarket: Outback 23995 ACTIVE, CX-5 SOLD`,
        details: { counts: run.counts },
      };
    });
  }, 300_000);

  it('G9: the dashboard shows sources, runs, vehicles, plans, listings and exceptions (1280 and 390 px)', async () => {
    await gate('G9', 'Dashboard shows the inventory pipeline', async () => {
      viewerA = await DashboardViewer.open(s.cloud.url, A_ADMIN, shotsDir());
      const outback = await vehicleByVin(dealerA, VIN.outback);
      const outbackListing = (await db().one("SELECT listing_id FROM listings WHERE vehicle_id = $1 AND status = 'LIVE'", [outback['vehicle_id']]))!;
      const pages: Array<[string, string, string[]]> = [
        ['/admin/inventory/sources', 'a-sources', ['Ridgeline Motors website']],
        [`/admin/inventory/sources/${sourceA}`, 'a-source', ['Ridgeline Motors website']],
        // The G8 run: the changed Outback, the data issues and the car sold before import.
        [`/admin/inventory/runs/${seen.runs.at(-1)}`, 'a-run', ['Every page read', 'Changed', VIN.outback, 'MISSING_PRICE', 'Sold, not imported']],
        ['/admin/inventory', 'a-inventory', [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv, '$23,995']],
        [`/admin/inventory/vehicles/${outback['vehicle_id']}`, 'a-inventory-vehicle', [VIN.outback]],
        ['/admin/inventory/issues', 'a-inventory-issues', ['MISSING_PRICE', 'INVALID_VIN', 'MISSING_VIN', 'DUPLICATE_IN_SOURCE']],
        ['/admin/vehicles', 'a-vehicles', ['Outback', 'F-150', 'not listed (new vehicle)']],
        [`/admin/vehicles/${outback['vehicle_id']}`, 'a-vehicle', [VIN.outback]],
        ['/admin/plans', 'a-plans', ['Listing plans', VIN.cx5, 'Take down', VIN.f150, 'New vehicle: the website lists no mileage.']],
        ['/admin/listings', 'a-listings', ['Subaru Outback', 'Mazda CX-5', 'Live', 'Retired', 'tml_']],
        [`/admin/listings/${outbackListing['listing_id']}`, 'a-listing', ['CREATE_LISTING', 'UPDATE_LISTING', 'Verified']],
        ['/admin/jobs', 'a-jobs', ['Create listing', 'Update listing', 'Retire listing', 'Nothing is being checked.']],
        ['/admin/exceptions', 'a-exceptions', ['Open data issues', 'DUPLICATE_IN_SOURCE', 'Nothing is being checked.']],
        [`/admin/policies/${dealerA}`, 'a-policy', ['Listing policy', 'Save policy']],
      ];
      for (const [pathname, name, mustShow] of pages) await look(viewerA, pathname, name, mustShow);
      return { line: `${pages.length} pages answered 200, showed the testmarket banner and their expected content, and were captured at 1280 and 390 px (${pages.length * 2} screenshots)` };
    });
  }, 180_000);

  it('G10: a repeat import of the unchanged site creates nothing new', async () => {
    await gate('G10', 'Repeat import is idempotent', async () => {
      await planListings(s.t.cloud, dealerA); // settles the G8 plans first, so only the repeat itself is measured
      const before = await footprint(dealerA);
      const run = await syncNow(tokenA, sourceA, 'repeat');
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(run.counts).toMatchObject({ created: 0, updated: 0, markedGone: 0, markedMissing: 0, restored: 0 });
      const again = await planListings(s.t.cloud, dealerA);
      expect(again.queued).toEqual([]);
      await sleep(2_000);
      const after = await footprint(dealerA);
      expect(after).toEqual(before);
      return { line: `run counts created 0, updated 0, markedGone 0, markedMissing 0; unchanged: ${JSON.stringify(after)}`, details: { before, after } };
    });
  }, 120_000);

  it('G11: a failing website marks nothing gone and holds retirements as SOURCE_STALE; a car read in the cut-short run is posted (#444)', async () => {
    await gate('G11', 'Website failure is held, not acted on', async () => {
      // 1. One vehicle page answers 500 while another car becomes complete: a PARTIAL read.
      ridgeline.fail(V.equinox, 500);
      editPage(ridgeline, V.tacoma, swap('"price": "Call for price"', '"price": "31500"'));
      const partial = await syncNow(tokenA, sourceA, 'one-page-500');
      expect(partial.state).toBe('PARTIAL');
      expect(partial.counts).toMatchObject({ markedMissing: 0, markedGone: 0, created: 1 });
      expect(JSON.stringify(partial)).toContain('FETCH_FAILED');
      expect((await vehicleByVin(dealerA, VIN.equinox))['inventory_state']).toBe('PRESENT');
      const tacoma = await vehicleByVin(dealerA, VIN.tacoma);
      expect(tacoma).toMatchObject({ status: 'IN_STOCK', price_cents: 3_150_000 });

      // 2. Staff mark the Outback sold; the planner holds its retirement until a good read of the whole website. The
      //    Tacoma's own page was read in this cut-short run and shows it for sale, so its create goes out (#444,
      //    isRecordFreshForCreate); a car is only taken down after a run that succeeded.
      await api(tokenA, 'PATCH', `/v1/admin/vehicles/${(await vehicleByVin(dealerA, VIN.outback))['vehicle_id']}`, { status: 'SOLD' });
      await planListings(s.t.cloud, dealerA);
      const retire = await planFor(dealerA, VIN.outback, 'RETIRE', 'HELD');
      expect(retire['hold_reasons']).toContain('SOURCE_STALE');
      const createPlan = await planFor(dealerA, VIN.tacoma, 'CREATE', 'QUEUED');
      expect(createPlan['hold_reasons'] ?? []).not.toContain('SOURCE_STALE');
      const createJob = await s.waitForJob(await jobOfPlan(createPlan), ['VERIFIED'], 120_000);
      await onTestmarket(dealerA, VIN.tacoma, SAM_USERNAME, 'ACTIVE');
      seen.heldPlanIds = [retire['plan_id']];
      const listingsBefore = s.truth().listings.length;
      const jobsBefore = await count('SELECT count(*) AS n FROM jobs WHERE dealership_id = $1', [dealerA]);

      // 3. The whole website goes down: the run fails, nothing changes, the plans stay held.
      ridgeline.down();
      const down = await syncNow(tokenA, sourceA, 'site-down');
      expect(down.state).toBe('FAILED');
      expect(down.counts ?? {}).toMatchObject({ created: 0, updated: 0, markedMissing: 0, markedGone: 0 });
      seen.failedRun = down.run_id;
      await planListings(s.t.cloud, dealerA);
      expect((await planFor(dealerA, VIN.outback, 'RETIRE', 'HELD'))['hold_reasons']).toContain('SOURCE_STALE');
      const present = await count("SELECT count(*) AS n FROM inventory_vehicle_state WHERE source_id = $1 AND state = 'PRESENT'", [sourceA]);
      expect(await count('SELECT count(*) AS n FROM jobs WHERE dealership_id = $1', [dealerA])).toBe(jobsBefore);
      expect(s.truth().listings.length).toBe(listingsBefore);
      const exceptions = await look(viewerA!, '/admin/exceptions', 'a-exceptions-site-down', ['Inventory sources that are failing or stale', 'Held listing plans', 'Failing']);
      expect(exceptions).toContain('Ridgeline Motors website');
      await look(viewerA!, '/admin/plans', 'a-plans-site-down', []);
      await look(viewerA!, `/admin/inventory/sources/${sourceA}`, 'a-source-site-down', ['Failing']);

      // 4. The website is back: the next good read releases the retirement, and it reaches testmarket.
      ridgeline.up();
      ridgeline.restore(V.equinox);
      const back = await syncNow(tokenA, sourceA, 'site-back');
      expect(back).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(back.counts).toMatchObject({ created: 0, markedGone: 0, markedMissing: 0 });
      const retireJob = await s.waitForJob(await jobOfPlan(await planFor(dealerA, VIN.outback, 'RETIRE', 'QUEUED')), ['VERIFIED'], 120_000);
      expect([createJob.kind, retireJob.kind]).toEqual(['CREATE_LISTING', 'RETIRE_LISTING']);
      await onTestmarket(dealerA, VIN.tacoma, SAM_USERNAME, 'ACTIVE');
      await onTestmarket(dealerA, VIN.outback, SAM_USERNAME, 'SOLD');
      return {
        line:
          `500 on one page: run PARTIAL (FETCH_FAILED), markedMissing 0, markedGone 0, ${present} vehicles still PRESENT; ` +
          `Tacoma (its own page read in that run, #444) CREATE VERIFIED, ACTIVE on testmarket; Outback RETIRE HELD SOURCE_STALE; ` +
          `site down: run FAILED (${down.error_code}), 0 changes, 0 new jobs, 0 new testmarket listings; Outback RETIRE still HELD SOURCE_STALE ` +
          `and shown on the exceptions page; site back: run SUCCEEDED, RETIRE VERIFIED (Outback SOLD on testmarket)`,
        details: { partial: partial.counts, down: { state: down.state, error_code: down.error_code, counts: down.counts }, back: back.counts },
      };
    });
  }, 360_000);

  it('G12: interrupted cloud and worker mid-run leave no duplicate testmarket listing', async () => {
    await gate('G12', 'Interruptions reconcile without duplicates', async () => {
      // I1: the worker (and its browser) is killed while testmarket has the listing but before the reply arrives.
      const rogueVin = validVin('5N1AT2MV7JC812345');
      editPage(ridgeline, V.rogue, swap('"vehicleIdentificationNumber": "5N1AT2MV7JC812345"', `"vehicleIdentificationNumber": "${rogueVin}"`));
      s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'hold_after_upstream', times: 1 });
      const r1 = await syncNow(tokenA, sourceA, 'interrupt-worker');
      expect(r1.counts).toMatchObject({ created: 1 });
      const killJobId = await jobOfPlan(await planFor(dealerA, rogueVin, 'CREATE', 'QUEUED'));
      await s.waitFor(
        'the create to be SENDING with its listing already on testmarket',
        async () => (await job(killJobId)).state === 'SENDING' && s.truth().listings.filter((l) => l.vin === rogueVin).length === 1,
        120_000,
      );
      await s.killWorker();
      if (process.platform === 'linux') expect(s.browserPidsForProfile()).toEqual([]);
      await s.startWorker();
      const unknown = await s.waitForJobWhere(killJobId, 'UNKNOWN after the restart', (j) => j.state === 'UNKNOWN' && j.failure_reason === 'WORKER_RESTART_AFTER_POSSIBLE_SEND', 90_000);
      expect(unknown).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
      const logged = await s.waitFor(
        'the recovery line in the worker log',
        async () =>
          readFileSync(s.workerLogPath()!, 'utf8')
            .split('\n')
            .find((line) => line.includes('"msg":"recovered unfinished attempt after restart"') && line.includes(`"job_id":"${killJobId}"`)),
        20_000,
      );
      s.evidence.record('worker.log.recovered_attempt', { line: logged });
      await sleep(3_000);
      expect((await job(killJobId)).state).toBe('UNKNOWN');
      s.tmProxy.clear();
      const v1 = await reconcile(killJobId);
      expect(v1.result).toMatchObject({ target_job_id: killJobId, present: true, matches: true });
      expect(await job(killJobId)).toMatchObject({ state: 'VERIFIED' });
      expect(actions(await job(killJobId)).at(-1)).toBe('RECONCILED_PRESENT');
      await onTestmarket(dealerA, rogueVin, SAM_USERNAME, 'ACTIVE');

      // #546: a website_structured car whose inside color name the form cannot turn into one of Facebook's colors is held
      // COLOR_NOT_KNOWN as well (#536 judges the names of every kind of source). I2 below serves the page's own mapped name.
      editPage(ridgeline, V.f150, swap('"vehicleInteriorColor": "Medium Earth Gray"', '"vehicleInteriorColor": "Medium Dark Slate"'));
      const r0 = await syncNow(tokenA, sourceA, 'unknown-color-name');
      expect(r0).toMatchObject({ state: 'SUCCEEDED', complete: true });
      await planListings(s.t.cloud, dealerA);
      expect((await planFor(dealerA, VIN.f150, 'CREATE', 'HELD'))['hold_reasons']).toEqual(['MILEAGE_MISSING', 'COLOR_NOT_KNOWN']);

      // I2: testmarket creates the listing but the reply is lost and the worker cannot look it up: UNKNOWN, reconciled.
      editPage(ridgeline, V.f150, swap('"color": "Oxford White"', '"mileageFromOdometer": { "@type": "QuantitativeValue", "value": "12", "unitCode": "SMI" }, "color": "Oxford White"'));
      s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_after_upstream', times: 1 });
      s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_before_upstream', times: 50 });
      s.tmProxy.add({ method: 'GET', path: LISTING_PAGE, mode: 'drop_before_upstream', times: 50 });
      const r2 = await syncNow(tokenA, sourceA, 'lost-reply');
      // The F-150 is already a vehicle (held for its mileage); the website now shows one, so it is updated and planned.
      expect(r2.counts).toMatchObject({ created: 0, updated: 1 });
      const lostJobId = await jobOfPlan(await planFor(dealerA, VIN.f150, 'CREATE', 'QUEUED'));
      const lost = await s.waitForJob(lostJobId, ['UNKNOWN'], 120_000);
      expect(lost).toMatchObject({ attempt_no: 1, not_sent_retries: 0, failure_reason: 'VERIFICATION_FAILED_AFTER_SEND' });
      expect(s.tmProxy.hits().some((h: Json) => h.method === 'POST' && h.path === '/listings' && h.mode === 'drop_after_upstream')).toBe(true);
      await sleep(3_000);
      expect((await job(lostJobId)).state).toBe('UNKNOWN');
      s.tmProxy.clear();
      const v2 = await reconcile(lostJobId);
      expect(v2.result).toMatchObject({ target_job_id: lostJobId, present: true, matches: true });
      expect(await job(lostJobId)).toMatchObject({ state: 'VERIFIED' });
      await onTestmarket(dealerA, VIN.f150, SAM_USERNAME, 'ACTIVE');

      // I3: the cloud's answer to begin-send is lost: the worker sends nothing and the job runs again, once.
      editPage(ridgeline, V.equinox, swap('"price": "21995.00"', '"price": "20995.00"'));
      s.cloudProxy.add({ method: 'POST', path: BEGIN_SEND, mode: 'drop_after_upstream', times: 1 });
      const r3 = await syncNow(tokenA, sourceA, 'lost-begin-send-ack');
      expect(r3.counts.updated).toBeGreaterThanOrEqual(1);
      const updateJobId = await jobOfPlan(await planFor(dealerA, VIN.equinox, 'UPDATE', 'QUEUED'));
      const updated = await s.waitForJob(updateJobId, ['VERIFIED'], 120_000);
      expect(updated).toMatchObject({ kind: 'UPDATE_LISTING', attempt_no: 2, not_sent_retries: 1, failure_reason: null });
      expect(updated.history.some((h: Json) => h.data?.outcome === 'FAILED_NOT_SENT' && h.data?.reason === 'BEGIN_SEND_UNACKED')).toBe(true);
      expect(s.cloudProxy.hits()).toEqual([{ method: 'POST', path: `/v1/device/jobs/${updateJobId}/begin-send`, mode: 'drop_after_upstream' }]);
      const e = await onTestmarket(dealerA, VIN.equinox, SAM_USERNAME, 'ACTIVE');
      expect(e.listing.price).toBe(20_995);
      expect(e.listing.version).toBe(2);

      // The oracle over everything this dealership did so far.
      const truth = s.truth();
      const perVin = new Map<string, number>();
      for (const l of truth.listings) perVin.set(l.vin, (perVin.get(l.vin) ?? 0) + 1);
      expect([...perVin.entries()].filter(([, n]) => n > 1)).toEqual([]);
      const dupOps = await db().query(
        `SELECT account_id, kind, target_key, count(*) AS n FROM business_operations WHERE kind = 'CREATE_LISTING' AND state <> 'CANCELLED'
         GROUP BY account_id, kind, target_key HAVING count(*) > 1`,
      );
      expect(dupOps).toEqual([]);
      const twiceVerified = await db().query("SELECT operation_id FROM jobs WHERE has_side_effect AND state = 'VERIFIED' GROUP BY operation_id HAVING count(*) > 1");
      expect(twiceVerified).toEqual([]);
      const twiceListed = await db().query("SELECT vehicle_id, account_id FROM listings WHERE status <> 'RETIRED' GROUP BY vehicle_id, account_id HAVING count(*) > 1");
      expect(twiceListed).toEqual([]);
      const unknownLeft = await count("SELECT count(*) AS n FROM jobs WHERE state = 'UNKNOWN'");
      expect(unknownLeft).toBe(0);
      await planListings(s.t.cloud, dealerA);
      return {
        line:
          `worker killed mid-send: UNKNOWN (WORKER_RESTART_AFTER_POSSIBLE_SEND), reconciled present, VERIFIED; lost testmarket reply: UNKNOWN ` +
          `(VERIFICATION_FAILED_AFTER_SEND), reconciled present, VERIFIED; lost begin-send answer: attempt 2 VERIFIED, not_sent_retries 1; ` +
          `oracle: ${truth.listings.length} testmarket listings for ${perVin.size} VINs, 0 duplicate listings, 0 duplicate create operations, 0 operations verified twice, 0 UNKNOWN jobs left`,
      };
    });
  }, 600_000);

  it('G13: a second dealership in another tenant, with its own box, is fully isolated', async () => {
    await gate('G13', 'Second dealership isolated', async () => {
      // Tenant B: its own tenant, dealership, admin, box and testmarket seller.
      tenantB = (await s.admin('POST', '/v1/admin/tenants', { name: 'Summit Cars Group' })).tenant_id;
      dealerB = (await s.admin('POST', '/v1/admin/dealerships', { tenant_id: tenantB, name: 'Summit Cars' })).dealership_id;
      const gm = await s.admin('POST', '/v1/admin/staff', { tenant_id: tenantB, email: B_ADMIN.email, role: 'tenant_admin', password: B_ADMIN.password });
      staffB = principalForUser(gm);
      tokenB = (await api('', 'POST', '/v1/admin/login', B_ADMIN)).token;
      s.tm.store.createUser({ username: SUE.username, password: SUE.password, displayName: SUE.displayName });
      box = await WorkerBox.pair({
        evidence: s.evidence,
        name: 'b',
        apiUrl: s.cloud.url,
        workerCloudUrl: s.cloudProxy.url,
        staffToken: tokenB,
        dealershipId: dealerB,
        marketUrl: s.tmProxy.url,
        seller: SUE,
      });
      await box.start();
      await setListingPolicy(s.t.cloud, staffB, dealerB, { dailyCreateCapPerAccount: 50, rampInitialDailyCap: null, maxOpenListingsPerAccount: 50 });
      // Created through the source service like Ridgeline's: the staff-written website_json config (offset pagination
      // of 5, item fields by dot path) is the one the adapter runs, stored as checked.
      const summitSource = await createInventorySource(
        s.t.cloud,
        staffB,
        { dealershipId: dealerB, kind: 'website_json', name: 'Summit Cars inventory feed', baseUrl: `${summit.origin}/`, authorizationNote: NOTE, config: SUMMIT_JSON_CONFIG },
        { allowTestHosts: true },
      );
      sourceB = summitSource['source_id'];
      expect(summitSource['config']).toMatchObject(SUMMIT_JSON_CONFIG);

      // B's import and listings, on B's own box and account.
      const run = await syncNow(tokenB, sourceB, 'summit-first');
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      const vehiclesB = await vehiclesOf(dealerB);
      const vinsB = vehiclesB.map((v) => v['vin']);
      expect(vinsB).toEqual(expect.arrayContaining(['JF2GTAECXK8S20010', '5YJ3E1EA9LF8S2002']));
      expect(vinsB).not.toContain('WBA8E1C50GK8S2004');
      const queued = (await plansOf(dealerB)).filter((p) => p['intent'] === 'CREATE' && p['state'] === 'QUEUED');
      expect(queued.length).toBeGreaterThanOrEqual(2);
      const jobsB: Json[] = [];
      for (const plan of queued) jobsB.push(await s.waitForJob(await jobOfPlan(plan), ['VERIFIED'], 150_000));
      for (const j of jobsB) expect(j).toMatchObject({ device_id: box!.deviceId, account_id: box!.accountId, tenant_id: tenantB });
      for (const plan of queued) await onTestmarket(dealerB, plan['vin'], SUE.username, 'ACTIVE');
      const held = (await plansOf(dealerB)).filter((p) => p['state'] === 'HELD');
      s.evidence.record('summit.import', { counts: run.counts, vehicles: vinsB, queued: queued.map((p) => p['vin']), held: held.map((p) => ({ vin: p['vin'], hold_reasons: p['hold_reasons'] })) });

      // Data: every row with a dealership belongs to that dealership's tenant; jobs run on their own dealership's box.
      const tables = await db().query<{ table_name: string }>(
        `SELECT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
         WHERE c.table_schema = current_schema() AND c.column_name IN ('tenant_id', 'dealership_id')
         GROUP BY c.table_name HAVING count(DISTINCT c.column_name) = 2 ORDER BY c.table_name`,
      );
      const mismatched: string[] = [];
      for (const { table_name } of tables) {
        if (table_name === 'dealerships') continue;
        const n = await count(`SELECT count(*) AS n FROM "${table_name}" x JOIN dealerships d ON d.dealership_id = x.dealership_id WHERE d.tenant_id <> x.tenant_id`);
        if (n > 0) mismatched.push(`${table_name}:${n}`);
      }
      expect(mismatched).toEqual([]);
      const crossJobs = await count(
        `SELECT count(*) AS n FROM jobs j JOIN accounts a ON a.account_id = j.account_id JOIN devices d ON d.device_id = j.device_id
         WHERE a.dealership_id <> j.dealership_id OR d.dealership_id <> j.dealership_id OR a.tenant_id <> j.tenant_id`,
      );
      expect(crossJobs).toBe(0);
      const crossPhotos = await count('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE p.tenant_id <> v.tenant_id');
      const crossListings = await count('SELECT count(*) AS n FROM listings l JOIN vehicles v ON v.vehicle_id = l.vehicle_id JOIN accounts a ON a.account_id = l.account_id WHERE l.tenant_id <> v.tenant_id OR l.account_id IS NOT NULL AND a.dealership_id <> l.dealership_id');
      expect([crossPhotos, crossListings]).toEqual([0, 0]);
      const runners = async (dealershipId: string) =>
        (await db().query('SELECT DISTINCT device_id, account_id FROM jobs WHERE dealership_id = $1', [dealershipId])).map((r) => `${r['device_id']}/${r['account_id']}`);
      expect(await runners(dealerA)).toEqual([`${s.deviceId}/${s.accountId}`]);
      expect(await runners(dealerB)).toEqual([`${box!.deviceId}/${box!.accountId}`]);
      const sueId = s.truth().users.find((u) => u.username === SUE.username)!.userId;
      const samId = s.truth().users.find((u) => u.username === SAM_USERNAME)!.userId;
      const ownersOf = (dealershipVins: string[]) => [...new Set(s.truth().listings.filter((l) => dealershipVins.includes(l.vin)).map((l) => l.ownerUserId))];
      const vinsA = (await vehiclesOf(dealerA)).map((v) => v['vin']);
      expect(ownersOf(vinsA)).toEqual([samId]);
      expect(ownersOf(vinsB)).toEqual([sueId]);

      // API: the other tenant's ids answer 404, reads and writes alike, both ways; lists show only one's own tenant.
      const a = await isolationProbe(tokenA, dealerA, sourceA, tenantB, tokenB);
      const b = await isolationProbe(tokenB, dealerB, sourceB, s.t.tenantId, tokenA);

      // Dashboard: the other tenant's detail pages answer 404 to each one's own staff.
      viewerB = await DashboardViewer.open(s.cloud.url, B_ADMIN, shotsDir());
      await look(viewerB, '/admin/inventory/sources', 'b-sources', ['Summit Cars inventory feed']);
      await look(viewerB, `/admin/inventory/sources/${sourceB}`, 'b-source', ['Summit Cars inventory feed']);
      await look(viewerB, '/admin/inventory', 'b-inventory', vinsB);
      await look(viewerB, '/admin/listings', 'b-listings', ['Live']);
      await look(viewerB, '/admin/jobs', 'b-jobs', ['Create listing']);
      const bText = await look(viewerB, '/admin/vehicles', 'b-vehicles', []);
      expect(bText).not.toContain('Outback');
      const pagesOf = async (dealershipId: string, sourceId: string) => {
        const v = (await vehiclesOf(dealershipId))[0]!;
        const l = (await db().one('SELECT listing_id FROM listings WHERE dealership_id = $1 LIMIT 1', [dealershipId]))!;
        const j = (await db().one('SELECT job_id FROM jobs WHERE dealership_id = $1 LIMIT 1', [dealershipId]))!;
        const r = (await db().one('SELECT run_id FROM inventory_sync_runs WHERE source_id = $1 LIMIT 1', [sourceId]))!;
        return [
          `/admin/inventory/sources/${sourceId}`,
          `/admin/inventory/runs/${r['run_id']}`,
          `/admin/inventory/vehicles/${v['vehicle_id']}`,
          `/admin/vehicles/${v['vehicle_id']}`,
          `/admin/listings/${l['listing_id']}`,
          `/admin/jobs/${j['job_id']}`,
          `/admin/policies/${dealershipId}`,
        ];
      };
      const foreignForB = await pagesOf(dealerA, sourceA);
      const foreignForA = await pagesOf(dealerB, sourceB);
      // One page per viewer, so the visits run one after another.
      const statusA: (readonly [string, number])[] = [];
      for (const p of foreignForA) statusA.push([p, await viewerA!.status(p)]);
      const statusB2: (readonly [string, number])[] = [];
      for (const p of foreignForB) statusB2.push([p, await viewerB!.status(p)]);
      expect([...statusA, ...statusB2].filter(([, st]) => st !== 404)).toEqual([]);

      // Worker logs: each box ran only its own dealership's jobs (and the positive control: it did run them).
      const finishedIn = (files: string[]) =>
        new Set(
          files.flatMap((f) =>
            readFileSync(f, 'utf8')
              .split('\n')
              .filter((line) => line.includes('"msg":"job finished"'))
              .map((line) => /"job_id":"([^"]+)"/.exec(line)?.[1])
              .filter((id): id is string => !!id),
          ),
        );
      const logsA = readdirSync(s.evidence.dir).filter((f) => /^worker-\d+\.log$/.test(f)).map((f) => path.join(s.evidence.dir, f));
      const ranA = finishedIn(logsA);
      const ranB = finishedIn(box!.logPaths());
      const jobIdsOf = async (dealershipId: string) => new Set((await db().query('SELECT job_id FROM jobs WHERE dealership_id = $1', [dealershipId])).map((r) => r['job_id'] as string));
      const ownA = await jobIdsOf(dealerA);
      const ownB = await jobIdsOf(dealerB);
      expect([...ranA].filter((id) => !ownA.has(id))).toEqual([]);
      expect([...ranB].filter((id) => !ownB.has(id))).toEqual([]);
      expect(ranA.size).toBeGreaterThan(0);
      expect(ranB.size).toBe(jobsB.length);
      return {
        line:
          `Summit run ${run.state} (counts ${JSON.stringify(run.counts)}); ${vehiclesB.length} vehicles, ${queued.length} listed on testmarket by ${SUE.username} through box B; ` +
          `${tables.length - 1} tenant+dealership tables with 0 cross-tenant rows; jobs ran only on their own box and account; ` +
          `${a.notFound + b.notFound} cross-tenant API calls answered 404 (${a.notFound} by A, ${b.notFound} by B); ${statusA.length + statusB2.length} foreign dashboard pages answered 404; ` +
          `worker logs: box A ran ${ranA.size} jobs, box B ${ranB.size}, none of the other's`,
        details: { tables: tables.map((t) => t.table_name), summit: run.counts, held: held.map((p) => ({ vin: p['vin'], hold_reasons: p['hold_reasons'] })) },
      };
    });
  }, 600_000);

  it('summary and secret scan of the whole evidence folder', async () => {
    await box?.stop();
    await s.stopWorker();
    const passed = summaryLines.filter((l) => l.includes(' PASS**')).length;
    const extra = (scan: string) => [
      '',
      '## Gates with their real counts',
      '',
      ...summaryLines,
      scan,
      '',
      '## Scope',
      '',
      `- Two dealerships in two tenants (${s.t.tenantId} and ${tenantB}), each with its own box (worker process and persistent Chromium profile) and testmarket account.`,
      '- Dealer websites: the synthetic fixtures ridgeline-motors (HTML, structured data) and summit-cars (JSON feed), served on 127.0.0.1; no real website was read.',
      `- ${passed} of the content gates passed before the secret scan.`,
      '- **Testmarket only.** This is the controlled test app, not live Marketplace publishing; O01/O02 stay closed.',
      ...(knownGaps.length > 0 ? ['', '## Known gaps worked around (follow-up issues)', '', ...knownGaps.map((g) => `- ${g}`)] : []),
    ];
    s.evidence.writeSummary(extra('- Secret scan: pending'));
    const secrets = [...s.knownSecrets(), ...(box ? box.knownSecrets() : []), A_ADMIN.password, B_ADMIN.password, SUE.password, tokenA, tokenB];
    const hashes = await s.knownSecretHashes();
    let findings: Json[] = [];
    await gate('SECRETS', 'Evidence secret scan clean', async () => {
      findings = scanForSecrets(s.evidence.dir, { knownSecrets: secrets, knownSecretHashes: hashes });
      expect(findings).toEqual([]);
      return { line: `0 findings in ${s.evidence.dir.split(path.sep).slice(-1)[0]} for ${secrets.length} known secrets and ${hashes.length} token hashes` };
    }).catch((err) => {
      s.evidence.writeSummary(extra(''));
      summaryWritten = true;
      throw err;
    });
    s.evidence.writeSummary(extra(''));
    summaryWritten = true;

    const exportTo = process.env['INVENTORY_E2E_EXPORT'];
    if (exportTo) {
      const target = path.resolve(exportTo);
      mkdirSync(target, { recursive: true });
      for (const name of ['summary.md', 'events.jsonl']) cpSync(path.join(s.evidence.dir, name), path.join(target, name));
      for (const name of readdirSync(s.evidence.dir).filter((f) => /^worker-[a-z0-9-]+\.log$/.test(f))) cpSync(path.join(s.evidence.dir, name), path.join(target, name));
      if (existsSync(shotsDir())) cpSync(shotsDir(), path.join(target, 'screenshots'), { recursive: true });
      expect(scanForSecrets(target, { knownSecrets: secrets, knownSecretHashes: hashes })).toEqual([]);
    }
  }, 120_000);
});

/**
 * One tenant's staff try the other tenant's ids: every read and write answers 404, and their own lists show only
 * their own tenant. Returns how many 404s were checked.
 */
async function isolationProbe(ownToken: string, ownDealer: string, ownSource: string, foreignTenant: string, foreignToken: string): Promise<{ notFound: number }> {
  void ownDealer;
  // The foreign tenant's ids, read through the foreign tenant's own staff (so they surely exist).
  const fSources = await api(foreignToken, 'GET', '/v1/admin/inventory/sources');
  const fSource = fSources[0].source_id as string;
  const fRun = (await api(foreignToken, 'GET', `/v1/admin/inventory/runs?source_id=${fSource}&limit=1`))[0].run_id as string;
  const fVehicle = (await api(foreignToken, 'GET', '/v1/admin/vehicles')).find((v: Json) => v.status === 'IN_STOCK').vehicle_id as string;
  const fListing = (await api(foreignToken, 'GET', '/v1/admin/listings')).find((l: Json) => l.status === 'LIVE').listing_id as string;
  const fJob = (await api(foreignToken, 'GET', '/v1/admin/jobs'))[0].job_id as string;
  const fAccount = (await api(foreignToken, 'GET', '/v1/admin/accounts'))[0].account_id as string;
  const calls: Array<[string, string, unknown?]> = [
    ['GET', `/v1/admin/inventory/sources/${fSource}`],
    ['GET', `/v1/admin/inventory/runs/${fRun}`],
    ['GET', `/v1/admin/inventory/runs/${fRun}/observations`],
    ['GET', `/v1/admin/inventory/candidates?source_id=${fSource}`],
    ['GET', `/v1/admin/jobs/${fJob}`],
    ['POST', `/v1/admin/inventory/sources/${fSource}/run`, {}],
    ['POST', `/v1/admin/inventory/sources/${fSource}/pause`, {}],
    ['PATCH', `/v1/admin/vehicles/${fVehicle}`, { price_cents: 100 }],
    ['POST', `/v1/admin/accounts/${fAccount}/ready`],
    ['POST', '/v1/admin/listings', { account_id: fAccount, vehicle_id: fVehicle }],
    ['POST', `/v1/admin/listings/${fListing}/retire`],
    ['POST', `/v1/admin/jobs/${fJob}/reconcile`],
  ];
  const wrong: string[] = [];
  for (const [method, p, body] of calls) {
    const status = await rawStatus(ownToken, method, p, body);
    if (status !== 404) wrong.push(`${method} ${p} -> ${status}`);
  }
  expect(wrong).toEqual([]);
  // Own lists hold only one's own tenant (and the own source is there: the positive control).
  const ownSources = await api(ownToken, 'GET', '/v1/admin/inventory/sources');
  expect(ownSources.map((r: Json) => r.source_id)).toEqual([ownSource]);
  for (const p of ['/v1/admin/vehicles', '/v1/admin/listings', '/v1/admin/jobs', '/v1/admin/accounts', '/v1/admin/devices', '/v1/admin/inventory/runs']) {
    const rows = await api(ownToken, 'GET', p);
    expect(rows.length, `${p} is not empty`).toBeGreaterThan(0);
    expect(rows.filter((r: Json) => r.tenant_id === foreignTenant), `${p} shows the other tenant`).toEqual([]);
  }
  return { notFound: calls.length };
}
