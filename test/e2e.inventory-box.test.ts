import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import type { InventoryPreview } from '../src/cloud/inventory/preview/index.js';
import { inventorySyncFor } from '../src/cloud/inventory/sync/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { BOX_PRESENCE_MS, BOX_RESULT_GRACE_MS, BoxFetchBroker } from '../src/cloud/services/box-fetch.js';
import { assignSourceToBox, createInventorySource, updateInventorySource } from '../src/cloud/services/inventory-sources.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { PUBLIC_KEY_FILE } from '../src/inventory-agent/identity.js';
import { generateEd25519, sha256Hex, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import { INVENTORY_ROUTES, type FetchRequest, type FetchResultBody } from '../src/shared/inventory-protocol.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import { InventoryAgentKeyRegistrar } from '../src/worker/inventory_agent_key.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, type DashboardSession } from './helpers/enrollment.js';
import {
  agentToken,
  BoxAgent,
  BrokerTestClock,
  canRunHeaded,
  DEVICE_API_HEADERS,
  httpJson,
  listingHtml,
  listingPath,
  makeVehicle,
  photoBytes,
  photoPath,
  pollBody,
  pollOnce,
  postResult,
  registerAgentKey,
  SimClock,
  startDealerWeb,
  until,
  vehiclePagePath,
  type DealerWeb,
  type LotVehicle,
} from './helpers/inventory-box.js';

/*
 * Inventory collection through the dealership box, every real piece together (workstream G, independent QA):
 *
 *   synthetic Dealer.com-style website + photo host (loopback web servers)
 *     <- the box's inventory agent: src/inventory-agent (its own Ed25519 key, AgentCloudClient, the poll loop, the
 *        PageFetcher driving a real Chromium), signed in and polling through the real device routes
 *     <- the cloud, in process on PGlite: device-inventory-api, device-agents, BoxFetchBroker, the safe fetcher's `via`
 *        path, the website_json adapter with docs/ops/inventory-configs/dealer-com.json unchanged, the sync engine,
 *        the scheduler, the website test ("Test this website") and the listing planner.
 *
 * The cloud's fetcher here has no contact page, exactly like a production cloud that only collects through boxes, so
 * it cannot open a connection of its own; the fixture servers also refuse every client that is not a browser.
 *
 * Time: the sync and the fetcher run on SimClock (the 2-second gaps between requests cost no wall time, 24 hours are
 * skipped by hand); the broker runs on BrokerTestClock (real timers plus advance()). Both are the product's own seams.
 *
 * One long scenario; the tests depend on each other in order. Nothing here touches a real box, a real dealership
 * website or Facebook. TESTMARKET ONLY (O01/O02 stay closed).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';
const DEALER_COM = JSON.parse(readFileSync(path.resolve('docs/ops/inventory-configs/dealer-com.json'), 'utf8')) as Record<string, unknown>;
/** The cloud fetcher's time for one request; the box is given the same. */
const REQUEST_TIMEOUT_MS = 20_000;
const HOUR = 3_600_000;
const PHOTO_CAP = 20;
/** Small on purpose, so the first import needs three runs to bring every photo in. */
const PHOTOS_PER_RUN = 60;
/** With that budget: the first vehicle's 20 photos and two each for 20 more in run 1, 30 more vehicles in run 2. */
const WITH_PHOTOS_AFTER_RUN_1 = 21;
const WITH_PHOTOS_AFTER_RUN_2 = 51;

let t: TestCloud;
let server: CloudServer;
let clock: SimClock;
let brokerClock: BrokerTestClock;
let web: DealerWeb;
let headed = false;
let staff: StaffPrincipal;
let adminToken: string;
let dealer1: string;
let dealer2: string;
let device1: DevicePrincipal;
let keys1: KeyPairPem;
let device2: DevicePrincipal;
let keys2: KeyPairPem;
let stateDir: string;
let box: BoxAgent;
let sourceId: string;
const resolvedByCloud: string[] = [];
/** Requests the fixture site refused because the browser said it was headless (only the test that starts one on purpose). */
let headlessRefusals = 0;
const started = Date.now();

const db = () => t.cloud.db;
const lot = () => web.lot;
/** A vehicle row: a price, and a mileage unless the page shows the vehicle as new. */
const importable = (v: LotVehicle): boolean => typeof v.price === 'number' && (v.mileage !== undefined || v.condition === 'new');
const GM = { email: 'gm@qa-motors.test', password: 'e2e-box-gm-password-1' };
let dash: DashboardSession;

/** A dashboard button: a form POST with the session cookie and the CSRF value. Returns the status (303 when it worked). */
async function dashboardPost(urlPath: string, fields: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(server.url + urlPath, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: dash.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: dash.csrf, ...fields }).toString(),
  });
  return { status: res.status, text: await res.text() };
}
const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await db().one<{ n: unknown }>(sql, params))!.n);

async function api(method: string, urlPath: string, body?: unknown): Promise<Json> {
  const res = await httpJson(server.url, method, urlPath, adminToken, body);
  if (res.status < 200 || res.status >= 300) throw new Error(`${method} ${urlPath} answered ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const scheduler = () => inventorySyncFor(t.cloud)!;
const runRow = (runId: string): Promise<Json> => api('GET', `/v1/admin/inventory/runs/${runId}`);

/** Staff press "read now" (the scheduler's run path); resolves with the finished run. */
async function syncNow(): Promise<Json> {
  const res = await api('POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
  await scheduler().idle();
  return runRow(res.run_id);
}

interface VehicleRow {
  vehicle_id: string;
  vin: string;
  stock_number: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  mileage: number | null;
  condition: string | null;
  price_cents: number;
  description: string;
  status: string;
  version: number;
  source_url: string | null;
  inventory_state: string;
  consecutive_missing_runs: number;
  missing_since: unknown;
}

async function vehicles(dealershipId = dealer1): Promise<VehicleRow[]> {
  const rows = await db().query<VehicleRow>(
    `SELECT v.*, st.state AS inventory_state, st.consecutive_missing_runs, st.missing_since FROM vehicles v
       LEFT JOIN inventory_vehicle_state st ON st.vehicle_id = v.vehicle_id WHERE v.dealership_id = $1`,
    [dealershipId],
  );
  // Whole numbers may come back as text from the driver; compare them as numbers.
  return rows
    .map((v) => ({ ...v, price_cents: Number(v.price_cents), mileage: v.mileage === null ? null : Number(v.mileage), version: Number(v.version), consecutive_missing_runs: Number(v.consecutive_missing_runs) }))
    .sort((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0));
}

async function vehicle(vin: string): Promise<VehicleRow> {
  const row = (await vehicles()).find((v) => v.vin === vin);
  if (!row) throw new Error(`no vehicle with VIN ${vin}`);
  return row;
}

/** Everything a failed or held run must leave alone: each vehicle's inventory state, missing counters, status and version. */
async function standing(): Promise<string[]> {
  return (await vehicles()).map((v) => `${v.vin} ${v.inventory_state} runs=${v.consecutive_missing_runs} since=${v.missing_since === null ? '-' : new Date(v.missing_since as string).toISOString()} ${v.status} v${v.version} $${v.price_cents}`);
}

const activePhotos = (vehicleId: string): Promise<Json[]> =>
  db().query('SELECT position, sha256, content_type, source_url FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position', [vehicleId]);

async function vehiclesWithPhotos(): Promise<number> {
  return count(
    `SELECT count(*) AS n FROM vehicles v WHERE v.dealership_id = $1
       AND EXISTS (SELECT 1 FROM vehicle_photos p WHERE p.vehicle_id = v.vehicle_id AND p.retired_at IS NULL)`,
    [dealer1],
  );
}

/** What a run could not do with photos, for failure messages: the issues it recorded and what the box's fetcher said. */
async function photoTrouble(runId: string): Promise<string> {
  const rows = await db().query(`SELECT source_key, issues FROM inventory_observations WHERE run_id = $1 AND issues @> '[{"code": "PHOTOS_UNAVAILABLE"}]'::jsonb`, [runId]);
  return JSON.stringify({ unavailable: rows.map((r) => [r['source_key'], r['issues']]), agentFailures: box.failures, photoRequests: web.photos.requests.length });
}

const candidates = (): Promise<Json[]> => db().query('SELECT * FROM inventory_candidates WHERE source_id = $1 ORDER BY source_key', [sourceId]);

/** Starts the box's inventory agent as a box start does: the worker registers the agent's key, the agent signs in and polls. */
async function startAgent(headless = !headed): Promise<BoxAgent> {
  const agent = new BoxAgent({ cloudUrl: server.url, deviceId: device1.deviceId, stateDir, headless });
  // The worker's own module and cloud client: it reads the agent's public key file and registers it with its device token.
  const worker = new CloudClient({
    device_id: device1.deviceId,
    tenant_id: device1.tenantId,
    dealership_id: device1.dealershipId,
    cloud_url: server.url,
    private_key_pem: keys1.privateKeyPem,
    public_key_pem: keys1.publicKeyPem,
    cloud_signing_public_key_pem: t.cloud.config.signingKey.publicKeyPem,
    protocol_version: PROTOCOL_VERSION,
    paired_at: new Date().toISOString(),
  });
  const registrar = new InventoryAgentKeyRegistrar({ file: path.join(stateDir, PUBLIC_KEY_FILE), client: worker, logger: silentLogger });
  expect(await registrar.check()).toBe('SENT');
  expect(await registrar.check()).toBe('UNCHANGED');
  agent.start();
  await until('the agent to be connected', async () => {
    const row = await db().one('SELECT inventory_agent_status FROM devices WHERE device_id = $1', [device1.deviceId]);
    return agent.agent.state === 'connected' && row?.['inventory_agent_status']?.instance_id === agent.instanceId;
  });
  return agent;
}

describe('E2E: website inventory collected through the dealership box, real pieces together (testmarket only)', () => {
  beforeAll(async () => {
    headed = await canRunHeaded();
    process.stdout.write(
      headed
        ? 'INVENTORY BOX E2E: the agent browser runs HEADED; the fixture site answers 403 to HeadlessChrome\n'
        : 'INVENTORY BOX E2E: no headed browser here, the agent browser runs HEADLESS; the "403 to HeadlessChrome" rule of the fixture site is OFF (not tested)\n',
    );
    clock = new SimClock();
    brokerClock = new BrokerTestClock();
    web = await startDealerWeb({ refuseHeadless: headed });
    t = await openTestCloud();
    server = await startCloudServer({
      cloud: t.cloud,
      reaperIntervalMs: 0,
      logger: silentLogger,
      boxFetch: { broker: new BoxFetchBroker({ clock: brokerClock }), pollWaitMs: 400 },
      inventorySync: {
        // No contact page: this cloud opens no connection to a website itself. The loopback token only lets the URL
        // check accept the fixture's addresses; the box's fetcher has its own, separate allowance.
        fetcher: (wiring) =>
          createSafeFetcher({
            boxTransport: wiring.boxTransport,
            clock,
            totalTimeoutMs: REQUEST_TIMEOUT_MS,
            allowLoopbackForTests: LOOPBACK_FOR_TESTS,
            resolver: async (hostname) => {
              resolvedByCloud.push(hostname);
              throw new Error('the cloud resolves nothing in this test');
            },
          }),
        clock,
        intervalMs: 0,
        jitterMs: 0,
      },
    });
    dealer1 = t.dealershipId;
    dealer2 = (await createDealership(t.cloud, t.tenantId, 'Test Motors B'))['dealership_id'] as string;
    staff = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, role: 'tenant_admin', ...GM }));
    adminToken = (await httpJson(server.url, 'POST', '/v1/admin/login', null, GM)).body.token as string;
    dash = await dashboardSession(t.cloud, GM.email, GM.password);
    ({ device: device1, keys: keys1 } = await pairTestDevice(t, dealer1));
    ({ device: device2, keys: keys2 } = await pairTestDevice(t, dealer2));
    // One ready testmarket account on dealership 1's box, so the listing planner has somewhere to plan.
    await addTestAccount(t, device1);
    await setListingPolicy(t.cloud, staff, dealer1, { dailyCreateCapPerAccount: 100, rampInitialDailyCap: null, maxOpenListingsPerAccount: 100 });
    stateDir = mkdtempSync(path.join(os.tmpdir(), 'meta-lister-inventory-box-e2e-'));
    box = await startAgent();
  }, 180_000);

  afterAll(async () => {
    process.stdout.write(`INVENTORY BOX E2E: wall time ${Math.round((Date.now() - started) / 1000)} s\n`);
    await box?.kill().catch(() => undefined);
    await server?.close();
    await t?.close();
    await web?.close();
    if (stateDir) rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 120_000);

  it('1. "Test this website" reads the site through the box\'s browser only: robots.txt first, nothing from the cloud', async () => {
    // The source is saved the way the dashboard's add form saves it: created and paused at once (a draft). Only the
    // create itself goes through the service here, because the admin API and the dashboard (rightly) refuse a loopback
    // address and the fixture site is one; everything after it uses the real routes.
    const created = await createInventorySource(
      t.cloud,
      staff,
      // The Dealer.com config exactly as docs/ops/inventory-configs/dealer-com.json has it.
      { dealershipId: dealer1, kind: 'website_json', name: 'QA Motors website', baseUrl: `${web.site.origin}/`, authorizationNote: NOTE, config: DEALER_COM },
      { allowTestHosts: true },
    );
    sourceId = created['source_id'] as string;
    await api('POST', `/v1/admin/inventory/sources/${sourceId}/pause`, {});
    // Collected through the dealership's box: set through the admin API.
    const source = await api('PATCH', `/v1/admin/inventory/sources/${sourceId}`, { collector: 'BOX', collector_device_id: device1.deviceId });
    expect(source).toMatchObject({ collector: 'BOX', collector_device_id: device1.deviceId, kind: 'website_json', status: 'PAUSED' });
    // A draft reads nothing on a schedule and cannot be activated before its website was tested.
    expect(await scheduler().tick()).toEqual([]);
    const tooEarly = await dashboardPost(`/admin/inventory/sources/${sourceId}/activate`);
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.text).toContain('Test the website first');
    expect(web.site.requests).toEqual([]);
    // The photo host rule, and a small photo budget per run so the progressive import shows.
    await api('PUT', `/v1/admin/inventory/sources/${sourceId}/sync-rules`, { photoHosts: [web.photos.host], photoFetchesPerRun: PHOTOS_PER_RUN });

    const preview = (await api('POST', `/v1/admin/inventory/sources/${sourceId}/probe`, {})) as InventoryPreview;
    expect(preview, JSON.stringify({ result: preview.result, code: preview.code, reason: preview.reason, errors: preview.errors })).toMatchObject({ sourceId, result: 'SUPPORTED', code: null, imports: 'NONE' });
    expect(preview.vehicles).toHaveLength(lot().length);
    const first = lot()[1]!;
    expect(preview.vehicles.find((v) => v.vin === first.vin)).toMatchObject({
      vinVerdict: 'VALID',
      stockNumber: first.stock,
      year: first.year,
      make: first.make,
      model: first.model,
      trim: first.trim,
      priceCents: (first.price as number) * 100,
      mileage: first.mileage,
      photoCount: 2,
      outcome: 'VEHICLE',
    });
    expect(preview.summary.wouldImport).toBe(lot().filter(importable).length);

    // The site: robots.txt before anything else, and every request from an ordinary browser.
    expect(web.site.requests[0]!.path).toBe('/robots.txt');
    expect(web.site.requests.map((r) => r.path)).toEqual(expect.arrayContaining(['/', listingPath(0), listingPath(24), listingPath(48)]));
    for (const r of web.site.requests) {
      expect(r.userAgent, r.path).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
      if (headed) expect(r.userAgent, r.path).not.toContain('HeadlessChrome');
      expect(r.answered, r.path).not.toMatch(/^refused/);
    }
    // The cloud opened no socket to the site: each request the site saw is one the box's fetcher was handed, one for one.
    expect(web.site.requests.map((r) => r.path)).toEqual(box.served.map((r) => new URL(r.url).pathname + new URL(r.url).search));
    expect(resolvedByCloud).toEqual([]);
    // The test fetched no photo and imported nothing.
    expect(web.photos.requests).toEqual([]);
    expect(await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealer1])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1', [sourceId])).toBe(0);
    expect(await candidates()).toEqual([]);

    // Tested through the box while still a draft; now the dashboard's Activate button switches it on.
    expect((await api('GET', `/v1/admin/inventory/sources/${sourceId}`)).status).toBe('PAUSED');
    const activated = await dashboardPost(`/admin/inventory/sources/${sourceId}/activate`);
    expect(activated.status, activated.text.slice(0, 500)).toBe(303);
    expect(await api('GET', `/v1/admin/inventory/sources/${sourceId}`)).toMatchObject({ status: 'ACTIVE', collector: 'BOX', collector_device_id: device1.deviceId });
  }, 120_000);

  it('2+3. first sync: exact facts for every complete vehicle; a vehicle is planned while the first run is still RUNNING', async () => {
    // The photo host stops answering at its 31st photo: the run is then in the middle of its photo work.
    const pause = web.photos.hold((p) => p.startsWith('/p/'), 30);
    const [runId] = await scheduler().tick();
    expect(runId).toBeTruthy();
    await Promise.race([
      pause.arrived,
      scheduler()
        .idle()
        .then(async () => {
          throw new Error(`the first run ended before the photo host saw its 31st request: ${JSON.stringify(await runRow(runId!))} ${await photoTrouble(runId!)}`);
        }),
    ]);

    const running = await runRow(runId!);
    expect(running).toMatchObject({ state: 'RUNNING', trigger: 'SCHEDULED' });
    // Facts first: the run is still downloading photos, and every complete vehicle's facts are already stored, with
    // the run row's counts saying so.
    const complete = lot().filter(importable).length;
    const stored = await vehicles();
    expect(stored).toHaveLength(complete);
    expect(running.counts).toMatchObject({ records: lot().length, created: complete, candidates: lot().length - complete });
    const committed = await vehiclesWithPhotos();
    expect(committed).toBeGreaterThanOrEqual(2);
    expect(running.counts.photosDeferred).toBe(complete - committed);
    const photoReady = new Set(
      (await db().query(`SELECT DISTINCT v.vin FROM vehicles v JOIN vehicle_photos p ON p.vehicle_id = v.vehicle_id AND p.retired_at IS NULL WHERE v.dealership_id = $1`, [dealer1])).map((r) => r['vin'] as string),
    );
    expect(photoReady.size).toBe(committed);
    const withMileage = stored.filter((v) => photoReady.has(v.vin) && v.mileage !== null).length;
    expect(withMileage).toBeGreaterThanOrEqual(1);
    const plan = await planListings(t.cloud, dealer1, new Date(clock.now()));
    const plans = await db().query(`SELECT p.state, p.intent, p.hold_reasons, v.vin FROM listing_plans p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE p.dealership_id = $1`, [dealer1]);
    const queued = plans.filter((p) => p['state'] === 'QUEUED');
    // Each vehicle whose photos are in, and that has a mileage, is planned while its dealership's first import is
    // still running: the photos were committed vehicle by vehicle, not at the end of the run...
    expect(plan.queued.length).toBe(withMileage);
    expect(queued).toHaveLength(withMileage);
    for (const p of queued) expect(photoReady.has(p['vin'] as string), p['vin']).toBe(true);
    // ...and what is held is held for its own facts (no photo yet, or a new vehicle without a mileage), never for the source.
    const held = plans.filter((p) => p['state'] === 'HELD');
    expect(held).toHaveLength(complete - withMileage);
    for (const p of held) {
      if (photoReady.has(p['vin'] as string)) expect(p['hold_reasons'], p['vin']).toEqual(['MILEAGE_MISSING']);
      else expect(p['hold_reasons'], p['vin']).toContain('NO_ACTIVE_PHOTO');
      expect(p['hold_reasons'], p['vin']).not.toContain('SOURCE_STALE');
    }
    expect((await runRow(runId!)).state).toBe('RUNNING');

    pause.release();
    await scheduler().idle();
    const run = await runRow(runId!);
    const want = lot().filter(importable);
    expect(run, JSON.stringify(run)).toMatchObject({ state: 'SUCCEEDED', complete: true, error_code: null });
    expect(box.failures, await photoTrouble(runId!)).toEqual([]);
    expect(run.counts).toMatchObject({ records: lot().length, created: want.length, candidates: lot().length - want.length, errors: 0, pagesFetched: 3, markedMissing: 0, markedGone: 0 });

    // Every complete vehicle's facts are in after the first run, photos or not.
    const rows = await vehicles();
    expect(rows.map((v) => v.vin)).toEqual(want.map((v) => v.vin).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const v of want) {
      const row = rows.find((r) => r.vin === v.vin)!;
      expect(row, v.vin).toMatchObject({
        stock_number: v.stock,
        year: v.year,
        make: v.make,
        model: v.model,
        trim: v.trim,
        price_cents: (v.price as number) * 100,
        // A new vehicle the page gives no odometer reading for: no mileage, never a made-up one.
        mileage: v.mileage ?? null,
        condition: v.condition === 'new' ? 'NEW' : 'USED',
        status: 'IN_STOCK',
        inventory_state: 'PRESENT',
        tenant_id: t.tenantId,
        dealership_id: dealer1,
      });
      if (v.comments.includes('<br>')) {
        expect(row.description).toContain('COME SEE US!');
        expect(row.description).toContain('Leather Seats');
        expect(row.description).not.toMatch(/[<>]/);
      } else {
        expect(row.description, v.vin).toBe(v.comments);
      }
    }
    // The vehicle's own page, as the run read it: on the site's host. (vehicles.source_url only stores https
    // addresses and the fixture site is plain http on loopback, so the stored column cannot be checked here.)
    const observations = await db().query(`SELECT source_key, normalized FROM inventory_observations WHERE run_id = $1`, [runId]);
    expect(observations).toHaveLength(lot().length);
    for (const v of lot()) {
      const seen = observations.find((o) => o['source_key'] === v.vin);
      expect(seen?.['normalized']?.sourceUrl?.value, v.vin).toBe(`${web.site.origin}${vehiclePagePath(v)}`);
    }

    // The photo budget: the first vehicle's 20 photos, then two each for twenty more; the rest are deferred, not failed.
    expect(await vehiclesWithPhotos()).toBe(WITH_PHOTOS_AFTER_RUN_1);
    expect(run.counts.photosDeferred).toBe(want.length - WITH_PHOTOS_AFTER_RUN_1);
    expect(web.photos.served()).toHaveLength(PHOTOS_PER_RUN);

    // Nothing reached the sites except through the box's browser.
    expect(web.site.requests.length + web.photos.requests.length).toBe(box.served.length);
    expect([...web.site.requests, ...web.photos.requests].filter((r) => r.answered.startsWith('refused'))).toEqual([]);
    expect(resolvedByCloud).toEqual([]);
  }, 180_000);

  it('2. the PLEASE_CALL vehicle is held as a candidate with its reason and is not a vehicle', async () => {
    const call = lot().find((v) => v.price === 'PLEASE_CALL')!;
    const held = (await candidates()).find((c) => c['source_key'] === call.vin);
    expect(held).toMatchObject({ state: 'OPEN', vin: call.vin, stock_number: call.stock, vehicle_id: null });
    expect(held!['issues']).toEqual([{ code: 'MISSING_PRICE', field: 'price_cents' }]);
    // The reason staff read: the page gives "0" where the price with the documentary fee would be (its asking price
    // says PLEASE_CALL, which the Dealer.com type does not read); no price was made up.
    expect(held!['normalized'].priceCents).toMatchObject({ value: null, provenance: 'missing' });
    expect(held!['normalized'].priceCents.evidence).toMatchObject({ snippet: '0' });
    expect(JSON.stringify(held!['normalized'].priceCents.evidence)).toContain('trackingPricing.internetPrice');
    expect(JSON.stringify(held!['normalized'].priceCents.evidence)).toContain('ZERO_PRICE');
    expect(JSON.stringify(held!['normalized'].priceCents.evidence)).not.toContain('PLEASE_CALL');
    expect(await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1 AND vin = $2', [dealer1, call.vin])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM listing_plans p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE v.vin = $1`, [call.vin])).toBe(0);
  });

  it('2. NEW vehicles without an odometer reading are vehicles with no mileage; a USED one without a reading stays a candidate', async () => {
    const fresh = lot().filter((v) => v.condition === 'new');
    expect(fresh.length).toBeGreaterThanOrEqual(10);
    const open = await candidates();
    const rows = await vehicles();
    for (const v of fresh) {
      expect(rows.find((r) => r.vin === v.vin), v.vin).toMatchObject({ mileage: null, condition: 'NEW', status: 'IN_STOCK', inventory_state: 'PRESENT' });
      expect(open.find((c) => c['source_key'] === v.vin), v.vin).toBeUndefined();
    }
    const used = lot().find((v) => v.condition === 'used' && v.mileage === undefined && typeof v.price === 'number')!;
    const held = open.find((c) => c['source_key'] === used.vin);
    expect(held).toMatchObject({ state: 'OPEN', vehicle_id: null });
    expect(held!['issues']).toEqual([{ code: 'MISSING_MILEAGE', field: 'mileage' }]);
    expect(rows.find((r) => r.vin === used.vin)).toBeUndefined();
    // Exactly the two records that are not complete are candidates.
    expect(open).toHaveLength(2);
  });

  it('3. progressive readiness: the photos complete over the next runs, in order and up to the cap', async () => {
    const want = lot().filter(importable);
    const second = await syncNow();
    expect(second).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(box.failures, await photoTrouble(second.run_id)).toEqual([]);
    expect(second.counts).toMatchObject({ created: 0, updated: WITH_PHOTOS_AFTER_RUN_2 - WITH_PHOTOS_AFTER_RUN_1, photosDeferred: want.length - WITH_PHOTOS_AFTER_RUN_2 });
    expect(await vehiclesWithPhotos()).toBe(WITH_PHOTOS_AFTER_RUN_2);

    const third = await syncNow();
    expect(third).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(third.counts).toMatchObject({ created: 0, updated: want.length - WITH_PHOTOS_AFTER_RUN_2, photosDeferred: 0 });
    expect(await vehiclesWithPhotos()).toBe(want.length);

    let stored = 0;
    for (const v of want) {
      const row = await vehicle(v.vin);
      const photos = await activePhotos(row.vehicle_id);
      const listed = Array.from({ length: Math.min(v.photos, PHOTO_CAP) }, (_unused, i) => photoPath(v, i + 1));
      expect(
        photos.map((p) => [Number(p['position']), p['source_url'], p['sha256'], p['content_type']]),
        v.vin,
      ).toEqual(listed.map((p, i) => [i, `${web.photos.origin}${p}`, sha256Hex(photoBytes(p)), 'image/jpeg']));
      stored += photos.length;
    }
    // The vehicle that lists 22 photos carries 20; each photo was downloaded exactly once over the three runs.
    expect(await activePhotos((await vehicle(lot()[0]!.vin)).vehicle_id)).toHaveLength(PHOTO_CAP);
    expect(web.photos.served()).toHaveLength(stored);
    expect(new Set(web.photos.served().map((r) => r.path)).size).toBe(stored);
  }, 180_000);

  it('3. the planner holds a NEW vehicle without a mileage (MILEAGE_MISSING) until the source\'s rule listNewWithoutMileage is on; then its listing says 0 miles', async () => {
    const fresh = lot().filter((v) => v.condition === 'new');
    const plansOf = () =>
      db().query(
        `SELECT p.state, p.hold_reasons, p.operation_id, v.vin FROM listing_plans p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
          WHERE p.dealership_id = $1 AND p.intent = 'CREATE' AND v.vin = ANY($2)`,
        [dealer1, fresh.map((v) => v.vin)],
      );
    await planListings(t.cloud, dealer1, new Date(clock.now()));
    const heldPlans = await plansOf();
    expect(heldPlans).toHaveLength(fresh.length);
    for (const p of heldPlans) expect(p, p['vin']).toMatchObject({ state: 'HELD', hold_reasons: ['MILEAGE_MISSING'] });
    // Every used vehicle is planned by now (their photos are in).
    expect(await count(`SELECT count(*) AS n FROM listing_plans WHERE dealership_id = $1 AND intent = 'CREATE' AND state = 'QUEUED'`, [dealer1])).toBe(lot().filter(importable).length - fresh.length);

    await api('PUT', `/v1/admin/inventory/sources/${sourceId}/sync-rules`, { listNewWithoutMileage: true });
    await planListings(t.cloud, dealer1, new Date(clock.now()));
    const queued = await plansOf();
    for (const p of queued) expect(p, p['vin']).toMatchObject({ state: 'QUEUED' });
    const jobs = await db().query(`SELECT payload FROM jobs WHERE operation_id = ANY($1) AND kind = 'CREATE_LISTING'`, [queued.map((p) => p['operation_id'])]);
    expect(jobs).toHaveLength(fresh.length);
    // The package the worker would post: 0 miles, and no "Mileage:" line invented in the description.
    for (const job of jobs) {
      expect(JSON.stringify(job['payload'])).toContain('"mileage":0');
      expect(JSON.stringify(job['payload'])).not.toContain('Mileage:');
    }
    // The stored vehicle still has no mileage.
    expect((await vehicles()).filter((v) => v.mileage === null).map((v) => v.vin)).toEqual(fresh.map((v) => v.vin).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  }, 120_000);

  it('4. a second sync of an unchanged site: nothing created, nothing updated, no duplicate, no photo downloaded again', async () => {
    const before = {
      standing: await standing(),
      vehicles: await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealer1]),
      changes: await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [dealer1]),
      photos: await count('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE v.dealership_id = $1', [dealer1]),
      candidates: (await candidates()).length,
      photoRequests: web.photos.requests.length,
    };
    const run = await syncNow();
    expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(run.counts).toMatchObject({ created: 0, updated: 0, linked: 0, restored: 0, conflicts: 0, duplicates: 0, markedMissing: 0, markedGone: 0, photosDeferred: 0, unchanged: before.vehicles });
    expect({
      standing: await standing(),
      vehicles: await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealer1]),
      changes: await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [dealer1]),
      photos: await count('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE v.dealership_id = $1', [dealer1]),
      candidates: (await candidates()).length,
      photoRequests: web.photos.requests.length,
    }).toEqual(before);
    expect(await count('SELECT count(*) AS n FROM (SELECT vin FROM vehicles WHERE dealership_id = $1 GROUP BY vin HAVING count(*) > 1) d', [dealer1])).toBe(0);
  }, 120_000);

  it('5. changes: a new vehicle, a new price, a removed vehicle is MISSING after one run, GONE after two runs AND 24 hours, RESTORED when it returns', async () => {
    const repriced = lot()[1]!;
    const removed = lot()[2]!;
    const added = makeVehicle(200);
    const oldPrice = repriced.price as number;
    const beforeRepriced = await vehicle(repriced.vin);
    repriced.price = oldPrice - 500;
    lot().splice(2, 1);
    lot().push(added);

    const first = await syncNow();
    expect(first).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(first.counts).toMatchObject({ created: 1, updated: 1, markedMissing: 1, markedGone: 0, restored: 0 });
    expect(await vehicle(added.vin)).toMatchObject({ stock_number: added.stock, price_cents: (added.price as number) * 100, mileage: added.mileage, inventory_state: 'PRESENT', status: 'IN_STOCK', version: 1 });
    expect(await activePhotos((await vehicle(added.vin)).vehicle_id)).toHaveLength(2);
    const afterRepriced = await vehicle(repriced.vin);
    expect(afterRepriced).toMatchObject({ price_cents: (oldPrice - 500) * 100, version: beforeRepriced.version + 1 });
    const priceChange = await db().query(`SELECT kind, changes, from_version, to_version FROM vehicle_changes WHERE vehicle_id = $1 AND run_id = $2`, [afterRepriced.vehicle_id, first.run_id]);
    expect(priceChange).toHaveLength(1);
    expect(priceChange[0]).toMatchObject({ kind: 'UPDATED', from_version: beforeRepriced.version, to_version: beforeRepriced.version + 1, changes: { price_cents: [oldPrice * 100, (oldPrice - 500) * 100] } });
    expect(await vehicle(removed.vin)).toMatchObject({ inventory_state: 'MISSING', consecutive_missing_runs: 1, status: 'IN_STOCK' });

    // A second complete run right away: two runs, but not 24 hours. Still missing, still in stock.
    const second = await syncNow();
    expect(second).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(second.counts).toMatchObject({ created: 0, updated: 0, markedMissing: 0, markedGone: 0 });
    expect(await vehicle(removed.vin)).toMatchObject({ inventory_state: 'MISSING', consecutive_missing_runs: 2, status: 'IN_STOCK' });

    clock.jump(24 * HOUR + 60_000);
    const third = await syncNow();
    expect(third).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(third.counts).toMatchObject({ markedGone: 1, markedMissing: 0 });
    const gone = await vehicle(removed.vin);
    expect(gone).toMatchObject({ inventory_state: 'GONE', status: 'SOLD' });
    expect(await count(`SELECT count(*) AS n FROM vehicle_changes WHERE vehicle_id = $1 AND run_id = $2 AND kind = 'MARKED_GONE'`, [gone.vehicle_id, third.run_id])).toBe(1);

    lot().splice(2, 0, removed);
    const fourth = await syncNow();
    expect(fourth).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(fourth.counts).toMatchObject({ restored: 1, created: 0, markedMissing: 0, markedGone: 0 });
    expect(await vehicle(removed.vin)).toMatchObject({ inventory_state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null, status: 'IN_STOCK' });
    expect(await count(`SELECT count(*) AS n FROM vehicle_changes WHERE vehicle_id = $1 AND run_id = $2 AND kind = 'RESTORED'`, [gone.vehicle_id, fourth.run_id])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealer1])).toBe(lot().filter(importable).length);
  }, 180_000);

  describe('6. safety: a run that did not read the whole site moves nothing toward MISSING or GONE', () => {
    const notFirstPage = (p: string) => p.startsWith('/all-inventory/') && p !== listingPath(0);

    async function failedRun(kind: 'cut' | 'challenge' | 'denied' | 'truncated', wantCode: string): Promise<Json> {
      const before = await standing();
      web.site.fault(notFirstPage, kind);
      try {
        const run = await syncNow();
        // The first page was read (24 records), the rest was not: without the rule 37 vehicles would look missing.
        expect(run, JSON.stringify(run)).toMatchObject({ state: 'PARTIAL', complete: false, error_code: wantCode });
        expect(run.counts).toMatchObject({ records: 24, markedMissing: 0, markedGone: 0, created: 0 });
        expect(await standing()).toEqual(before);
        return run;
      } finally {
        web.site.clearFaults();
      }
    }

    it('the site goes down after the first page: PARTIAL, FETCH_FAILED', async () => {
      const run = await failedRun('cut', 'FETCH_FAILED');
      expect(run.error_detail).toContain('NETWORK_ERROR');
    }, 120_000);

    it('a 403 bot-challenge page on the second page: PARTIAL, BLOCKED_BY_SITE, and the site is left alone', async () => {
      const from = web.site.requests.length;
      await failedRun('challenge', 'BLOCKED_BY_SITE');
      // One challenged request, then nothing more to that host in this run.
      expect(web.site.requests.slice(from).filter((r) => r.answered === 'challenge')).toHaveLength(1);
      expect(web.site.requests.slice(from).map((r) => r.path)).toEqual([listingPath(0), listingPath(24)]);
    }, 120_000);

    it('a 403 "Access Denied" (the first real site\'s refusal) on the second page: PARTIAL, ACCESS_DENIED', async () => {
      const from = web.site.requests.length;
      await failedRun('denied', 'ACCESS_DENIED');
      expect(web.site.requests.slice(from).map((r) => r.path)).toEqual([listingPath(0), listingPath(24)]);
    }, 120_000);

    it('a page cut short in the middle of its embedded data: PARTIAL, the run says it could not read the page', async () => {
      const run = await failedRun('truncated', 'FETCH_FAILED');
      expect(run.error_detail).toContain('PARSE_FAILED');
      expect(run.error_detail).toContain('does not end');
    }, 120_000);

    it('a headless browser on the box is refused by the site (403), as on the first real site: ACCESS_DENIED, nothing marked', async (ctx) => {
      // Only where the agent's ordinary headed browser can run: otherwise the fixture's headless rule is off.
      if (!headed) return ctx.skip();
      const before = await standing();
      await box.kill();
      const headless = await startAgent(true);
      const from = web.site.requests.length;
      try {
        const run = await syncNow();
        expect(run, JSON.stringify(run)).toMatchObject({ state: 'FAILED', complete: false, error_code: 'ACCESS_DENIED' });
        expect(run.counts).toMatchObject({ records: 0, markedMissing: 0, markedGone: 0 });
        const asked = web.site.requests.slice(from);
        // One refused page, and the run stopped there: no second try, no other address.
        expect(asked.map((r) => [r.path, r.answered])).toEqual([[listingPath(0), 'refused-headless']]);
        expect(asked[0]!.userAgent).toContain('HeadlessChrome');
        headlessRefusals += asked.length;
        expect(await standing()).toEqual(before);
      } finally {
        await headless.kill();
        box = await startAgent();
      }
    }, 120_000);

    it('the agent is killed in the middle of a run: BOX_TIMEOUT, nothing marked', async () => {
      const before = await standing();
      const pause = web.site.hold((p) => p === listingPath(24));
      const res = await api('POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
      await pause.arrived;
      await box.kill();
      pause.drop();
      // The cloud waits for the request's own time plus the grace, then gives the request up.
      brokerClock.advance(REQUEST_TIMEOUT_MS + BOX_RESULT_GRACE_MS + 1000);
      await scheduler().idle();
      const run = await runRow(res.run_id);
      expect(run, JSON.stringify(run)).toMatchObject({ state: 'PARTIAL', complete: false, error_code: 'BOX_TIMEOUT' });
      expect(run.counts).toMatchObject({ markedMissing: 0, markedGone: 0, created: 0 });
      expect(await standing()).toEqual(before);
    }, 120_000);

    it('a run that ended PARTIAL because the box stopped answering (BOX_TIMEOUT) is retried after 5 minutes, like a FAILED one', async () => {
      const before = await standing();
      // Not at once...
      expect(await scheduler().tick()).toEqual([]);
      // ...but five minutes after it ended, not a whole refresh interval (6 hours) later.
      clock.jump(5 * 60_000 + 1000);
      const retried = await scheduler().tick();
      expect(retried).toHaveLength(1);
      // The box is still off: the retry ends as soon as the cloud gives up waiting for it to pick the request up.
      brokerClock.advance(BOX_PRESENCE_MS + 1000);
      await scheduler().idle();
      const run = await runRow(retried[0]!);
      expect(run, JSON.stringify(run)).toMatchObject({ state: 'FAILED', complete: false, error_code: 'BOX_UNAVAILABLE', trigger: 'SCHEDULED' });
      expect(await standing()).toEqual(before);
    }, 120_000);

    it('the box is offline (no poll reaches the broker): BOX_UNAVAILABLE at once, no fallback to the cloud, nothing marked', async () => {
      const before = await standing();
      const from = web.site.requests.length;
      brokerClock.advance(BOX_PRESENCE_MS + 1000);
      const at = Date.now();
      const run = await syncNow();
      expect(run, JSON.stringify(run)).toMatchObject({ state: 'FAILED', complete: false, error_code: 'BOX_UNAVAILABLE' });
      expect(Date.now() - at).toBeLessThan(10_000);
      expect(run.counts).toMatchObject({ records: 0, markedMissing: 0, markedGone: 0 });
      expect(await standing()).toEqual(before);
      // Nobody asked the site for anything: not the box (it is off) and not the cloud.
      expect(web.site.requests.length).toBe(from);
      expect(resolvedByCloud).toEqual([]);
    }, 120_000);
  });

  it('9. recovery: the agent starts again (new instance id) and the scheduler\'s own retry succeeds, no manual step', async () => {
    const oldInstance = box.instanceId;
    // Right after the failure the scheduler does not hammer the box...
    expect(await scheduler().tick()).toEqual([]);
    box = await startAgent();
    expect(box.instanceId).not.toBe(oldInstance);
    expect(await scheduler().tick()).toEqual([]);
    // ...and after its retry wait (5 minutes after the first failure on the box, at most an hour) it tries again by itself.
    clock.jump(60 * 60_000 + 1000);
    const [runId] = await scheduler().tick();
    expect(runId).toBeTruthy();
    await scheduler().idle();
    const run = await runRow(runId!);
    expect(run, JSON.stringify(run)).toMatchObject({ state: 'SUCCEEDED', complete: true, trigger: 'SCHEDULED', error_code: null });
    expect(run.counts).toMatchObject({ created: 0, updated: 0, markedMissing: 0, markedGone: 0 });
    const device = await db().one('SELECT inventory_agent_status FROM devices WHERE device_id = $1', [device1.deviceId]);
    expect(device!['inventory_agent_status'].instance_id).toBe(box.instanceId);
    expect((await db().one('SELECT last_error_code FROM inventory_sources WHERE source_id = $1', [sourceId]))!['last_error_code']).toBeNull();
  }, 120_000);

  it('6. removing 30% of the vehicles at once: they wait as MISSING, the run that would remove them trips MASS_REMOVAL_HOLD and removes nothing', async () => {
    const present = (await vehicles()).filter((v) => v.inventory_state === 'PRESENT').length;
    const toRemove = Math.ceil(present * 0.3);
    const kept: LotVehicle[] = [];
    const removed: { at: number; v: LotVehicle }[] = [];
    for (const [i, v] of lot().entries()) {
      if (importable(v) && removed.length < toRemove && i >= 10) removed.push({ at: i, v });
      else kept.push(v);
    }
    expect(removed).toHaveLength(toRemove);
    const whole = [...lot()];
    lot().splice(0, lot().length, ...kept);

    // The first complete run without them: missing, not gone; still in stock.
    const first = await syncNow();
    expect(first, JSON.stringify(first)).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(first.counts).toMatchObject({ markedMissing: toRemove, markedGone: 0 });
    const waiting = await standing();

    // 24 hours later the second complete run would make all of them gone at once: held, nothing removed.
    clock.jump(24 * HOUR + 60_000);
    for (let i = 0; i < 2; i++) {
      const held = await syncNow();
      expect(held, JSON.stringify(held)).toMatchObject({ state: 'PARTIAL', complete: true, error_code: 'MASS_REMOVAL_HOLD' });
      expect(held.counts).toMatchObject({ removalsHeld: toRemove, markedGone: 0, markedMissing: 0 });
      expect(held.error_detail).toContain(`would have removed ${toRemove}`);
      expect(await standing()).toEqual(waiting);
    }
    const rows = await vehicles();
    for (const { v } of removed) expect(rows.find((r) => r.vin === v.vin), v.vin).toMatchObject({ inventory_state: 'MISSING', status: 'IN_STOCK', consecutive_missing_runs: 1 });
    expect(rows.filter((r) => r.inventory_state === 'GONE')).toEqual([]);

    // The vehicles are back on the site: restored, and the hold is over.
    lot().splice(0, lot().length, ...whole);
    const back = await syncNow();
    expect(back, JSON.stringify(back)).toMatchObject({ state: 'SUCCEEDED', complete: true, error_code: null });
    expect(back.counts).toMatchObject({ restored: toRemove, markedGone: 0, markedMissing: 0 });
    expect((await vehicles()).every((v) => v.inventory_state === 'PRESENT' && v.status === 'IN_STOCK')).toBe(true);
  }, 240_000);

  it('6. most or all of the inventory vanishing from the page at once is a suspect run: held, nothing marked', async () => {
    const before = await standing();
    const whole = [...lot()];
    try {
      // The page lists a quarter of what it listed: fewer than half of the known vehicles are seen.
      lot().splice(0, lot().length, ...whole.slice(0, 15));
      const thin = await syncNow();
      expect(thin, JSON.stringify(thin)).toMatchObject({ state: 'PARTIAL', complete: true, error_code: 'MASS_DISAPPEARANCE_HOLD' });
      expect(thin.counts).toMatchObject({ markedMissing: 0, markedGone: 0 });
      expect(await standing()).toEqual(before);

      // The page lists nothing at all (totalCount 0): not "everything is sold".
      lot().splice(0, lot().length);
      const empty = await syncNow();
      expect(empty, JSON.stringify(empty)).toMatchObject({ state: 'FAILED', complete: false });
      expect(empty.error_detail).toContain('NO_ITEMS');
      expect(empty.counts).toMatchObject({ records: 0, markedMissing: 0, markedGone: 0 });
      expect(await standing()).toEqual(before);
    } finally {
      lot().splice(0, lot().length, ...whole);
    }
    const after = await syncNow();
    expect(after, JSON.stringify(after)).toMatchObject({ state: 'SUCCEEDED', complete: true, error_code: null });
    expect(await standing()).toEqual(before);
  }, 180_000);

  it('6. a site whose pages all read sold trips the hold and removes nothing', async () => {
    const before = await standing();
    for (const v of lot()) v.status = 'Sold';
    try {
      // docs/ops/inventory-configs/dealer-com.json reads the page's status only through its value map, which names the
      // in-transit word alone (inv-in-transit-status): with the config unchanged a "sold" text on the page reads as
      // UNKNOWN, so nothing is removed (and nothing would ever be, see the QA report).
      const blind = await syncNow();
      expect(blind, JSON.stringify(blind)).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(blind.counts).toMatchObject({ markedGone: 0, markedMissing: 0, removalsHeld: 0, updated: 0 });
      expect(await standing()).toEqual(before);

      // With the page's status read by the generic availability words (the value map dropped, the only change to the
      // config), every page reads SOLD.
      const { availabilityValues: _valueMap, ...generic } = DEALER_COM;
      expect(generic['fields']).toMatchObject({ availability: 'status' });
      await updateInventorySource(t.cloud, staff, sourceId, { config: generic });
      const held = await syncNow();
      expect(held, JSON.stringify(held)).toMatchObject({ state: 'PARTIAL', complete: true, error_code: 'MASS_REMOVAL_HOLD' });
      expect(held.counts).toMatchObject({ removalsHeld: before.length, markedGone: 0, markedMissing: 0 });
      expect(held.error_detail).toContain(`${before.length} shown as sold`);
      expect(await standing()).toEqual(before);
      expect((await vehicles()).every((v) => v.status === 'IN_STOCK' && v.inventory_state === 'PRESENT')).toBe(true);
    } finally {
      for (const v of lot()) v.status = 'Live';
      await updateInventorySource(t.cloud, staff, sourceId, { config: DEALER_COM });
    }
    const after = await syncNow();
    expect(after, JSON.stringify(after)).toMatchObject({ state: 'SUCCEEDED', complete: true, error_code: null });
    expect(await standing()).toEqual(before);
  }, 240_000);

  it('7. isolation: other devices, other agents and forged tokens cannot poll or answer dealership 1\'s requests; token kinds do not mix', async () => {
    const poll = pollBody('rogue-instance-0001');
    const good: FetchResultBody = {
      ok: true,
      status: 200,
      final_url: `${web.site.origin}${listingPath(24)}`,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      // A forged page: the same vehicles, every price one dollar.
      body_base64: Buffer.from(listingHtml(lot().map((v) => ({ ...v, price: 1 })), 24, web.photos.origin)).toString('base64'),
      elapsed_ms: 5,
    };
    const token1 = await deviceToken(t.cloud, device1.deviceId, keys1.privateKeyPem);
    const token2 = await deviceToken(t.cloud, device2.deviceId, keys2.privateKeyPem);
    // A third dealership whose box does run an agent (dealership 2's has none): the "other agent".
    const dealer3 = (await createDealership(t.cloud, t.tenantId, 'Test Motors C'))['dealership_id'] as string;
    const other = await pairTestDevice(t, dealer3);
    const otherKeys = generateEd25519();
    expect((await registerAgentKey(server.url, await deviceToken(t.cloud, other.device.deviceId, other.keys.privateKeyPem), otherKeys.publicKeyPem)).status).toBe(200);
    const otherAgentToken = await agentToken(server.url, other.device.deviceId, (text) => signB64(otherKeys.privateKeyPem, text));
    const agentToken1 = await agentToken(server.url, device1.deviceId, box.key.sign);

    // Nobody gets an agent token for dealership 1's device without its agent's key, and dealership 2's box (which has
    // no registered agent key) gets none at all.
    const rogueKeys = generateEd25519();
    await expect(agentToken(server.url, device1.deviceId, (text) => signB64(rogueKeys.privateKeyPem, text))).rejects.toThrow(/token answered 401/);
    await expect(agentToken(server.url, device2.deviceId, (text) => signB64(rogueKeys.privateKeyPem, text))).rejects.toThrow(/challenge answered 409/);

    const before = await standing();
    const pause = web.site.hold((p) => p === listingPath(24));
    const res = await api('POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
    await pause.arrived;
    const inFlight: FetchRequest = box.served.at(-1)!;
    expect(new URL(inFlight.url).pathname + new URL(inFlight.url).search).toBe(listingPath(24));

    // Poll: a device token (dealership 2's, and dealership 1's own) and a forged token are refused; another agent gets nothing.
    for (const [who, token] of [['device 2 token', token2], ['device 1 token', token1], ['forged token', 'forged-'.padEnd(43, 'x')], ['no token', null]] as const) {
      expect((await httpJson(server.url, 'POST', INVENTORY_ROUTES.poll, token, poll)).status, who).toBe(401);
      expect((await postResult(server.url, token, inFlight.id, good)).status, who).toBe(401);
    }
    expect(await pollOnce(server.url, otherAgentToken, 'rogue-instance-0001')).toBeNull();
    // Result: another agent's token names dealership 1's request and gets the same answer as for an unknown id.
    expect(await postResult(server.url, otherAgentToken, inFlight.id, good)).toMatchObject({ status: 404, body: { error: 'NO_SUCH_FETCH_REQUEST' } });
    expect((await runRow(res.run_id)).state).toBe('RUNNING');

    // Token kinds: an agent token opens no ordinary device route, a device token opens no agent route.
    const beat = { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] };
    expect((await httpJson(server.url, 'POST', '/v1/device/heartbeat', agentToken1, beat, DEVICE_API_HEADERS)).status).toBe(401);
    expect((await httpJson(server.url, 'POST', '/v1/device/jobs/claim', agentToken1, { available_account_ids: [] }, DEVICE_API_HEADERS)).status).toBe(401);
    expect((await httpJson(server.url, 'POST', INVENTORY_ROUTES.agentKey, agentToken1, { public_key_pem: rogueKeys.publicKeyPem }, DEVICE_API_HEADERS)).status).toBe(401);
    expect((await httpJson(server.url, 'POST', '/v1/device/heartbeat', token1, beat, DEVICE_API_HEADERS)).status).toBe(200);

    pause.release();
    await scheduler().idle();
    const run = await runRow(res.run_id);
    expect(run, JSON.stringify(run)).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(run.counts).toMatchObject({ created: 0, updated: 0, markedMissing: 0, markedGone: 0 });
    // The real page was used, not the forged one.
    expect(await standing()).toEqual(before);

    // A source of dealership 2 cannot be collected through dealership 1's box.
    const input = { dealershipId: dealer2, kind: 'website_json' as const, name: 'Neighbour website', baseUrl: `${web.site.origin}/`, authorizationNote: NOTE, config: DEALER_COM };
    await expect(createInventorySource(t.cloud, staff, { ...input, collector: 'BOX', collector_device_id: device1.deviceId }, { allowTestHosts: true })).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
    const neighbour = await createInventorySource(t.cloud, staff, { ...input, collector: 'BOX' }, { allowTestHosts: true });
    expect(neighbour).toMatchObject({ collector: 'BOX', collector_device_id: device2.deviceId });
    await expect(assignSourceToBox(t.cloud.db, staff, neighbour['source_id'] as string, device1.deviceId)).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
    await expect(updateInventorySource(t.cloud, staff, neighbour['source_id'] as string, { collector_device_id: device1.deviceId })).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
    // Nor through the admin API or the dashboard's "read this website through" form.
    const viaApi = await httpJson(server.url, 'PATCH', `/v1/admin/inventory/sources/${neighbour['source_id']}`, adminToken, { collector: 'BOX', collector_device_id: device1.deviceId });
    expect(viaApi).toMatchObject({ status: 409, body: { error: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' } });
    expect((await dashboardPost(`/admin/inventory/sources/${neighbour['source_id']}/collector`, { collector: `BOX:${device1.deviceId}` })).status).toBe(409);
    expect(await api('GET', `/v1/admin/inventory/sources/${neighbour['source_id']}`)).toMatchObject({ collector: 'BOX', collector_device_id: device2.deviceId });
    // Dealership 2's box has no agent: its source's test says the box is away and nobody asks the site.
    const from = web.site.requests.length;
    const away = (await api('POST', `/v1/admin/inventory/sources/${neighbour['source_id']}/probe`, {})) as InventoryPreview;
    expect(away).toMatchObject({ result: 'FAILED', code: 'BOX_UNAVAILABLE' });
    expect(web.site.requests.length).toBe(from);
    expect(await count('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealer2])).toBe(0);
    // Paused, so no later scheduler pass of this file starts it.
    await api('POST', `/v1/admin/inventory/sources/${neighbour['source_id']}/pause`, {});
  }, 180_000);

  it('8. duplicate and late uploads change nothing', async () => {
    const before = await standing();
    const changes = await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [dealer1]);
    // The agent's loop is stopped; the same browser fetcher is driven by hand over the agent's real routes.
    await box.stopPolling();
    const token = await agentToken(server.url, device1.deviceId, box.key.sign);
    const instance = 'by-hand-instance-0001';

    // Every result of a whole run is posted twice: the second copy finds nothing to answer.
    const res = await api('POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
    let answered = 0;
    for (;;) {
      const request = await pollOnce(server.url, token, instance);
      if (request === null) {
        if ((await runRow(res.run_id)).state !== 'RUNNING') break;
        continue;
      }
      const result = await box.fetcher.fetch(request);
      expect((await postResult(server.url, token, request.id, result)).status).toBe(200);
      expect(await postResult(server.url, token, request.id, result)).toMatchObject({ status: 404, body: { error: 'NO_SUCH_FETCH_REQUEST' } });
      answered += 1;
    }
    await scheduler().idle();
    const twice = await runRow(res.run_id);
    expect(twice, JSON.stringify(twice)).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(twice.counts).toMatchObject({ created: 0, updated: 0, markedMissing: 0, markedGone: 0, pagesFetched: 3 });
    expect(answered).toBe(3);
    expect(await standing()).toEqual(before);

    // A result that arrives after its request timed out: the run already ended BOX_TIMEOUT, the late page is not used.
    const price = lot()[5]!.price as number;
    lot()[5]!.price = price + 1000;
    const late = await api('POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
    const handed: FetchRequest[] = [];
    await until('the run to hand a request out', async () => {
      const request = await pollOnce(server.url, token, instance);
      if (request) handed.push(request);
      return request !== null;
    });
    const taken = handed[0]!;
    const page = await box.fetcher.fetch(taken);
    expect(page).toMatchObject({ ok: true, status: 200 });
    brokerClock.advance(REQUEST_TIMEOUT_MS + BOX_RESULT_GRACE_MS + 1000);
    await scheduler().idle();
    const timedOut = await runRow(late.run_id);
    expect(timedOut, JSON.stringify(timedOut)).toMatchObject({ state: 'FAILED', complete: false, error_code: 'BOX_TIMEOUT' });
    expect(await postResult(server.url, token, taken.id, page)).toMatchObject({ status: 404, body: { error: 'NO_SUCH_FETCH_REQUEST' } });
    await scheduler().idle();
    // Neither the timed-out run nor the late upload applied the new price or marked anything.
    expect(await standing()).toEqual(before);
    expect(await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [dealer1])).toBe(changes);
    expect(await count(`SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1 AND state = 'RUNNING'`, [sourceId])).toBe(0);
    lot()[5]!.price = price;
  }, 180_000);

  it('the sites were only ever asked by a browser, and the cloud resolved no host name', () => {
    const all = [...web.site.requests, ...web.photos.requests];
    expect(all.filter((r) => r.answered === 'refused-not-a-browser')).toEqual([]);
    // Refused as headless: only the requests of the test that starts a headless browser on purpose.
    expect(all.filter((r) => r.answered === 'refused-headless')).toHaveLength(headlessRefusals);
    expect(resolvedByCloud).toEqual([]);
  });
});
