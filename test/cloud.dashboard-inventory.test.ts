import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createSafeFetcher, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { inventorySyncFor, runInventorySync, setSourceSyncRules, type SyncResult } from '../src/cloud/inventory/sync/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { SOURCE_CONFIG_EXAMPLES } from '../src/cloud/dashboard/inventory-words.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { checkSourceConfig } from '../src/cloud/inventory/source-config.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The inventory pages of the operator dashboard (task dsh-1-inventory-pages): sources, sync runs, extracted vehicles
 * and data issues. The data comes from real sync runs over the synthetic ridgeline-motors fixture site (served on
 * 127.0.0.1 port 0, reached as www.ridgeline-motors.test through the stub resolver and the real safe fetcher).
 * Testmarket only: nothing here talks to Facebook or to any real dealership website.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const HOUR = 3_600_000;
const PASSWORD = 'fixture-staff-password-1';
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';

const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
  equinox: '/inventory/certified-2020-chevrolet-equinox-lt-2GNAXUEV0L6123456/',
};
const VIN = { outback: '4S4BSANC6K3212345', cx5: 'JM3KFBCM1M0412345', equinox: '2GNAXUEV0L6123456', crv: '7FARW2H5XLE012345', tacoma: '3TMCZ5AN1NM412345' };

class FakeClock {
  // Starts at the real time, so a source that just synced is fresh on the page (which uses the real time).
  t = Date.now();
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let server: CloudServer;
let clock: FakeClock;
let fetcher: SafeFetcher;
let site: DealerSite;
let siteB: DealerSite;
let tenantB: string;
let adminA: StaffPrincipal;
let dealershipA: string;
let dealershipB: string;
let sourceA: string;
let sourceB: string;
const runs: SyncResult[] = [];
let staffCounter = 0;

const db = () => t.cloud.db;

function newFetcher(c: FakeClock): SafeFetcher {
  return createSafeFetcher({ contactUrl: CONTACT, resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve, clock: c, allowLoopbackForTests: LOOPBACK_FOR_TESTS, totalTimeoutMs: 2000 });
}

function servePhotos(s: DealerSite): void {
  for (let i = 1; i <= 9; i++) {
    for (let n = 1; n <= 9; n++) s.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, `synthetic photo RM100${i}/${n}`, 'image/jpeg');
  }
}

function fixtureFile(pagePath: string): string {
  const rel = pagePath.endsWith('/') ? path.join(pagePath, 'index.html') : pagePath;
  return readFileSync(path.join(FIXTURE, 'site', rel), 'utf8');
}

function editPage(s: DealerSite, pagePath: string, from: string, to: string): void {
  const before = fixtureFile(pagePath);
  const after = before.split(from).join(to);
  if (after === before) throw new Error(`editPage: the edit did not change ${pagePath}`);
  s.replacePage(pagePath, after);
}

/** Takes detail pages out of the sitemaps, the way a dealer site drops a sold car. */
function unlist(s: DealerSite, pagePaths: string[]): void {
  for (const map of ['/sitemaps/inventory.xml', '/sitemaps/pages.xml']) {
    const lines = fixtureFile(map)
      .split('\n')
      .filter((line) => !pagePaths.some((p) => line.includes(`{{origin}}${p}</loc>`)));
    s.replacePage(map, lines.join('\n'), 'application/xml; charset=utf-8');
  }
}

/** TEST FIXTURE: a staff member with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator' = 'tenant_admin') {
  const who = { email: `inv-staff${++staffCounter}@dashboard.test`, password: PASSWORD };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, principal: principalForUser(user) };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

async function signIn(who: { email: string; password: string }): Promise<{ client: CookieClient; csrf: string }> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

async function page(client: CookieClient, urlPath: string) {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '' };
}

const vehicleIdOf = async (vin: string): Promise<string> =>
  (await db().one('SELECT vehicle_id FROM vehicles WHERE dealership_id = $1 AND vin = $2', [dealershipA, vin]))!['vehicle_id'] as string;
const runCount = async (sourceId: string): Promise<number> =>
  Number((await db().one('SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1', [sourceId]))!['n']);
const sourceRow = async (sourceId: string): Promise<Row> => (await db().one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]))!;

let ownerA: { client: CookieClient; csrf: string };
let ownerB: { client: CookieClient; csrf: string };
let operatorA: { client: CookieClient; csrf: string };

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  fetcher = newFetcher(clock);
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, inventorySync: { fetcher, clock, intervalMs: 0, jitterMs: 0 } });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'] as string;
  const a = await staffOf(t.tenantId);
  const b = await staffOf(tenantB);
  const op = await staffOf(t.tenantId, 'operator');
  adminA = a.principal;
  dealershipA = (await createDealership(t.cloud, t.tenantId, `Ridgeline ${HOSTILE}`))['dealership_id'] as string;
  dealershipB = (await createDealership(t.cloud, tenantB, 'Bravo Motors'))['dealership_id'] as string;
  site = await serveDealerSite(FIXTURE, { host: HOST });
  siteB = await serveDealerSite(FIXTURE, { host: HOST });
  servePhotos(site);
  sourceA = (
    await createInventorySource(
      t.cloud,
      adminA,
      { dealershipId: dealershipA, kind: 'website_structured', name: `Ridgeline site ${HOSTILE}`, baseUrl: `${site.origin}/`, authorizationNote: `GM approved ${HOSTILE}`, config: { minDelayMs: 250 } },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
  sourceB = (
    await createInventorySource(
      t.cloud,
      b.principal,
      { dealershipId: dealershipB, kind: 'website_structured', name: 'Bravo website', baseUrl: `${siteB.origin}/`, authorizationNote: 'Bravo owner approved', config: { minDelayMs: 250 } },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
  // Gone after two complete misses, with no hours to wait, so one test run can show every presence state.
  await setSourceSyncRules(t.cloud, adminA, sourceA, { missingRunsForGone: 2, missingHoursForGone: 0 });
  ownerA = await signIn(a);
  ownerB = await signIn(b);
  operatorA = await signIn(op);
});

afterAll(async () => {
  await server?.close();
  await site?.close();
  await siteB?.close();
  await t?.close();
});

const sync = async () => {
  clock.t += HOUR;
  const result = await runInventorySync(t.cloud, sourceA, 'MANUAL', { fetcher, clock });
  runs.push(result);
  return result;
};

// The steps below run in order: each sync changes the fixture site, and the pages are checked after each step.
describe('inventory pages over real sync runs', () => {
  it('step 1: the first sync imports five vehicles (one a new vehicle without a mileage); the sources page shows the source as fresh, the inventory as new', async () => {
    const first = await sync();
    expect(first.state).toBe('SUCCEEDED');
    expect(first.counts).toMatchObject({ created: 5 });

    const sources = await page(ownerA.client, '/admin/inventory/sources');
    expect(sources.status).toBe(200);
    expect(sources.body).toContain('Ridgeline site &lt;script&gt;');
    expect(sources.body).toContain('<span class="badge good">Fresh</span>');
    expect(sources.body).not.toContain('Bravo website');

    const all = await page(ownerA.client, '/admin/inventory');
    expect(all.status).toBe(200);
    for (const vin of [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv]) expect(all.body).toContain(vin);
    expect(all.body).toContain('Present');
    const fresh = await page(ownerA.client, '/admin/inventory?filter=new');
    for (const vin of [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv]) expect(fresh.body).toContain(vin);
    const changed = await page(ownerA.client, '/admin/inventory?filter=changed');
    expect(changed.body).not.toContain(VIN.cx5);
  });

  it('step 2: a dropped car is missing and a new price is a change, with old and new values and the reason', async () => {
    unlist(site, [V.outback]);
    editPage(site, V.cx5, '"price": "27,450.00"', '"price": "26,950.00"');
    const second = await sync();
    expect(second.state).toBe('SUCCEEDED');
    expect(second.counts).toMatchObject({ markedMissing: 1, updated: 1 });

    const missing = await page(ownerA.client, '/admin/inventory?filter=missing');
    expect(missing.body).toContain(VIN.outback);
    expect(missing.body).toContain('Missing since');
    expect(missing.body).not.toContain(VIN.cx5);
    const changed = await page(ownerA.client, '/admin/inventory?filter=changed');
    expect(changed.body).toContain(VIN.cx5);
    expect(changed.body).not.toContain(VIN.outback);
    const fresh = await page(ownerA.client, '/admin/inventory?filter=new');
    expect(fresh.body).not.toContain(VIN.cx5);

    const detail = await page(ownerA.client, `/admin/inventory/vehicles/${await vehicleIdOf(VIN.cx5)}`);
    expect(detail.status).toBe(200);
    // Change history: old -> new with the reason the sync engine wrote.
    expect(detail.body).toContain('$27,450');
    expect(detail.body).toContain('$26,950');
    expect(detail.body).toContain('the source shows new values');
    // Per-field provenance of the latest reading: the Equinox page gives no feature list.
    expect(detail.body).toContain('Read from the source');
    expect(detail.body).toContain('json-ld[1][1].offers.price');
    const equinox = await page(ownerA.client, `/admin/inventory/vehicles/${await vehicleIdOf(VIN.equinox)}`);
    expect(equinox.body).toContain('Not on the source');
  });

  it('step 3: a car missing twice is gone; another one is missing now', async () => {
    unlist(site, [V.outback, V.equinox]);
    const third = await sync();
    expect(third.counts).toMatchObject({ markedGone: 1, markedMissing: 1 });
    const gone = await page(ownerA.client, '/admin/inventory?filter=gone');
    expect(gone.body).toContain(VIN.outback);
    expect(gone.body).not.toContain(VIN.equinox);
    const missing = await page(ownerA.client, '/admin/inventory?filter=missing');
    expect(missing.body).toContain(VIN.equinox);
    expect(missing.body).not.toContain(VIN.outback);
    const outback = await page(ownerA.client, `/admin/inventory/vehicles/${await vehicleIdOf(VIN.outback)}`);
    expect(outback.body).toContain('Gone');
    expect(outback.body).toMatch(/Marked gone/);
  });

  it('step 4: a page that fails makes the run partial; the run page lists the address and the source is failing', async () => {
    site.fail(V.cx5, 500);
    const fourth = await sync();
    expect(fourth.state).toBe('PARTIAL');

    const sources = await page(ownerA.client, '/admin/inventory/sources');
    expect(sources.body).toContain('<span class="badge bad">Failing</span>');
    expect(sources.body).not.toContain('<span class="badge good">Fresh</span>');
    expect(sources.body).toContain('Some pages of the website could not be read');

    const detail = await page(ownerA.client, `/admin/inventory/sources/${sourceA}`);
    expect(detail.status).toBe(200);
    for (const r of runs) expect(detail.body).toContain(`/admin/inventory/runs/${r.runId}`);
    expect(detail.body).toContain('Partly done');
    expect(detail.body).toContain('Started by staff');

    const runPage = await page(ownerA.client, `/admin/inventory/runs/${fourth.runId}`);
    expect(runPage.status).toBe(200);
    expect(runPage.body).toContain(`${site.origin}${V.cx5}`);
    expect(runPage.body).toContain('The website answered with an error');

    const firstRun = await page(ownerA.client, `/admin/inventory/runs/${runs[0]!.runId}`);
    expect(firstRun.body).toContain(VIN.tacoma);
    expect(firstRun.body).toContain('No price');
    expect(firstRun.body).toContain('MISSING_PRICE');

    const issues = await page(ownerA.client, '/admin/inventory/issues');
    expect(issues.status).toBe(200);
    expect(issues.body).toContain(VIN.tacoma);
    expect(issues.body).toContain('No price');
    // The evidence address is a link that opens outside the dashboard.
    expect(issues.body).toMatch(new RegExp(`<a href="${site.origin.replace(/[.]/g, '\\.')}/inventory/[^"]+" rel="noopener noreferrer" target="_blank">`));

    const withIssues = await page(ownerA.client, '/admin/inventory?filter=issues');
    expect(withIssues.status).toBe(200);
  });
});

describe('every new page', () => {
  const pages = () => [
    '/admin/inventory/sources',
    '/admin/inventory/sources/new',
    `/admin/inventory/sources/${sourceA}`,
    `/admin/inventory/runs/${runs[0]!.runId}`,
    `/admin/inventory/runs/${runs[3]!.runId}`,
    '/admin/inventory',
    '/admin/inventory?filter=new',
    '/admin/inventory?filter=changed',
    '/admin/inventory?filter=missing',
    '/admin/inventory?filter=gone',
    '/admin/inventory?filter=issues',
    `/admin/inventory?filter=${encodeURIComponent(HOSTILE)}`,
    '/admin/inventory/issues',
  ];

  it('renders for the owning tenant with no script, the strict CSP, and hostile values escaped', async () => {
    const cx5 = await vehicleIdOf(VIN.cx5);
    for (const urlPath of [...pages(), `/admin/inventory/vehicles/${cx5}`]) {
      const res = await page(ownerA.client, urlPath);
      expect(res.status, urlPath).toBe(200);
      expect(res.csp, urlPath).toContain("default-src 'none'");
      expect(res.body, urlPath).not.toMatch(/<script/i);
      expect(res.body, urlPath).not.toMatch(/<img src=x/i);
    }
    const detail = await page(ownerA.client, `/admin/inventory/sources/${sourceA}`);
    expect(detail.body).toContain('Ridgeline site &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(detail.body).toContain('GM approved &lt;script&gt;');
    const list = await page(ownerA.client, '/admin/inventory/sources');
    expect(list.body).toContain('Ridgeline &lt;script&gt;');
  });

  it('the layout links to the new pages', async () => {
    const res = await page(ownerA.client, '/admin/inventory');
    for (const href of ['/admin/inventory/sources', '/admin/inventory', '/admin/inventory/issues']) expect(res.body).toContain(`href="${href}"`);
  });

  it("another tenant gets 404 for this tenant's source, run and vehicle, and sees none of its rows in the lists", async () => {
    const cx5 = await vehicleIdOf(VIN.cx5);
    for (const urlPath of [`/admin/inventory/sources/${sourceA}`, `/admin/inventory/runs/${runs[0]!.runId}`, `/admin/inventory/vehicles/${cx5}`]) {
      const res = await page(ownerB.client, urlPath);
      expect(res.status, urlPath).toBe(404);
      expect(res.body, urlPath).not.toContain('Ridgeline');
    }
    for (const urlPath of ['/admin/inventory/sources', '/admin/inventory', '/admin/inventory?filter=gone', '/admin/inventory/issues']) {
      const res = await page(ownerB.client, urlPath);
      expect(res.status, urlPath).toBe(200);
      expect(res.body, urlPath).not.toContain('Ridgeline');
      for (const vin of [VIN.cx5, VIN.outback, VIN.tacoma]) expect(res.body, urlPath).not.toContain(vin);
    }
    // Tenant B sees its own source.
    expect((await page(ownerB.client, '/admin/inventory/sources')).body).toContain('Bravo website');
    expect((await page(ownerB.client, `/admin/inventory/sources/${sourceB}`)).status).toBe(200);
    // The create form offers only the staff member's own dealerships.
    const form = await page(ownerB.client, '/admin/inventory/sources/new');
    expect(form.body).toContain(dealershipB);
    expect(form.body).not.toContain(dealershipA);
  });

  it('a vehicle id that does not exist is 404', async () => {
    expect((await page(ownerA.client, '/admin/inventory/vehicles/veh_nope')).status).toBe(404);
    expect((await page(ownerA.client, '/admin/inventory/runs/isr_nope')).status).toBe(404);
    expect((await page(ownerA.client, '/admin/inventory/sources/src_nope')).status).toBe(404);
  });
});

describe('every new POST', () => {
  const validForm = (): Record<string, string> => ({
    dealership_id: dealershipA,
    kind: 'website_structured',
    name: 'Second site',
    base_url: 'https://www.second-site.test/',
    refresh_interval_minutes: '360',
    listing_paths: '/inventory/',
    max_pages: '50',
    min_delay_ms: '1000',
    extra_config: '',
    authorization_note: 'Owner approved reading our public pages',
  });
  const posts = () => [
    { path: '/admin/inventory/sources', fields: validForm() },
    { path: `/admin/inventory/sources/${sourceA}`, fields: { ...validForm(), name: 'Renamed' } },
    { path: `/admin/inventory/sources/${sourceA}/pause`, fields: {} },
    { path: `/admin/inventory/sources/${sourceA}/resume`, fields: {} },
    { path: `/admin/inventory/sources/${sourceA}/run`, fields: {} },
    { path: `/admin/inventory/sources/${sourceA}/probe`, fields: {} },
  ];
  const snapshot = async () => ({
    sources: await db().query('SELECT source_id, name, status, base_url, config, updated_at FROM inventory_sources ORDER BY source_id'),
    runs: await db().query('SELECT run_id FROM inventory_sync_runs ORDER BY run_id'),
    audits: Number((await db().one('SELECT count(*) AS n FROM audit_events'))!['n']),
  });

  it('refuses a missing, wrong or foreign CSRF value with 403 and changes nothing', async () => {
    const before = await snapshot();
    for (const { path: urlPath, fields } of posts()) {
      for (const csrf of [{}, { csrf: 'wrong' }, { csrf: ownerB.csrf }] as Record<string, string>[]) {
        const res = await ownerA.client.postForm(urlPath, { ...fields, ...csrf });
        expect(res.status, `${urlPath} ${JSON.stringify(csrf)}`).toBe(403);
        const body = await res.text();
        expect(body).toContain('This form has expired');
        expect(body).not.toMatch(/<script/i);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("refuses another tenant's source with 404 and changes nothing", async () => {
    const before = await snapshot();
    for (const { path: urlPath, fields } of posts().slice(1)) {
      const res = await ownerB.client.postForm(urlPath, { ...fields, csrf: ownerB.csrf });
      expect(res.status, urlPath).toBe(404);
    }
    // Creating a source at another tenant's dealership is refused too.
    const res = await ownerB.client.postForm('/admin/inventory/sources', { ...validForm(), csrf: ownerB.csrf });
    expect(res.status).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it('run now creates a manual run only for the tenant that owns the source', async () => {
    const beforeA = await runCount(sourceA);
    const beforeB = await runCount(sourceB);
    expect((await ownerB.client.postForm(`/admin/inventory/sources/${sourceA}/run`, { csrf: ownerB.csrf })).status).toBe(404);
    expect((await ownerA.client.postForm(`/admin/inventory/sources/${sourceB}/run`, { csrf: ownerA.csrf })).status).toBe(404);
    expect(await runCount(sourceA)).toBe(beforeA);
    expect(await runCount(sourceB)).toBe(beforeB);

    clock.t += HOUR;
    const res = await ownerA.client.postForm(`/admin/inventory/sources/${sourceA}/run`, { csrf: ownerA.csrf });
    expect(res.status).toBe(303);
    const location = res.headers.get('location') ?? '';
    expect(location).toMatch(/^\/admin\/inventory\/runs\/isr_/);
    await inventorySyncFor(t.cloud)!.idle();
    expect(await runCount(sourceA)).toBe(beforeA + 1);
    expect(await runCount(sourceB)).toBe(beforeB);
    const runId = decodeURIComponent(location.split('/').pop()!);
    const run = (await db().one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId]))!;
    expect(run).toMatchObject({ source_id: sourceA, tenant_id: t.tenantId, trigger: 'MANUAL', requested_by_user_id: adminA.userId });
    const view = await page(ownerA.client, location);
    expect(view.status).toBe(200);
    expect(view.body).toContain('Started by staff');
  });

  it('creates a source from the form, with its authorization note, and audits it', async () => {
    const res = await ownerA.client.postForm('/admin/inventory/sources', { ...validForm(), csrf: ownerA.csrf });
    expect(res.status).toBe(303);
    const created = (await db().one("SELECT * FROM inventory_sources WHERE name = 'Second site'"))!;
    // Changed on purpose 2026-12-01 (inventory sprint): a source added from the form is saved as a draft (PAUSED) and
    // reads nothing until its website was tested and it was activated. This used to expect ACTIVE.
    expect(created).toMatchObject({ tenant_id: t.tenantId, dealership_id: dealershipA, kind: 'website_structured', base_url: 'https://www.second-site.test/', status: 'PAUSED', collector: 'CLOUD' });
    expect(created['authorization_note']).toBe('Owner approved reading our public pages');
    expect(created['config']).toEqual({ listingPaths: ['/inventory/'], maxPages: 50, minDelayMs: 1000 });
    expect(res.headers.get('location')).toBe(`/admin/inventory/sources/${created['source_id']}`);
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SOURCE_CREATED' AND target = $1", [created['source_id']])).toBeDefined();

    // The same address again is refused in plain words.
    const again = await ownerA.client.postForm('/admin/inventory/sources', { ...validForm(), csrf: ownerA.csrf });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain('already has a source with this address');

    // Without the authorization note nothing is saved.
    const noNote = await ownerA.client.postForm('/admin/inventory/sources', { ...validForm(), name: 'Third', base_url: 'https://www.third.test/', authorization_note: '', csrf: ownerA.csrf });
    expect(noNote.status).toBe(400);
    expect(await db().one("SELECT 1 FROM inventory_sources WHERE name = 'Third'")).toBeUndefined();

    // Extra settings that are not JSON are refused in plain words.
    const badJson = await ownerA.client.postForm('/admin/inventory/sources', { ...validForm(), name: 'Fourth', base_url: 'https://www.fourth.test/', extra_config: '{nope', csrf: ownerA.csrf });
    expect(badJson.status).toBe(400);
    expect(await badJson.text()).toContain('Extra settings');
  });

  it('creates a website_html or website_json source from the extra settings, with the adapter config shown as the example', async () => {
    const form = await page(ownerA.client, '/admin/inventory/sources/new');
    expect(form.status).toBe(200);
    // The examples under the box are the adapters' own shapes, escaped.
    for (const kind of ['website_html', 'website_json'] as const) {
      const example = SOURCE_CONFIG_EXAMPLES[kind].example;
      expect(form.body).toContain(esc(JSON.stringify(example, null, 2)));
      const name = `From the example ${kind}`;
      const res = await ownerA.client.postForm('/admin/inventory/sources', {
        ...validForm(),
        kind,
        name,
        base_url: `https://www.${kind.replace('_', '-')}.test/`,
        extra_config: JSON.stringify(example),
        csrf: ownerA.csrf,
      });
      expect(res.status, kind).toBe(303);
      const created = (await db().one('SELECT kind, config FROM inventory_sources WHERE name = $1', [name]))!;
      expect(created['kind']).toBe(kind);
      // Stored as the adapter's config (no listingPaths, which only website_structured has), and the adapter accepts it.
      expect(created['config']).not.toHaveProperty('listingPaths');
      expect(checkSourceConfig(kind, created['config'])).toEqual({ ok: true, config: created['config'] });
    }
    // The old website_html shape is refused, naming the field.
    const old = await ownerA.client.postForm('/admin/inventory/sources', {
      ...validForm(),
      kind: 'website_html',
      name: 'Old html shape',
      base_url: 'https://www.old-html.test/',
      extra_config: JSON.stringify({ selectors: { item: '.car' } }),
      csrf: ownerA.csrf,
    });
    expect(old.status).toBe(400);
    expect(await old.text()).toContain('config.search');
    expect(await db().one("SELECT 1 FROM inventory_sources WHERE name = 'Old html shape'")).toBeUndefined();
  });

  it('edits, pauses and resumes a source, each audited', async () => {
    const created = (await db().one("SELECT * FROM inventory_sources WHERE name = 'Second site'"))!;
    const id = created['source_id'] as string;
    const edit = await ownerA.client.postForm(`/admin/inventory/sources/${id}`, { ...validForm(), name: 'Second site renamed', max_pages: '80', authorization_note: '', csrf: ownerA.csrf });
    expect(edit.status).toBe(303);
    const edited = await sourceRow(id);
    expect(edited).toMatchObject({ name: 'Second site renamed' });
    expect(edited['config']).toMatchObject({ maxPages: 80 });
    expect(edited['authorization_note']).toBe('Owner approved reading our public pages');

    // An operator may pause, but not edit.
    expect((await operatorA.client.postForm(`/admin/inventory/sources/${id}/pause`, { csrf: operatorA.csrf })).status).toBe(303);
    expect((await sourceRow(id))['status']).toBe('PAUSED');
    const opEdit = await operatorA.client.postForm(`/admin/inventory/sources/${id}`, { ...validForm(), name: 'Operator rename', csrf: operatorA.csrf });
    expect(opEdit.status).toBe(403);
    expect(await opEdit.text()).toContain('Only a dealership admin');
    // A paused source does not run.
    const paused = await ownerA.client.postForm(`/admin/inventory/sources/${id}/run`, { csrf: ownerA.csrf });
    expect(paused.status).toBe(409);
    expect(await paused.text()).toContain('paused');
    expect(await runCount(id)).toBe(0);

    expect((await ownerA.client.postForm(`/admin/inventory/sources/${id}/resume`, { authorization_note: '', csrf: ownerA.csrf })).status).toBe(303);
    expect((await sourceRow(id))['status']).toBe('ACTIVE');
    const actions = (await db().query('SELECT action FROM audit_events WHERE target = $1 ORDER BY at', [id])).map((r) => r['action']);
    expect(actions).toEqual(expect.arrayContaining(['INVENTORY_SOURCE_UPDATED', 'INVENTORY_SOURCE_PAUSED', 'INVENTORY_SOURCE_RESUMED']));
  });
});

describe('test this website (inv-6-staff-probe-preview)', () => {
  // A fresh copy of the fixture site: the steps above changed site A. One model carries a hostile value.
  let probeSite: DealerSite;
  let probeSource: string;
  const HOSTILE_JSON = String.raw`Outback \u003cscript\u003ealert(1)\u003c/script\u003e\u003cimg src=x onerror=alert(2)\u003e`;
  const TABLES = ['vehicles', 'vehicle_changes', 'vehicle_photos', 'inventory_observations', 'inventory_candidates', 'inventory_vehicle_state', 'inventory_sync_runs', 'listing_plans', 'listings', 'jobs'];
  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of TABLES) out[table] = Number((await db().one(`SELECT count(*) AS n FROM ${table}`))!['n']);
    return out;
  };

  beforeAll(async () => {
    probeSite = await serveDealerSite(FIXTURE, { host: HOST });
    editPage(probeSite, V.outback, '"model": "Outback"', `"model": "${HOSTILE_JSON}"`);
    probeSource = (
      await createInventorySource(
        t.cloud,
        adminA,
        { dealershipId: dealershipA, kind: 'website_structured', name: 'Website test source', baseUrl: `${probeSite.origin}/`, authorizationNote: 'GM approved the test', config: { minDelayMs: 250 } },
        { allowTestHosts: true },
      )
    )['source_id'] as string;
  });

  afterAll(async () => {
    await probeSite?.close();
  });

  it('shows the button and "not tested yet" before a test', async () => {
    const view = await page(ownerA.client, `/admin/inventory/sources/${probeSource}`);
    expect(view.status).toBe(200);
    expect(view.body).toContain('Test this website');
    expect(view.body).toContain(`action="/admin/inventory/sources/${probeSource}/probe"`);
    expect(view.body).toContain('Not tested yet');
  });

  it('tests the website, shows a review table and writes no vehicle, plan or job', async () => {
    const before = await counts();
    const res = await ownerA.client.postForm(`/admin/inventory/sources/${probeSource}/probe`, { csrf: ownerA.csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/admin/inventory/sources/${probeSource}`);
    expect(await counts()).toEqual(before);
    expect(probeSite.requests.some((r) => r.startsWith('/media/'))).toBe(false);

    const view = await page(ownerA.client, `/admin/inventory/sources/${probeSource}`);
    expect(view.status).toBe(200);
    expect(view.body).not.toMatch(/<script/i);
    expect(view.body).not.toContain('<img src=x');
    expect(view.body).toContain('Last website test');
    expect(view.body).toContain('This website can be read');
    expect(view.body).toContain('TESTMARKET');
    expect(view.body).toContain('Nothing. This was a test');
    // VIN with its check, price, mileage and photo count.
    expect(view.body).toContain(VIN.outback);
    expect(view.body).toContain('Valid');
    expect(view.body).toContain('Check digit wrong');
    expect(view.body).toContain('$24,995');
    expect(view.body).toContain('41,250 mi');
    expect(view.body).toContain('Photo 1');
    expect(view.body).toContain('No price');
    expect(view.body).toContain('Duplicate, skipped');
    // The hostile model is shown as text, escaped.
    expect(view.body).toContain('Outback &lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(view.csp).toContain("default-src 'none'");
    expect(view.csp).not.toContain('script-src');
    // Audited as a website test, nothing else.
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SOURCE_PROBED' AND target = $1", [probeSource])).toBeDefined();
  });

  it('an operator may test too; another tenant gets 404 and never sees the result', async () => {
    expect((await operatorA.client.postForm(`/admin/inventory/sources/${probeSource}/probe`, { csrf: operatorA.csrf })).status).toBe(303);
    const requests = probeSite.requests.length;
    const foreign = await ownerB.client.postForm(`/admin/inventory/sources/${probeSource}/probe`, { csrf: ownerB.csrf });
    expect(foreign.status).toBe(404);
    expect(probeSite.requests.length).toBe(requests);
    expect((await page(ownerB.client, `/admin/inventory/sources/${probeSource}`)).status).toBe(404);
    // Tenant B's own source has no result from tenant A's test.
    const own = await page(ownerB.client, `/admin/inventory/sources/${sourceB}`);
    expect(own.status).toBe(200);
    expect(own.body).not.toContain(VIN.outback);
    expect(own.body).toContain('Not tested yet');
  });

  // Changed on purpose 2026-12-01 (inventory sprint): a paused source can be tested, so a site is tested before its
  // source is switched on. This used to expect 409 and a "paused" page. A disabled source is still refused
  // (test/cloud.inventory-preview.test.ts).
  it('a bot check is reported as such, and a paused source can still be tested', async () => {
    probeSite.challenge(V.cx5);
    const res = await ownerA.client.postForm(`/admin/inventory/sources/${probeSource}/probe`, { csrf: ownerA.csrf });
    expect(res.status).toBe(303);
    const view = await page(ownerA.client, `/admin/inventory/sources/${probeSource}`);
    expect(view.body).toContain('The website stopped us');
    expect(view.body).toContain('did not try to get past it');
    expect(view.body).toContain('CHALLENGE_PAGE');

    expect((await ownerA.client.postForm(`/admin/inventory/sources/${probeSource}/pause`, { csrf: ownerA.csrf })).status).toBe(303);
    const paused = await ownerA.client.postForm(`/admin/inventory/sources/${probeSource}/probe`, { csrf: ownerA.csrf });
    expect(paused.status).toBe(303);
    const after = await page(ownerA.client, `/admin/inventory/sources/${probeSource}`);
    expect(after.body).toContain('CHALLENGE_PAGE'); // the test ran again and met the same bot check
  });
});
