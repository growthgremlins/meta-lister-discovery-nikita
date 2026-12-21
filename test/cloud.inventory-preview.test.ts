import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { createSafeFetcher, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { PREVIEW_MAX_VEHICLE_PAGES, lastPreview, previewSource, type InventoryPreview } from '../src/cloud/inventory/preview/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createInventorySource, disableInventorySource, pauseInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The staff website test (task inv-6-staff-probe-preview): POST /v1/admin/inventory/sources/:id/probe runs the probe
 * and reads a bounded sample of vehicle pages with the cloud's own safe fetcher, and writes no vehicle, plan or job.
 * The dealer sites are the synthetic fixtures under test/fixtures/dealer-sites, served on 127.0.0.1 and reached through
 * the stub resolver. Testmarket only: nothing here talks to Facebook or to any real dealership website.
 */

const SITES = path.resolve('test/fixtures/dealer-sites');
const RIDGELINE = path.join(SITES, 'ridgeline-motors');
const HOSTS = {
  ridgeline: 'www.ridgeline-motors.test',
  challenge: 'www.cedar-valley-cars.test',
  robots: 'www.harbor-point-motors.test',
  canvas: 'www.granite-peak-autos.test',
};
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-13T09:00:00.000Z');
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';

const VIN = {
  outback: '4S4BSANC6K3212345',
  cx5: 'JM3KFBCM1M0412345',
  rogue: '5N1AT2MV7JC812345',
  crv: '7FARW2H5XLE012345',
};

class FakeClock {
  t = START;
  /** While set, every polite-delay sleep waits for it: a test holds a running preview open with it. */
  gate: Promise<void> | null = null;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
    if (this.gate) await this.gate;
  };
}

/** Every table an import, a listing plan or a job writes. The preview must leave each count as it was. */
const WRITTEN_TABLES = [
  'vehicles',
  'vehicle_changes',
  'vehicle_photos',
  'inventory_observations',
  'inventory_candidates',
  'inventory_vehicle_state',
  'inventory_sync_runs',
  'listing_plans',
  'listings',
  'jobs',
  'job_events',
  'business_operations',
];

let t: TestCloud;
let clock: FakeClock;
let fetcher: SafeFetcher;
let server: CloudServer;
let tenantB: string;
let dealershipA: string;
let adminA: StaffPrincipal;
let adminB: StaffPrincipal;
let tokens: { adminA: string; operatorA: string; adminB: string };
let dealerCounter = 0;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
});

async function call(base: CloudServer, method: string, urlPath: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(base.url + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const login = async (base: CloudServer, email: string, password: string) =>
  (await call(base, 'POST', '/v1/admin/login', null, { email, password })).body.token as string;

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  fetcher = createSafeFetcher({
    contactUrl: CONTACT,
    resolver: dnsStub(Object.fromEntries(Object.values(HOSTS).map((h) => [h, ['127.0.0.1']]))).resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    totalTimeoutMs: 2000,
  });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, inventorySync: { fetcher, clock, intervalMs: 0, jitterMs: 0 } });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'] as string;
  dealershipA = (await createDealership(t.cloud, t.tenantId, 'Ridgeline Motors'))['dealership_id'] as string;
  const user = (tenantId: string, email: string, role: 'tenant_admin' | 'operator') =>
    createStaffUser(t.cloud, { tenantId, email, role, password: 'long-password-1' }).then(principalForUser);
  adminA = await user(t.tenantId, 'preview-admin-a@dealer.test', 'tenant_admin');
  await user(t.tenantId, 'preview-op-a@dealer.test', 'operator');
  adminB = await user(tenantB, 'preview-admin-b@dealer.test', 'tenant_admin');
  tokens = {
    adminA: await login(server, 'preview-admin-a@dealer.test', 'long-password-1'),
    operatorA: await login(server, 'preview-op-a@dealer.test', 'long-password-1'),
    adminB: await login(server, 'preview-admin-b@dealer.test', 'long-password-1'),
  };
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function serve(fixture: string, host: string): Promise<DealerSite> {
  const site = await serveDealerSite(fixture, { host });
  cleanups.push(() => site.close());
  return site;
}

/** The fixture has no media files: every photo is a few bytes of text served as image/jpeg. */
function servePhotos(site: DealerSite): void {
  for (let i = 1; i <= 9; i++) {
    for (let n = 1; n <= 9; n++) site.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, `synthetic photo RM100${i}/${n}`, 'image/jpeg');
  }
}

async function sourceFor(site: DealerSite, options: { dealershipId?: string; staff?: StaffPrincipal; config?: Record<string, unknown> } = {}): Promise<string> {
  const dealershipId = options.dealershipId ?? dealershipA;
  return (
    await createInventorySource(
      t.cloud,
      options.staff ?? adminA,
      { dealershipId, kind: 'website_structured', name: `Website ${++dealerCounter}`, baseUrl: `${site.origin}/`, authorizationNote: NOTE, config: options.config ?? { minDelayMs: 250 } },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
}

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of WRITTEN_TABLES) out[table] = Number((await t.cloud.db.one(`SELECT count(*) AS n FROM ${table}`))!['n']);
  return out;
}

const vehiclePages = (site: DealerSite) => site.requests.filter((r) => /^\/(inventory|vehicles)\/.+/.test(r));
const probeUrl = (sourceId: string) => `/v1/admin/inventory/sources/${encodeURIComponent(sourceId)}/probe`;

describe('POST /v1/admin/inventory/sources/:sourceId/probe on a supported fixture site (ridgeline-motors)', () => {
  it('returns the sample with VIN verdicts, prices, mileage and photo counts, and writes no vehicle, plan or job', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    servePhotos(site);
    const sourceId = await sourceFor(site);
    const before = await counts();
    const startedAt = clock.now();

    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(res.status).toBe(200);
    const preview = res.body as InventoryPreview;
    expect(preview).toMatchObject({ sourceId, label: 'TESTMARKET', result: 'SUPPORTED', code: null, imports: 'NONE' });
    expect(preview.probe).toMatchObject({ result: 'SUPPORTED' });
    expect(preview.sample.cut).toBe(false);
    expect(preview.vehicles).toHaveLength(10);

    const byStock = new Map(preview.vehicles.map((v) => [v.stockNumber, v]));
    expect(byStock.get('RM1001')).toMatchObject({
      vin: VIN.outback,
      vinVerdict: 'VALID',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      trim: '2.5i Premium',
      priceCents: 2499500,
      mileage: 41250,
      photoCount: 3,
      outcome: 'VEHICLE',
      issues: [],
    });
    expect(byStock.get('RM1001')!.photoUrls).toEqual([1, 2, 3].map((n) => `${site.origin}/media/inventory/RM1001/${n}.jpg`));
    // A VIN with a wrong check digit keeps the text the site shows, with its verdict.
    expect(byStock.get('RM1006')).toMatchObject({ vin: VIN.rogue, vinVerdict: 'CHECK_DIGIT_WRONG', outcome: 'CANDIDATE' });
    expect(byStock.get('RM1006')!.issues.map((i) => i.code)).toContain('INVALID_VIN');
    // No VIN at all, call for price, no mileage: each is the issue the import would raise.
    expect(byStock.get('RM1008')).toMatchObject({ vin: null, vinVerdict: 'MISSING', outcome: 'CANDIDATE' });
    expect(byStock.get('RM1008')!.issues.map((i) => i.code)).toContain('MISSING_VIN');
    expect(byStock.get('RM1002')).toMatchObject({ priceCents: null, outcome: 'CANDIDATE' });
    expect(byStock.get('RM1002')!.issues.map((i) => i.code)).toContain('MISSING_PRICE');
    // A new vehicle the site lists without a mileage would be imported, with no mileage (migration 0039).
    expect(preview.vehicles.find((v) => v.stockNumber === 'RM1003')).toMatchObject({ mileage: null, outcome: 'VEHICLE', issues: [] });
    // The same VIN on two pages: one would be imported, the other is a repeat.
    const crv = preview.vehicles.filter((v) => v.vin === VIN.crv);
    expect(crv.map((v) => v.outcome).sort()).toEqual(['DUPLICATE', 'VEHICLE']);
    for (const v of crv) expect(v.issues.map((i) => i.code)).toContain('DUPLICATE_IN_SOURCE');
    expect(preview.summary).toMatchObject({ vehicles: 10, wouldImport: 5 });

    // Bounded and polite: at most PREVIEW_MAX_VEHICLE_PAGES pages in the sample, with the source's delay between requests.
    expect(preview.sample.vehiclePages).toBeLessThanOrEqual(PREVIEW_MAX_VEHICLE_PAGES);
    expect(clock.now() - startedAt).toBeGreaterThanOrEqual(250 * (preview.sample.pagesFetched - 1));
    // No photo is downloaded by a preview.
    expect(site.requests.some((r) => r.startsWith('/media/'))).toBe(false);

    expect(await counts()).toEqual(before);
    const audits = await t.cloud.db.query(`SELECT * FROM audit_events WHERE action = 'INVENTORY_SOURCE_PROBED' AND target = $1`, [sourceId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['tenant_id']).toBe(t.tenantId);
    expect(JSON.stringify(audits[0]!['data'] ?? {})).not.toContain(VIN.outback);

    // The last result is kept for the source page, for this tenant.
    expect(lastPreview(t.cloud, adminA, sourceId)?.vehicles).toHaveLength(10);
    expect(lastPreview(t.cloud, adminB, sourceId)).toBeNull();
  });

  it('reads at most 10 vehicle pages when the site lists more, and says the sample was cut', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const fixtureMap = readFileSync(path.join(RIDGELINE, 'site', 'sitemaps', 'inventory.xml'), 'utf8');
    const outback = readFileSync(path.join(RIDGELINE, 'site', 'inventory', `used-2019-subaru-outback-2-5i-premium-${VIN.outback}`, 'index.html'), 'utf8');
    const extra = [1, 2, 3, 4, 5].map((n) => `/inventory/used-2019-subaru-outback-copy-${n}-2019/`);
    for (const p of extra) site.replacePage(p, outback);
    site.replacePage(
      '/sitemaps/inventory.xml',
      fixtureMap.replace('</urlset>', `${extra.map((p) => `  <url><loc>{{origin}}${p}</loc></url>`).join('\n')}\n</urlset>`),
      'application/xml; charset=utf-8',
    );
    const sourceId = await sourceFor(site);
    const before = await counts();
    const probeOnly = await (async () => {
      const res = await call(server, 'POST', probeUrl(sourceId), tokens.operatorA, {});
      expect(res.status).toBe(200);
      return res.body as InventoryPreview;
    })();
    expect(probeOnly.result).toBe('SUPPORTED');
    expect(probeOnly.sample.cut).toBe(true);
    expect(probeOnly.sample.vehiclePages).toBe(PREVIEW_MAX_VEHICLE_PAGES);
    expect(probeOnly.vehicles.length).toBeLessThanOrEqual(PREVIEW_MAX_VEHICLE_PAGES);
    // The probe reads a few sample pages itself; the preview's own sample stays within the bound.
    expect(vehiclePages(site).length).toBeLessThanOrEqual(PREVIEW_MAX_VEHICLE_PAGES + probeOnly.probe.pagesFetched);
    // The cut is not an extraction issue of the site.
    expect(probeOnly.errors.map((e) => e.code)).not.toContain('PAGE_LIMIT');
    expect(await counts()).toEqual(before);
  });
});

describe('a blocked or unsupported fixture site is reported as such, with no import', () => {
  it('a bot challenge is BLOCKED CHALLENGE_PAGE, and nothing past it is requested', async () => {
    const site = await serve(path.join(SITES, 'unsupported/challenge'), HOSTS.challenge);
    const sourceId = await sourceFor(site);
    const before = await counts();
    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'BLOCKED', code: 'CHALLENGE_PAGE', vehicles: [], imports: 'NONE' });
    expect(res.body.reason).toMatch(/challenge/i);
    expect(site.requests.filter((r) => r !== '/robots.txt')).toEqual(['/']);
    expect(await counts()).toEqual(before);
  });

  it('robots.txt refusing the site is BLOCKED ROBOTS_DISALLOWED, and only robots.txt is requested', async () => {
    const site = await serve(path.join(SITES, 'unsupported/robots-blocked'), HOSTS.robots);
    const sourceId = await sourceFor(site);
    const before = await counts();
    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'BLOCKED', code: 'ROBOTS_DISALLOWED', vehicles: [] });
    expect(res.body.reason).toContain('robots.txt');
    expect(new Set(site.requests)).toEqual(new Set(['/robots.txt']));
    expect(await counts()).toEqual(before);
  });

  it('a challenge on a vehicle page during the sample stops the sample and is BLOCKED', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const sourceId = await sourceFor(site);
    // The probe reads the first vehicle pages; a later one answers with a challenge.
    site.challenge('/inventory/used-2017-jeep-wrangler-unlimited-sahara-1C4BJWDGXHL612345/');
    const before = await counts();
    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'BLOCKED', code: 'CHALLENGE_PAGE' });
    expect(res.body.reason).toMatch(/challenge/i);
    const after = site.requests.slice(site.requests.indexOf('/inventory/used-2017-jeep-wrangler-unlimited-sahara-1C4BJWDGXHL612345/') + 1);
    expect(after.filter((r) => r.startsWith('/inventory/') || r.startsWith('/vehicles/'))).toEqual([]);
    expect(await counts()).toEqual(before);
  });

  it('a script-only site is UNSUPPORTED_SOURCE with the probe code, and no sample is read', async () => {
    const site = await serve(path.join(SITES, 'unsupported/canvas-only'), HOSTS.canvas);
    const sourceId = await sourceFor(site);
    const before = await counts();
    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'UNSUPPORTED_SOURCE', code: 'JS_ONLY_NO_ENDPOINT', vehicles: [], imports: 'NONE' });
    expect(res.body.sample.pagesFetched).toBe(0);
    expect(await counts()).toEqual(before);
  });
});

describe('who may test a website', () => {
  it("another tenant's source answers 404, reads nothing and keeps no result", async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const sourceId = await sourceFor(site);
    const audits = Number((await t.cloud.db.one('SELECT count(*) AS n FROM audit_events'))!['n']);
    const res = await call(server, 'POST', probeUrl(sourceId), tokens.adminB, {});
    expect(res.status).toBe(404);
    expect(site.requests).toEqual([]);
    expect(lastPreview(t.cloud, adminA, sourceId)).toBeNull();
    expect(Number((await t.cloud.db.one('SELECT count(*) AS n FROM audit_events'))!['n'])).toBe(audits);
    // And the service call refuses it the same way.
    await expect(previewSource(t.cloud, adminB, sourceId, { fetcher, clock })).rejects.toMatchObject({ status: 404 });
    expect(site.requests).toEqual([]);
  });

  // Changed on purpose 2026-12-01 (inventory sprint): a paused source can be tested, so a site is tested before its
  // source is switched on. Only a disabled source (permission withdrawn) is refused. Before, paused was refused too.
  it('refuses no token (401), an unknown body field (400) and a disabled source (409), reading nothing', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const sourceId = await sourceFor(site);
    expect((await call(server, 'POST', probeUrl(sourceId), null, {})).status).toBe(401);
    expect((await call(server, 'POST', probeUrl(sourceId), tokens.adminA, { extra: 1 })).status).toBe(400);
    await disableInventorySource(t.cloud, adminA, sourceId, 'permission withdrawn');
    const disabled = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(disabled.status).toBe(409);
    expect(JSON.stringify(disabled.body)).toContain('SOURCE_NOT_ACTIVE');
    expect(site.requests).toEqual([]);
  });

  it('tests a paused source, importing nothing and leaving it paused', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const sourceId = await sourceFor(site);
    await pauseInventorySource(t.cloud, adminA, sourceId);
    const before = await counts();
    const paused = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ sourceId, result: 'SUPPORTED', imports: 'NONE' });
    expect(site.requests[0]).toBe('/robots.txt');
    expect(await counts()).toEqual(before);
    expect((await t.cloud.db.one('SELECT status FROM inventory_sources WHERE source_id = $1', [sourceId]))!['status']).toBe('PAUSED');
  });

  it('a second test of the same source while one runs is refused with 409 PREVIEW_RUNNING', async () => {
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const sourceId = await sourceFor(site);
    // The fake clock makes polite delays instant, so two parallel calls raced: on a slow database the first test could
    // end before the second was checked (CI run 47477686437). Hold the first one at its first polite delay instead.
    let release!: () => void;
    clock.gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const before = clock.now();
      const first = call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
      // The first test is inside the preview once it takes its first polite delay (the clock moves, then the gate holds).
      for (let i = 0; i < 400 && clock.now() === before; i++) await new Promise((r) => setTimeout(r, 25));
      expect(clock.now(), 'the first test reached its first polite delay').toBeGreaterThan(before);
      const b = await call(server, 'POST', probeUrl(sourceId), tokens.adminA, {});
      expect(b.status).toBe(409);
      expect(JSON.stringify(b.body)).toContain('PREVIEW_RUNNING');
      release();
      const a = await first;
      expect(a.status).toBe(200);
    } finally {
      release();
      clock.gate = null;
    }
  });

  it('without inventory sync in the cloud process the probe answers 503 SYNC_NOT_RUNNING', async () => {
    // A cloud of its own: the scheduler registry is per cloud, and the main one has a scheduler.
    const own = await openTestCloud();
    const plain = await startCloudServer({ cloud: own.cloud, reaperIntervalMs: 0, logger: silentLogger });
    cleanups.push(async () => {
      await plain.close();
      await own.close();
    });
    const site = await serve(RIDGELINE, HOSTS.ridgeline);
    const dealershipId = (await createDealership(own.cloud, own.tenantId, 'Plain dealership'))['dealership_id'] as string;
    const admin = principalForUser(await createStaffUser(own.cloud, { tenantId: own.tenantId, email: 'plain-admin@dealer.test', role: 'tenant_admin', password: 'long-password-1' }));
    const sourceId = (
      await createInventorySource(
        own.cloud,
        admin,
        { dealershipId, kind: 'website_structured', name: 'Plain website', baseUrl: `${site.origin}/`, authorizationNote: NOTE, config: { minDelayMs: 250 } },
        { allowTestHosts: true },
      )
    )['source_id'] as string;
    const token = await login(plain, 'plain-admin@dealer.test', 'long-password-1');
    const res = await call(plain, 'POST', probeUrl(sourceId), token, {});
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).toContain('SYNC_NOT_RUNNING');
    expect(site.requests).toEqual([]);
  });
});

// Everything above runs real HTTP against local servers; give the longer scenarios room.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
