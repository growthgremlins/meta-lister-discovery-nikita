import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStructuredSource, runInventorySource, type RunOptions } from '../src/cloud/inventory/extract/index.js';
import { probeSite, type ProbeReport } from '../src/cloud/inventory/extract/probe/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { WebsiteStructuredConfigSchema, type InventorySource } from '../src/cloud/inventory/model.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The source probe against the synthetic dealership fixtures (test/fixtures/dealer-sites, original content), each
 * served on 127.0.0.1, port 0, under its own host name through the stub resolver and the real safe fetcher. The probe
 * suggests a website_structured config only when it read structured vehicle data itself; for every other site it
 * says UNSUPPORTED_SOURCE with the reason. It never suggests an HTML or JSON config: staff write those.
 */

const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-12T09:00:00.000Z');
const SITES = path.resolve('test/fixtures/dealer-sites');

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function serve(fixture: string, host: string): Promise<DealerSite> {
  const site = await serveDealerSite(path.join(SITES, fixture), { host });
  cleanups.push(() => site.close());
  return site;
}

function fetcherFor(host: string, clock: FakeClock) {
  return createSafeFetcher({
    contactUrl: CONTACT,
    resolver: dnsStub({ [host]: ['127.0.0.1'] }).resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    totalTimeoutMs: 500,
  });
}

async function probe(site: DealerSite, options: { signal?: AbortSignal; siteUrl?: string } = {}): Promise<ProbeReport> {
  const clock = new FakeClock();
  return probeSite({ fetcher: fetcherFor(site.host, clock), clock, siteUrl: options.siteUrl ?? `${site.origin}/`, ...(options.signal ? { signal: options.signal } : {}) });
}

function unsupported(report: ProbeReport) {
  if (report.outcome.result !== 'UNSUPPORTED_SOURCE') throw new Error(`expected UNSUPPORTED_SOURCE, got ${JSON.stringify(report.outcome)}`);
  return report.outcome;
}

describe('probe: a site with sitemaps and schema.org vehicle data (ridgeline-motors)', () => {
  const HOST = 'www.ridgeline-motors.test';

  it('reports robots, sitemaps, the vehicle page count and JSON-LD, and suggests a website_structured config', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const report = await probe(site);

    expect(report.robots).toMatchObject({ status: 'ALLOWS' });
    expect(report.robots.sitemaps).toEqual([`${site.origin}/sitemap_index.xml`]);
    expect(report.sitemaps).toEqual([`${site.origin}/sitemap_index.xml`, `${site.origin}/sitemaps/inventory.xml`, `${site.origin}/sitemaps/pages.xml`]);
    expect(report.vdpCount).toBe(10);
    expect(report.samples).toHaveLength(3);
    expect(report.samples.every((s) => s.structuredData === 'JSON_LD')).toBe(true);
    expect(report.jsonLd).toBe(true);
    expect(report.home).toMatchObject({ scriptShell: false, canvas: false });
    expect(report.outcome).toEqual({
      result: 'SUPPORTED',
      kind: 'website_structured',
      config: { maxPages: expect.any(Number), minDelayMs: 1000 },
    });
    // robots, the home page, three sitemaps and three vehicle pages: nothing more.
    expect(report.pagesFetched).toBe(8);
    expect(site.requests.filter((r) => r !== '/robots.txt')).toHaveLength(7);
    expect(site.hits('/robots.txt')).toBe(2); // the fetcher's own robots check, then the probe's read of it
  });

  it('suggests a config the website_structured adapter accepts and runs to a complete result', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const report = await probe(site);
    if (report.outcome.result !== 'SUPPORTED') throw new Error('expected SUPPORTED');
    const config = WebsiteStructuredConfigSchema.parse(report.outcome.config);
    expect(config.maxPages).toBeGreaterThanOrEqual(14); // robots + three sitemaps + ten vehicle pages

    const clock = new FakeClock();
    const run: RunOptions = {
      fetcher: fetcherFor(HOST, clock),
      clock,
      source: { sourceId: 'src-ridgeline', tenantId: 'tenant-1', dealershipId: 'dealer-1', kind: 'website_structured', baseUrl: `${site.origin}/` },
      config: report.outcome.config,
      runId: 'run-probe',
    };
    const result = await runInventorySource(createStructuredSource() as InventorySource<unknown>, run);
    expect(result.complete).toBe(true);
    expect(result.vehicles).toHaveLength(10);
  });

  it('caps the vehicle pages it samples and the sitemaps it reads', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const report = await probe(site);
    expect(report.samples.map((s) => new URL(s.url).pathname)).toEqual([
      '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
      '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
      '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
    ]);
  });

  it('reports a sample page that has no structured data and still suggests the config when another one has it', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.replacePage('/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/', '<!DOCTYPE html><html><body><h1>2019 Subaru Outback</h1></body></html>');
    const report = await probe(site);
    expect(report.samples.map((s) => s.structuredData)).toEqual(['NONE', 'JSON_LD', 'JSON_LD']);
    expect(report.outcome.result).toBe('SUPPORTED');
  });

  it('counts microdata as structured data', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const micro =
      '<!DOCTYPE html><html><body><div itemscope itemtype="https://schema.org/Car"><span itemprop="name">2019 Subaru Outback</span>' +
      '<span itemprop="vehicleIdentificationNumber">4S4BSANC6K3212345</span></div></body></html>';
    for (const p of [
      '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
      '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
      '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
    ]) {
      site.replacePage(p, micro);
    }
    const report = await probe(site);
    expect(report.samples.map((s) => s.structuredData)).toEqual(['MICRODATA', 'MICRODATA', 'MICRODATA']);
    expect(report.jsonLd).toBe(false);
    expect(report.outcome.result).toBe('SUPPORTED');
  });

  it('is NO_SITEMAP when robots.txt names none and /sitemap.xml is missing', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.setRobots('User-agent: *\nDisallow: /admin/\n');
    const report = await probe(site);
    expect(report.robots).toMatchObject({ status: 'ALLOWS', sitemaps: [] });
    expect(report.vdpCount).toBe(0);
    expect(unsupported(report)).toMatchObject({ code: 'NO_SITEMAP', reason: expect.stringContaining('/sitemap.xml answered 404') });
  });

  it('is NO_VDP_URLS when the sitemaps list no vehicle page', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.replacePage('/sitemaps/inventory.xml', '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}/inventory/</loc></url></urlset>', 'application/xml');
    site.replacePage('/sitemaps/pages.xml', '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}/about/</loc></url></urlset>', 'application/xml');
    const report = await probe(site);
    expect(report.vdpCount).toBe(0);
    expect(unsupported(report)).toMatchObject({ code: 'NO_VDP_URLS', reason: expect.stringContaining('list 2 page addresses') });
  });

  it('is FETCH_FAILED, not NO_VDP_URLS, when a sitemap the site names cannot be read', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.remove('/sitemaps/inventory.xml');
    site.replacePage('/sitemaps/pages.xml', '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>{{origin}}/about/</loc></url></urlset>', 'application/xml');
    const report = await probe(site);
    expect(report.errors).toEqual([expect.objectContaining({ code: 'HTTP_STATUS', url: `${site.origin}/sitemaps/inventory.xml` })]);
    expect(unsupported(report)).toMatchObject({ code: 'FETCH_FAILED', reason: expect.stringContaining('/sitemaps/inventory.xml') });
  });

  it('is ROBOTS_UNREADABLE when robots.txt fails, and requests nothing else', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.fail('/robots.txt', 500);
    const report = await probe(site);
    expect(report.robots.status).toBe('UNREADABLE');
    expect(unsupported(report)).toMatchObject({ code: 'ROBOTS_UNREADABLE' });
    expect(new Set(site.requests)).toEqual(new Set(['/robots.txt']));
  });

  it('is CHALLENGE_PAGE when a sample vehicle page is a bot challenge, and stops there', async () => {
    const site = await serve('ridgeline-motors', HOST);
    site.challenge('/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/');
    const report = await probe(site);
    expect(unsupported(report)).toMatchObject({ code: 'CHALLENGE_PAGE' });
    expect(site.hits('/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/')).toBe(0);
  });

  it('refuses a site URL that is not http(s)', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const report = await probe(site, { siteUrl: 'ftp://www.ridgeline-motors.test/' });
    expect(unsupported(report)).toMatchObject({ code: 'INVALID_SITE_URL' });
    expect(site.requests).toEqual([]);
  });

  it('stops when cancelled', async () => {
    const site = await serve('ridgeline-motors', HOST);
    const controller = new AbortController();
    controller.abort();
    const report = await probe(site, { signal: controller.signal });
    expect(unsupported(report)).toMatchObject({ code: 'FETCH_FAILED', reason: expect.stringContaining('cancelled') });
    expect(site.requests).toEqual([]);
  });
});

describe('probe: sites the website_structured adapter cannot read', () => {
  it('lakeside-auto: vehicle pages in the sitemap without structured data is NO_STRUCTURED_DATA, with a website_html hint', async () => {
    const site = await serve('lakeside-auto', 'www.lakeside-auto.test');
    const report = await probe(site);
    expect(report.robots).toMatchObject({ status: 'ALLOWS', sitemaps: [`${site.origin}/sitemap.xml`] });
    expect(report.vdpCount).toBe(9);
    expect(report.jsonLd).toBe(false);
    expect(report.samples.map((s) => s.structuredData)).toEqual(['NONE', 'NONE', 'NONE']);
    const out = unsupported(report);
    expect(out.code).toBe('NO_STRUCTURED_DATA');
    expect(out.reason).toContain('none of the 3 sampled vehicle pages');
    expect(out.hints.map((h) => h.kind)).toEqual(['website_html']);
  });

  it('summit-cars: a script shell that calls its own inventory endpoint is JS_RENDERED, with a website_json hint naming it', async () => {
    const site = await serve('summit-cars', 'www.summit-cars.test');
    const report = await probe(site);
    expect(report.home).toMatchObject({ scriptShell: true, canvas: false, endpoints: ['/api/inventory'] });
    const out = unsupported(report);
    expect(out.code).toBe('JS_RENDERED');
    expect(out.reason).toContain('/api/inventory');
    expect(out.hints).toEqual([{ kind: 'website_json', detail: expect.stringContaining('/api/inventory') }]);
    // The probe names the endpoint; it never reads it or guesses a config for it.
    expect(site.hits('/api/inventory')).toBe(0);
    expect(out).not.toHaveProperty('config');
  });

  it('unsupported/canvas-only: drawn by script with no endpoint is JS_ONLY_NO_ENDPOINT', async () => {
    const site = await serve('unsupported/canvas-only', 'www.granite-peak-autos.test');
    const report = await probe(site);
    expect(report.home).toMatchObject({ scriptShell: true, canvas: true, endpoints: [] });
    const out = unsupported(report);
    expect(out.code).toBe('JS_ONLY_NO_ENDPOINT');
    expect(out.reason).toMatch(/canvas/);
    expect(out.hints).toEqual([]);
    expect(site.hits('/static/showroom.bundle.js')).toBe(0);
  });

  it('unsupported/robots-blocked: robots.txt disallowing the site is ROBOTS_DISALLOWED, and only robots.txt is requested', async () => {
    const site = await serve('unsupported/robots-blocked', 'www.harbor-point-motors.test');
    const report = await probe(site);
    expect(report.robots.status).toBe('DISALLOWS_SITE');
    const out = unsupported(report);
    expect(out.code).toBe('ROBOTS_DISALLOWED');
    expect(out.reason).toContain('robots.txt');
    expect(out.hints).toEqual([]);
    expect(new Set(site.requests)).toEqual(new Set(['/robots.txt']));
    expect(report.vdpCount).toBe(0);
  });

  it('unsupported/challenge: a bot-challenge home page is CHALLENGE_PAGE, and the probe stops there', async () => {
    const site = await serve('unsupported/challenge', 'www.cedar-valley-cars.test');
    const report = await probe(site);
    const out = unsupported(report);
    expect(out.code).toBe('CHALLENGE_PAGE');
    expect(out.reason).toMatch(/challenge/i);
    expect(out.hints).toEqual([]);
    expect(site.requests.filter((r) => r !== '/robots.txt')).toEqual(['/']);
  });
});
