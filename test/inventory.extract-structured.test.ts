import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStructuredSource,
  isRateLimited,
  runInventorySource,
  stopsTheRun,
  toExtractionError,
  type RunOptions,
} from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher, FetchError } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { MAX_SNIPPET_LENGTH } from '../src/cloud/inventory/normalize/index.js';
import { VEHICLE_FIELDS, type ExtractedVehicle, type ExtractionResult, type InventorySource } from '../src/cloud/inventory/model.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The website_structured adapter against a synthetic dealership site (test/fixtures/dealer-sites/ridgeline-motors,
 * original content). The site listens on 127.0.0.1, port 0, and is reached as www.ridgeline-motors.test through the
 * stub resolver, through the real safe fetcher. Nothing here touches the network beyond that local server.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-11T09:00:00.000Z');

const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  tacoma: '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
  f150: '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
  equinox: '/inventory/certified-2020-chevrolet-equinox-lt-2GNAXUEV0L6123456/',
  rogue: '/inventory/used-2018-nissan-rogue-sv-5N1AT2MV7JC812345/',
  wrangler: '/inventory/used-2017-jeep-wrangler-unlimited-sahara-1C4BJWDGXHL612345/',
  escape: '/inventory/used-2014-ford-escape-se-stock-RM1008/',
  crv: '/inventory/used-2020-honda-cr-v-ex-7FARW2H5XLE012345/',
  crvAgain: '/vehicles/2020-honda-cr-v-ex-awd.html',
};
const ALL_VDPS = Object.values(V);

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

interface ExpectedField {
  value: unknown;
  provenance: string;
  locator?: string;
  rule?: string;
}
interface Expected {
  complete: boolean;
  pagesFetched: number;
  vehicles: { page: string; sourceKey: string; fields: Record<string, ExpectedField> }[];
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function dealerSite(): Promise<DealerSite> {
  const site = await serveDealerSite(FIXTURE, { host: HOST });
  cleanups.push(() => site.close());
  return site;
}

function expected(site: DealerSite): Expected {
  return JSON.parse(readFileSync(path.join(FIXTURE, 'expected.json'), 'utf8').split('{{origin}}').join(site.origin)) as Expected;
}

async function extract(
  site: DealerSite,
  options: { config?: unknown; adapter?: InventorySource<never>; signal?: AbortSignal; heartbeat?: () => Promise<void> } = {},
): Promise<ExtractionResult> {
  const clock = new FakeClock();
  const fetcher = createSafeFetcher({
    contactUrl: CONTACT,
    resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    totalTimeoutMs: 500,
  });
  const run: RunOptions = {
    fetcher,
    clock,
    source: { sourceId: 'src-ridgeline', tenantId: 'tenant-1', dealershipId: 'dealer-1', kind: 'website_structured', baseUrl: `${site.origin}/` },
    config: options.config ?? {},
    runId: 'run-1',
  };
  if (options.signal) run.signal = options.signal;
  if (options.heartbeat) run.heartbeat = options.heartbeat;
  return runInventorySource((options.adapter ?? createStructuredSource()) as InventorySource<unknown>, run);
}

const page = (body: string, ld?: string) =>
  `<!DOCTYPE html><html><head><title>Vehicle</title>${ld === undefined ? '' : `<script type="application/ld+json">${ld}</script>`}</head><body><main>${body}</main></body></html>`;

const keyOf = (v: ExtractedVehicle) => v.sourceKey;
const urlOf = (v: ExtractedVehicle) => v.vehicle.sourceUrl.value;

describe('website_structured adapter on the ridgeline-motors fixture', () => {
  it('extracts every vehicle exactly as expected.json, field by field with provenance and locators', async () => {
    const site = await dealerSite();
    const want = expected(site);
    const heartbeats: number[] = [];
    const result = await extract(site, { heartbeat: async () => void heartbeats.push(1) });

    expect(result.errors).toEqual([]);
    expect(result.unsupportedReason).toBeUndefined();
    expect(result.complete).toBe(want.complete);
    expect(result.pagesFetched).toBe(want.pagesFetched);
    expect(result.vehicles.map(urlOf)).toEqual(want.vehicles.map((v) => site.origin + v.page));

    for (const [i, exp] of want.vehicles.entries()) {
      const got = result.vehicles[i]!;
      const pageUrl = site.origin + exp.page;
      expect(got.sourceKey, exp.page).toBe(exp.sourceKey);
      expect(Object.keys(exp.fields).sort(), `${exp.page}: expected.json lists every field`).toEqual([...VEHICLE_FIELDS].sort());
      for (const name of VEHICLE_FIELDS) {
        const field = got.vehicle[name];
        const e = exp.fields[name]!;
        expect(
          { value: field.value, provenance: field.provenance, locator: field.evidence?.locator, rule: field.evidence?.rule },
          `${exp.page} ${name}`,
        ).toEqual({ value: e.value, provenance: e.provenance, locator: e.locator, rule: e.rule });
        expect(field.evidence?.url, `${exp.page} ${name} evidence url`).toBe(pageUrl);
        expect((field.evidence?.snippet ?? '').length, `${exp.page} ${name} snippet`).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
      }
      expect(Date.parse(got.vehicle.observedAt)).toBeGreaterThanOrEqual(START);
      expect(got.vehicle.observedAt).toBe(new Date(Date.parse(got.vehicle.observedAt)).toISOString());
      expect(got.evidence.urls).toEqual([pageUrl]);
      expect(got.evidence.pageSha256).toMatch(/^[0-9a-f]{64}$/);
      for (const snippet of Object.values(got.evidence.snippets ?? {})) expect(snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
    }

    // The analytics payload's VIN on the Outback page and the "similar vehicles" microdata are not vehicles.
    expect(JSON.stringify(result)).not.toContain('1HGCM82633A004352');
    expect(result.vehicles.filter((v) => v.sourceKey === '4S4BSANC6K3212345')).toHaveLength(1);
    // The CR-V is listed on two pages: two records with one key, for sync to settle (DUPLICATE_IN_SOURCE).
    expect(result.vehicles.filter((v) => v.sourceKey === '7FARW2H5XLE012345').map(urlOf)).toEqual([site.origin + V.crv, site.origin + V.crvAgain]);
    // Only robots.txt, the sitemaps and vehicle pages were read: no listing, blog or cross-origin page.
    expect(site.requests.filter((r) => r !== '/robots.txt').sort()).toEqual(['/sitemap_index.xml', '/sitemaps/inventory.xml', '/sitemaps/pages.xml', ...ALL_VDPS].sort());
    expect(site.hits('/sitemap.xml')).toBe(0);
    // One heartbeat after every request the adapter makes.
    expect(heartbeats.length).toBe(result.pagesFetched);
  });

  it('keeps the heartbeat going while pages fail', async () => {
    const site = await dealerSite();
    for (const vdp of ALL_VDPS) site.fail(vdp, 500);
    let beats = 0;
    const result = await extract(site, { heartbeat: async () => void beats++ });
    expect(result.vehicles).toEqual([]);
    expect(result.errors).toHaveLength(ALL_VDPS.length);
    expect(result.pagesFetched).toBe(4 + ALL_VDPS.length);
    expect(beats).toBe(result.pagesFetched);
  });

  it('is incomplete when one vehicle page answers 500, and names that page', async () => {
    const site = await dealerSite();
    site.fail(V.equinox, 500);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'HTTP_STATUS', url: site.origin + V.equinox, detail: expect.stringMatching(/^HTTP_ERROR: .*500/) }]);
    expect(result.vehicles).toHaveLength(9);
    expect(result.vehicles.map(urlOf)).not.toContain(site.origin + V.equinox);
    expect(site.hits(V.equinox)).toBe(3); // the fetcher's two retries, then the adapter moves on
    expect(result.unsupportedReason).toBeUndefined();
  });

  it('is incomplete with HTTP_STATUS when a vehicle page is gone (404)', async () => {
    const site = await dealerSite();
    site.remove(V.wrangler);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'HTTP_STATUS', url: site.origin + V.wrangler, detail: expect.stringMatching(/404/) }]);
    expect(result.vehicles).toHaveLength(9);
  });

  it('records a timeout as FETCH_FAILED for that page and reads the rest', async () => {
    const site = await dealerSite();
    site.timeout(V.tacoma);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + V.tacoma, detail: expect.stringMatching(/^TIMEOUT: /) }]);
    expect(result.vehicles).toHaveLength(9);
  });

  it('stops at a bot challenge and never retries or works around it', async () => {
    const site = await dealerSite();
    site.challenge(V.f150);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'CHALLENGE_PAGE', url: site.origin + V.f150, detail: expect.stringMatching(/^BLOCKED_BY_SITE: /) }]);
    expect(result.vehicles.map(urlOf)).toEqual([site.origin + V.outback, site.origin + V.tacoma]);
    expect(site.hits(V.f150)).toBe(1);
    expect(site.hits(V.cx5)).toBe(0);
  });

  it.each([
    ['429 without Retry-After', 429, {}, 1],
    ['429 with a short Retry-After (the fetcher waits and retries twice)', 429, { 'retry-after': '1' }, 3],
    ['429 with a Retry-After longer than the fetcher waits', 429, { 'retry-after': '3600' }, 1],
    ['503 with Retry-After', 503, { 'retry-after': '3600' }, 1],
  ])('stops the run when the site rate-limits it: %s', async (_name, status, headers, hits) => {
    const site = await dealerSite();
    site.fail(V.f150, status, headers);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      { code: 'HTTP_STATUS', url: site.origin + V.f150, detail: expect.stringMatching(new RegExp(`^HTTP_ERROR: HTTP ${status}; the site asked this crawler to back off`)) },
    ]);
    expect(result.vehicles.map(urlOf)).toEqual([site.origin + V.outback, site.origin + V.tacoma]);
    expect(site.hits(V.f150)).toBe(hits);
    expect(site.hits(V.cx5)).toBe(0);
  });

  it('stops the run when a sitemap answers 429, before any vehicle page', async () => {
    const site = await dealerSite();
    site.fail('/sitemaps/inventory.xml', 429);
    const result = await extract(site);
    expect(result).toMatchObject({ vehicles: [], complete: false });
    expect(result.unsupportedReason).toBeUndefined();
    expect(result.errors).toEqual([{ code: 'HTTP_STATUS', url: `${site.origin}/sitemaps/inventory.xml`, detail: expect.stringMatching(/back off/) }]);
    expect(site.hits('/sitemaps/pages.xml')).toBe(0);
    expect(ALL_VDPS.map((p) => site.hits(p))).toEqual(ALL_VDPS.map(() => 0));
  });

  it('never reads a vehicle page robots.txt disallows', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nDisallow: /admin/\nDisallow: /inventory/used-2018-nissan-rogue\n\nSitemap: {{origin}}/sitemap_index.xml\n');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'NOT_ALLOWED_BY_ROBOTS', url: site.origin + V.rogue, detail: expect.stringMatching(/^ROBOTS_DISALLOWED: /) }]);
    expect(site.hits(V.rogue)).toBe(0);
    expect(result.vehicles).toHaveLength(9);
  });

  it('stops at maxPages with PAGE_LIMIT', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: { maxPages: 6 } });
    expect(result.complete).toBe(false);
    expect(result.pagesFetched).toBe(6);
    expect(result.vehicles.map(urlOf)).toEqual([site.origin + V.outback, site.origin + V.tacoma]);
    expect(result.errors).toEqual([{ code: 'PAGE_LIMIT', url: site.origin + V.f150, detail: expect.stringMatching(/maxPages 6.*8 vehicle pages not read/) }]);
    expect(site.hits(V.f150)).toBe(0);
  });

  it('reads only the vehicle pages a configured pattern matches', async () => {
    const site = await dealerSite();
    const result = await extract(site, { adapter: createStructuredSource({ vdpPattern: /^\/vehicles\// }) as InventorySource<never> });
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(urlOf)).toEqual([site.origin + V.crvAgain]);
    expect(result.pagesFetched).toBe(5);
  });

  it('falls back to /sitemap.xml when robots.txt names no sitemap', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nDisallow: /admin/\n');
    site.replacePage(
      '/sitemap.xml',
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}${V.outback}</loc></url><url><loc><![CDATA[{{origin}}${V.wrangler}]]></loc></url><url><loc>{{origin}}/about/</loc></url></urlset>`,
      'application/xml',
    );
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['4S4BSANC6K3212345', '1C4BJWDGXHL612345']);
    expect(result.vehicles[1]!.vehicle.availability.value).toBe('SOLD');
  });

  it('reads the Sitemap lines of a robots.txt served as text/html', async () => {
    const site = await dealerSite();
    site.replacePage('/robots.txt', 'User-agent: *\nDisallow: /admin/\nSitemap: {{origin}}/feeds/inventory.xml\n', 'text/html; charset=utf-8');
    site.replacePage(
      '/feeds/inventory.xml',
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}${V.outback}</loc></url><url><loc>{{origin}}${V.wrangler}</loc></url></urlset>`,
      'application/xml',
    );
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['4S4BSANC6K3212345', '1C4BJWDGXHL612345']);
    expect(site.hits('/sitemap.xml')).toBe(0);
    // The fetcher's own robots check, the adapter's read as robots text (refused: HTML), and its read as a page.
    expect(site.hits('/robots.txt')).toBe(3);
  });

  // #442, live 2026-12-11: Toyota of Westfield's robots.txt names /dealer-inspire-inventory/geositemap, an ordinary web
  // page. Counting it as a failed sitemap left every run PARTIAL, and the planner holds creates until a run succeeds.
  const GEO = '/dealer-inspire-inventory/geositemap';
  const GEO_PAGE = '<!DOCTYPE html><html><head><title>Locations</title></head><body><main>Our locations</main></body></html>';

  it('skips a Sitemap line that answers with a web page when the other sitemaps list vehicle pages (#442)', async () => {
    const site = await dealerSite();
    site.setRobots(`User-agent: *\nDisallow: /admin/\nSitemap: {{origin}}${GEO}\nSitemap: {{origin}}/sitemap_index.xml\n`);
    site.replacePage(GEO, GEO_PAGE, 'text/html; charset=UTF-8');
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles).toHaveLength(ALL_VDPS.length);
    expect(site.hits(GEO)).toBe(1);
  });

  it('skips a sitemap index entry that answers with a web page when the other sitemaps list vehicle pages (#442)', async () => {
    const site = await dealerSite();
    site.replacePage(
      '/sitemap_index.xml',
      `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>{{origin}}/sitemaps/inventory.xml</loc></sitemap><sitemap><loc>{{origin}}${GEO}</loc></sitemap><sitemap><loc>{{origin}}/sitemaps/pages.xml</loc></sitemap></sitemapindex>`,
      'application/xml',
    );
    site.replacePage(GEO, GEO_PAGE, 'application/xhtml+xml');
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles).toHaveLength(ALL_VDPS.length);
  });

  it('keeps a sitemap served as a web page a failure when no sitemap lists a vehicle page, so the site is never read as empty (#442)', async () => {
    const site = await dealerSite();
    site.setRobots(`User-agent: *\nSitemap: {{origin}}${GEO}\n`);
    site.replacePage(GEO, GEO_PAGE, 'text/html; charset=UTF-8');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.vehicles).toEqual([]);
    expect(result.unsupportedReason).toBeUndefined();
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: `${site.origin}${GEO}`, detail: expect.stringMatching(/^BAD_CONTENT_TYPE: .*text\/html/) }]);
  });

  it('still fails a sitemap served as another wrong type, even when the other sitemaps list vehicle pages (#442)', async () => {
    const site = await dealerSite();
    site.setRobots(`User-agent: *\nSitemap: {{origin}}/feeds/odd.json\nSitemap: {{origin}}/sitemap_index.xml\n`);
    site.replacePage('/feeds/odd.json', '{"not":"a sitemap"}', 'application/json');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: `${site.origin}/feeds/odd.json`, detail: expect.stringMatching(/^BAD_CONTENT_TYPE: /) }]);
    expect(result.vehicles).toHaveLength(ALL_VDPS.length);
  });

  it('records PARSE_FAILED for a sitemap index that names an address no parser accepts, and reads its other sitemaps', async () => {
    const site = await dealerSite();
    site.replacePage(
      '/sitemap_index.xml',
      `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>{{origin}}/sitemaps/inventory.xml</loc></sitemap><sitemap><loc>http://</loc></sitemap><sitemap><loc>https://[::1</loc></sitemap><sitemap><loc>{{origin}}/sitemaps/pages.xml</loc></sitemap></sitemapindex>`,
      'application/xml',
    );
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      { code: 'PARSE_FAILED', url: `${site.origin}/sitemap_index.xml`, detail: 'the sitemap index names 2 addresses that are not valid URLs: "http://", "https://[::1"' },
    ]);
    expect(result.vehicles).toHaveLength(ALL_VDPS.length);
    expect(result.unsupportedReason).toBeUndefined();
  });

  it('records PARSE_FAILED for robots.txt when one of its Sitemap lines is not a valid address', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nSitemap: http://\nSitemap: {{origin}}/sitemap_index.xml\n');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      { code: 'PARSE_FAILED', url: `${site.origin}/robots.txt`, detail: 'robots.txt names 1 sitemap address that is not a valid URL: "http://"' },
    ]);
    expect(result.vehicles).toHaveLength(ALL_VDPS.length);
  });

  it('reads microdata when a vehicle page has no JSON-LD', async () => {
    const site = await dealerSite();
    site.replacePage(
      V.outback,
      page(`<div itemscope itemtype="https://schema.org/Car">
  <h1 itemprop="name">2019 Subaru Outback 2.5i Premium</h1>
  <meta itemprop="vehicleIdentificationNumber" content="4S4BSANC6K3212345">
  <span itemprop="sku">RM1001</span>
  <span itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">Subaru</span></span>
  <span itemprop="model">Outback</span> <span itemprop="vehicleConfiguration">2.5i Premium</span>
  <time itemprop="vehicleModelDate" datetime="2019">2019 model year</time>
  <link itemprop="itemCondition" href="https://schema.org/UsedCondition">
  <div itemprop="mileageFromOdometer" itemscope itemtype="https://schema.org/QuantitativeValue"><span itemprop="value">41,250</span> <meta itemprop="unitCode" content="SMI">miles</div>
  <img itemprop="image" src="/media/inventory/RM1001/1.jpg" alt="front"><img itemprop="image" src="/media/inventory/RM1001/2.jpg" alt="side">
  <p itemprop="description">One-owner <b>Outback</b> &amp; heated seats.</p>
  <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
    <span itemprop="priceCurrency" content="USD">$</span><span itemprop="price" content="24995">24,995</span>
    <link itemprop="availability" href="https://schema.org/InStock">
  </div>
  <script>var price = "<span itemprop=\\"price\\">1</span>";</script>
</div>`),
    );
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    const outback = result.vehicles.find((v) => urlOf(v) === site.origin + V.outback)!;
    const vehicle = outback.vehicle;
    expect(outback.sourceKey).toBe('4S4BSANC6K3212345');
    expect(vehicle.vin).toMatchObject({ value: '4S4BSANC6K3212345', provenance: 'observed', evidence: { locator: 'microdata[0].vehicleIdentificationNumber' } });
    expect(vehicle.make).toMatchObject({ value: 'Subaru', evidence: { locator: 'microdata[0].brand.name' } });
    expect(vehicle.year.value).toBe(2019);
    expect(vehicle.condition.value).toBe('USED');
    expect(vehicle.mileage).toMatchObject({ value: 41250, evidence: { locator: 'microdata[0].mileageFromOdometer.value' } });
    expect(vehicle.priceCents).toMatchObject({ value: 2499500, evidence: { locator: 'microdata[0].offers.price' } });
    expect(vehicle.availability.value).toBe('AVAILABLE');
    expect(vehicle.description.value).toBe('One-owner Outback & heated seats.');
    expect(vehicle.photos.value).toEqual([
      { url: `${site.origin}/media/inventory/RM1001/1.jpg`, position: 0 },
      { url: `${site.origin}/media/inventory/RM1001/2.jpg`, position: 1 },
    ]);
  });

  it('fails one page with PARSE_FAILED when it lists several vehicles and none is the page’s own', async () => {
    const site = await dealerSite();
    const car = (vin: string, url: string) => ({ '@type': 'Car', vehicleIdentificationNumber: vin, url: `{{origin}}${url}`, brand: 'Kia', model: 'Soul' });
    site.replacePage(
      V.outback,
      page('<h1>Specials</h1>', JSON.stringify({ '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: [car('KNDJP3A52G7123456', '/specials/1/'), car('KNDJP3A54G7123457', '/specials/2/')] })),
    );
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + V.outback, detail: expect.stringMatching(/2 vehicles/) }]);
    expect(result.vehicles).toHaveLength(9);
  });

  it('fails one page with PARSE_FAILED when its only JSON-LD block is not valid JSON', async () => {
    const site = await dealerSite();
    site.replacePage(V.tacoma, page('<h1>Tacoma</h1>', '{"@type": "Car", "vehicleIdentificationNumber": "3TMCZ5AN1NM412345",}'));
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + V.tacoma, detail: expect.stringMatching(/not valid JSON/) }]);
  });

  it('reports a vehicle with nothing to identify it as RECORD_INVALID and keeps the traversal complete', async () => {
    const site = await dealerSite();
    site.replacePage(V.cx5, page('<h1>Coming soon</h1>', JSON.stringify({ '@type': 'Car', name: 'Arriving soon', offers: { '@type': 'Offer', price: '1' } })));
    const result = await extract(site);
    expect(result.complete).toBe(true);
    expect(result.errors).toEqual([{ code: 'RECORD_INVALID', url: site.origin + V.cx5, detail: expect.stringMatching(/no VIN, stock number, make or model/) }]);
    expect(result.vehicles).toHaveLength(9);
  });

  it('stops when the run is cancelled', async () => {
    const site = await dealerSite();
    const abort = new AbortController();
    let beats = 0;
    // Beats 1-7: robots.txt, the three sitemaps, then the Outback, Tacoma and F-150 pages.
    const result = await extract(site, {
      signal: abort.signal,
      heartbeat: async () => {
        if (++beats === 7) abort.abort();
      },
    });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(urlOf)).toEqual([site.origin + V.outback, site.origin + V.tacoma, site.origin + V.f150]);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + V.cx5, detail: expect.stringMatching(/run cancelled; 7 vehicle pages not read/) }]);
    expect(site.hits(V.cx5)).toBe(0);
  });

  it('refuses an invalid config before fetching anything', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: { maxPages: 0 } });
    expect(result).toMatchObject({ vehicles: [], errors: [], pagesFetched: 0, complete: false, unsupportedReason: expect.stringMatching(/^INVALID_CONFIG: /) });
    expect(site.requests).toEqual([]);
  });
});

describe('UNSUPPORTED_SOURCE', () => {
  it('when the site has no sitemap at all', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nDisallow: /admin/\n');
    const result = await extract(site);
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false });
    expect(result.unsupportedReason).toMatch(/^NO_SITEMAP: robots\.txt names no sitemap and \/sitemap\.xml answered 404/);
  });

  it('when robots.txt is the site’s HTML "not found" page and there is no /sitemap.xml', async () => {
    const site = await dealerSite();
    site.replacePage(
      '/robots.txt',
      '<!DOCTYPE html>\n<html><head><title>Ridgeline Motors</title></head><body>\n<h1>Page not found</h1>\nSitemap: <a href="/site-map/">our site map</a>\n</body></html>\n',
      'text/html; charset=utf-8',
    );
    const result = await extract(site);
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false });
    expect(result.unsupportedReason).toBe('NO_SITEMAP: robots.txt is an HTML page, not a robots file, and /sitemap.xml answered 404');
    expect(site.requests.filter((r) => r !== '/robots.txt')).toEqual(['/sitemap.xml']);
  });

  it('says robots.txt could not be read, and records why, when it has a type no reader accepts', async () => {
    const site = await dealerSite();
    site.replacePage('/robots.txt', 'User-agent: *\nSitemap: {{origin}}/sitemap_index.xml\n', 'application/octet-stream');
    const result = await extract(site);
    expect(result.vehicles).toEqual([]);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      { code: 'FETCH_FAILED', url: `${site.origin}/robots.txt`, detail: expect.stringMatching(/^BAD_CONTENT_TYPE: content type application\/octet-stream/) },
    ]);
    expect(result.unsupportedReason).toMatch(/^NO_SITEMAP: robots\.txt could not be read \(BAD_CONTENT_TYPE: .*\) and \/sitemap\.xml answered 404$/);
    expect(site.hits('/robots.txt')).toBe(2);
  });

  it('when the sitemaps list no page that looks like a vehicle page', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nSitemap: {{origin}}/sitemaps/pages.xml\n');
    site.replacePage(
      '/sitemaps/pages.xml',
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}/</loc></url><url><loc>{{origin}}/about/</loc></url><url><loc>{{origin}}/inventory/</loc></url></urlset>`,
      'application/xml',
    );
    const result = await extract(site);
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false });
    expect(result.unsupportedReason).toMatch(/^NO_VDP_URLS: the sitemaps list 3 page addresses on this site and none matches the vehicle page pattern/);
  });

  it('when no vehicle page carries structured data', async () => {
    const site = await dealerSite();
    for (const vdp of ALL_VDPS) site.replacePage(vdp, page('<h1>2019 Subaru Outback</h1><p>VIN 4S4BSANC6K3212345, $24,995</p>'));
    const result = await extract(site);
    expect(result.vehicles).toEqual([]);
    expect(result.complete).toBe(false);
    expect(result.unsupportedReason).toBe(
      'NO_STRUCTURED_DATA: none of the 10 vehicle pages has schema.org Car, Vehicle or Product data (JSON-LD or microdata)',
    );
    expect(result.errors).toHaveLength(10);
    expect(new Set(result.errors.map((e) => e.code))).toEqual(new Set(['PARSE_FAILED']));
  });
});

describe('stopsTheRun and toExtractionError', () => {
  const httpError = (status: number, headers: Record<string, string> = {}) =>
    new FetchError('HTTP_ERROR', 'https://www.dealer.test/a', `HTTP ${status}`, { status, evidence: { status, headers } });

  it('stops on a rate-limit answer (429, or 503 with Retry-After), not on other server errors', () => {
    const cases: Array<[FetchError, boolean]> = [
      [httpError(429), true],
      [httpError(503, { 'retry-after': '120' }), true],
      [httpError(503), false],
      [httpError(500), false],
      [httpError(404), false],
    ];
    for (const [cause, stops] of cases) {
      expect(isRateLimited(cause), `${cause.status}`).toBe(stops);
      expect(stopsTheRun(toExtractionError(cause, cause.url), cause), `${cause.status}`).toBe(stops);
    }
    expect(isRateLimited(new Error('HTTP 429'))).toBe(false);
  });

  it('cuts an unexpected error message without leaving half a surrogate pair', () => {
    expect(toExtractionError(new Error('a'.repeat(199) + '\u{1F600}'), 'https://www.dealer.test/a').detail).toBe(`unexpected error: ${'a'.repeat(199)}`);
  });
});

describe('network boundary', () => {
  it('fetches only through the safe fetcher: no other HTTP client in src/cloud/inventory', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const root = path.resolve('src/cloud/inventory');
    const outside = files(root).filter((f) => !path.relative(root, f).startsWith('fetch' + path.sep));
    expect(outside.some((f) => f.includes(`${path.sep}extract${path.sep}`))).toBe(true);
    const client = /from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|undici|axios|got|node-fetch)['"]|require\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|undici)['"]|(?<![.\w])fetch\s*\(|XMLHttpRequest|new\s+WebSocket/;
    const offenders = outside.filter((f) => client.test(readFileSync(f, 'utf8'))).map((f) => path.relative(root, f));
    expect(offenders).toEqual([]);
    const loopback = files(path.join(root, 'extract')).filter((f) => /LOOPBACK_FOR_TESTS|test-only/.test(readFileSync(f, 'utf8')));
    expect(loopback).toEqual([]);
  });
});
