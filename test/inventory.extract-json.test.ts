import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createJsonSource, WebsiteJsonSourceConfigSchema } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { runInventorySource, type RunOptions } from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { MAX_SNIPPET_LENGTH } from '../src/cloud/inventory/normalize/index.js';
import { VEHICLE_FIELDS, type ExtractedVehicle, type ExtractionResult, type InventorySource } from '../src/cloud/inventory/model.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The website_json adapter against a synthetic dealership site whose pages are rendered by JavaScript
 * (test/fixtures/dealer-sites/summit-cars, original content): the page is an empty shell, and its own script reads
 * the public inventory endpoint /api/inventory?offset=&limit=, which the adapter reads instead. The site listens on
 * 127.0.0.1, port 0, reached as www.summit-cars.test through the stub resolver and the real safe fetcher.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/summit-cars');
const HOST = 'www.summit-cars.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-11T09:00:00.000Z');
const PAGE1 = '/api/inventory?offset=0&limit=5';
const PAGE2 = '/api/inventory?offset=5&limit=5';

/** The staff-written config for Summit: offset pagination of 5, the item fields by dot path. */
const CONFIG = {
  endpoint: { url: '/api/inventory?offset={offset}&limit={limit}' },
  pagination: { type: 'offset', limit: 5, maxPages: 10 },
  itemsPath: 'data.vehicles',
  totalPath: 'meta.total',
  fields: {
    vin: 'vin',
    stockNumber: 'stockNo',
    year: 'year',
    make: 'make',
    model: 'model',
    trim: 'trim',
    condition: 'condition',
    mileage: 'odometer',
    priceCents: 'pricing.price',
    features: 'features',
    description: 'description',
    exteriorColor: 'colors.exterior',
    interiorColor: 'colors.interior',
    availability: 'status',
  },
  currencyPath: 'pricing.currency',
  photos: { path: 'media.photos', urlPath: 'src', orderPath: 'order' },
  sourceUrlPath: 'link',
};

const ALL_KEYS = [
  'JF2GTAECXK8S20010',
  '5YJ3E1EA9LF8S2002',
  '1FMCU9GD9JUS20030',
  'WBA8E1C50GK8S2004',
  'stock:SC2005',
  'url:/vehicles/2020-chevrolet-malibu-lt',
  '3VWC57BU0KM2S2008',
  '19XFC2F60HE0S2009',
];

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
  errors: { code: string; url: string }[];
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
  options: { config?: unknown; signal?: AbortSignal; heartbeat?: () => Promise<void> } = {},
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
    source: { sourceId: 'src-summit', tenantId: 'tenant-1', dealershipId: 'dealer-1', kind: 'website_json', baseUrl: `${site.origin}/` },
    config: options.config ?? CONFIG,
    runId: 'run-1',
  };
  if (options.signal) run.signal = options.signal;
  if (options.heartbeat) run.heartbeat = options.heartbeat;
  return runInventorySource(createJsonSource() as InventorySource<unknown>, run);
}

const keyOf = (v: ExtractedVehicle) => v.sourceKey;
const json = (doc: unknown) => [JSON.stringify(doc), 'application/json'] as const;
/** A small endpoint document in the fixture's shape. */
const item = (vin: string, stock: string) => ({ vin, stockNo: stock, make: 'Ford', model: 'Focus', pricing: { price: 9000 } });

describe('website_json adapter on the summit-cars fixture', () => {
  it('extracts every vehicle exactly as expected.json, field by field with provenance and locators', async () => {
    const site = await dealerSite();
    const want = expected(site);
    let beats = 0;
    const result = await extract(site, { heartbeat: async () => void beats++ });

    expect(result.unsupportedReason).toBeUndefined();
    expect(result.complete).toBe(want.complete);
    expect(result.pagesFetched).toBe(want.pagesFetched);
    expect(beats).toBe(result.pagesFetched);
    expect(result.errors).toEqual(want.errors.map((e) => ({ ...e, detail: expect.stringMatching(/^item 4 on .* has no valid VIN, stock number or vehicle page/) })));
    expect(result.vehicles.map(keyOf)).toEqual(want.vehicles.map((v) => v.sourceKey));
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS);

    for (const [i, exp] of want.vehicles.entries()) {
      const got = result.vehicles[i]!;
      const pageUrl = site.origin + exp.page;
      expect(Object.keys(exp.fields).sort(), `${exp.sourceKey}: expected.json lists every field`).toEqual([...VEHICLE_FIELDS].sort());
      for (const name of VEHICLE_FIELDS) {
        const field = got.vehicle[name];
        const e = exp.fields[name]!;
        expect(
          { value: field.value, provenance: field.provenance, locator: field.evidence?.locator, rule: field.evidence?.rule },
          `${exp.sourceKey} ${name}`,
        ).toEqual({ value: e.value, provenance: e.provenance, locator: e.locator, rule: e.rule });
        expect(field.evidence?.url, `${exp.sourceKey} ${name} evidence url`).toBe(pageUrl);
        expect((field.evidence?.snippet ?? '').length, `${exp.sourceKey} ${name} snippet`).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
      }
      expect(got.evidence.urls).toEqual([pageUrl]);
      expect(got.evidence.pageSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    // The page shell is never read: only the endpoint, two pages, the second short and reaching meta.total.
    expect(site.requests.filter((r) => r !== '/robots.txt')).toEqual([PAGE1, PAGE2]);
  });

  it('stops at the pagination limit with PAGE_LIMIT when more items may follow', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: { ...CONFIG, pagination: { type: 'offset', limit: 5, maxPages: 1 } } });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 5));
    expect(result.errors).toEqual([{ code: 'PAGE_LIMIT', url: site.origin + PAGE2, detail: expect.stringMatching(/pagination\.maxPages 1/) }]);
    expect(site.hits('/api/inventory')).toBe(1);
  });

  it('stops at the run page budget (maxPages) with PAGE_LIMIT', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: { ...CONFIG, maxPages: 1 } });
    expect(result.complete).toBe(false);
    expect(result.pagesFetched).toBe(1);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 5));
    expect(result.errors).toEqual([{ code: 'PAGE_LIMIT', url: site.origin + PAGE2, detail: expect.stringMatching(/maxPages 1/) }]);
  });

  it('keeps the first page when a later one answers 500, and marks the run incomplete', async () => {
    const site = await dealerSite();
    site.fail(PAGE2, 500);
    let beats = 0;
    const result = await extract(site, { heartbeat: async () => void beats++ });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 5));
    expect(result.errors).toEqual([{ code: 'HTTP_STATUS', url: site.origin + PAGE2, detail: expect.stringMatching(/^HTTP_ERROR: .*500/) }]);
    expect(site.hits(PAGE2)).toBe(3); // the fetcher's two retries
    expect(beats).toBe(2);
  });

  it('records a timeout as FETCH_FAILED', async () => {
    const site = await dealerSite();
    site.timeout(PAGE2);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + PAGE2, detail: expect.stringMatching(/^TIMEOUT: /) }]);
    expect(result.vehicles).toHaveLength(5);
  });

  it('stops at a bot challenge and never retries it', async () => {
    const site = await dealerSite();
    site.challenge(PAGE1);
    const result = await extract(site);
    expect(result).toMatchObject({ complete: false, vehicles: [] });
    expect(result.errors).toEqual([{ code: 'CHALLENGE_PAGE', url: site.origin + PAGE1, detail: expect.stringMatching(/^BLOCKED_BY_SITE: /) }]);
    expect(site.hits('/api/inventory')).toBe(1);
  });

  it('never reads an endpoint robots.txt disallows', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nDisallow: /api/\n');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'NOT_ALLOWED_BY_ROBOTS', url: site.origin + PAGE1, detail: expect.stringMatching(/^ROBOTS_DISALLOWED: /) }]);
    expect(site.hits('/api/inventory')).toBe(0);
  });

  it('reports a body that is not JSON, or JSON of the wrong shape, as PARSE_FAILED', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, '{"meta": {"total": 9}, "data": {"vehicles": [', 'application/json');
    let result = await extract(site);
    expect(result).toMatchObject({ complete: false, vehicles: [], pagesFetched: 1 });
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/not JSON/) }]);

    site.replacePage(PAGE1, ...json({ meta: { total: 9 }, data: { vehicles: { a1: {} } } }));
    result = await extract(site);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/data\.vehicles is not a list/) }]);
  });

  it('refuses an endpoint that answers HTML instead of JSON', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, '<!DOCTYPE html><html><body>Inventory</body></html>');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^BAD_CONTENT_TYPE: /) }]);
  });

  it('marks the run incomplete when the endpoint ends before the total it announced', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE2, ...json({ meta: { total: 9 }, data: { vehicles: [] } }));
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 5));
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE2, detail: expect.stringMatching(/5 of the 9 items/) }]);
  });

  it('reports NO_ITEMS, not a complete empty run, when the first endpoint page lists nothing', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, ...json({ meta: { total: 0 }, data: { vehicles: [] } }));
    let result = await extract(site);
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false, pagesFetched: 1 });
    expect(result.unsupportedReason).toMatch(/^NO_ITEMS: the endpoint page .*offset=0&limit=5 lists no items at data\.vehicles/);
    expect(site.requests.filter((r) => r.startsWith('/api/'))).toEqual([PAGE1]);

    // A body that is the list itself.
    site.replacePage('/api/stock.json', ...json([]));
    result = await extract(site, { config: { endpoint: { url: '/api/stock.json' }, fields: { vin: 'vin' } } });
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false, pagesFetched: 1 });
    expect(result.unsupportedReason).toMatch(/^NO_ITEMS: the endpoint page .*\/api\/stock\.json lists no items in the body/);
  });

  it('pages by page number until a short page', async () => {
    const site = await dealerSite();
    site.replacePage('/api/stock?page=1', ...json({ results: [item('JF2GTAECXK8S20010', 'P1'), item('5YJ3E1EA9LF8S2002', 'P2')] }));
    site.replacePage('/api/stock?page=2', ...json({ results: [item('1FMCU9GD9JUS20030', 'P3')] }));
    const config = { endpoint: { url: '/api/stock?page={page}' }, pagination: { type: 'page', pageSize: 2 }, itemsPath: 'results', fields: { vin: 'vin', stockNumber: 'stockNo', make: 'make', priceCents: 'pricing.price' } };
    const result = await extract(site, { config });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['JF2GTAECXK8S20010', '5YJ3E1EA9LF8S2002', '1FMCU9GD9JUS20030']);
    expect(result.vehicles[2]!.vehicle.priceCents).toMatchObject({ value: 900000, evidence: { url: `${site.origin}/api/stock?page=2`, locator: 'results[0].pricing.price' } });
    expect(site.requests.filter((r) => r.startsWith('/api/'))).toEqual(['/api/stock?page=1', '/api/stock?page=2']);
  });

  it('pages by page number until an empty page, and reads a body that is the list itself', async () => {
    const site = await dealerSite();
    site.replacePage('/api/stock?page=1', ...json([item('JF2GTAECXK8S20010', 'P1')]));
    site.replacePage('/api/stock?page=2', ...json([]));
    const config = { endpoint: { url: '/api/stock?page={page}' }, pagination: { type: 'page' }, fields: { vin: 'vin' } };
    const result = await extract(site, { config });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['JF2GTAECXK8S20010']);
    expect(result.vehicles[0]!.vehicle.vin.evidence?.locator).toBe('[0].vin');
    expect(result.pagesFetched).toBe(2);
  });

  it('follows a cursor until it is null, and refuses a cursor that repeats', async () => {
    const site = await dealerSite();
    const config = { endpoint: { url: '/api/feed?after={cursor}' }, pagination: { type: 'cursor', nextPath: 'paging.next' }, itemsPath: 'items', fields: { vin: 'vin', stockNumber: 'stockNo' } };
    site.replacePage('/api/feed?after=', ...json({ items: [item('JF2GTAECXK8S20010', 'C1')], paging: { next: 'abc 1' } }));
    site.replacePage('/api/feed?after=abc%201', ...json({ items: [item('5YJ3E1EA9LF8S2002', 'C2')], paging: { next: null } }));
    let result = await extract(site, { config });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['JF2GTAECXK8S20010', '5YJ3E1EA9LF8S2002']);
    expect(site.requests.filter((r) => r.startsWith('/api/'))).toEqual(['/api/feed?after=', '/api/feed?after=abc%201']);

    site.replacePage('/api/feed?after=abc%201', ...json({ items: [item('5YJ3E1EA9LF8S2002', 'C2')], paging: { next: 'abc 1' } }));
    result = await extract(site, { config });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(['JF2GTAECXK8S20010', '5YJ3E1EA9LF8S2002']);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: `${site.origin}/api/feed?after=abc%201`, detail: expect.stringMatching(/cursor .* repeats/) }]);
  });

  it('reads a record listed on two pages once', async () => {
    const site = await dealerSite();
    site.replacePage('/api/stock?page=1', ...json([item('JF2GTAECXK8S20010', 'P1'), item('5YJ3E1EA9LF8S2002', 'P2')]));
    site.replacePage('/api/stock?page=2', ...json([item('5YJ3E1EA9LF8S2002', 'P2')]));
    const config = { endpoint: { url: '/api/stock?page={page}' }, pagination: { type: 'page', pageSize: 2 }, fields: { vin: 'vin' } };
    const result = await extract(site, { config });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['JF2GTAECXK8S20010', '5YJ3E1EA9LF8S2002']);
  });

  it('keeps two different records that share a stock number, for sync to flag, and still reads a repeat once', async () => {
    const site = await dealerSite();
    const focus = { stockNo: 'S-100', make: 'Ford', model: 'Focus', pricing: { price: 9000 } };
    const civic = { stockNo: 'S-100', make: 'Honda', model: 'Civic', pricing: { price: 12000 } };
    site.replacePage('/api/stock?page=1', ...json([focus, civic]));
    site.replacePage('/api/stock?page=2', ...json([civic]));
    const config = { endpoint: { url: '/api/stock?page={page}' }, pagination: { type: 'page', pageSize: 2 }, fields: { stockNumber: 'stockNo', make: 'make', model: 'model', priceCents: 'pricing.price' } };
    const result = await extract(site, { config });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['stock:S-100', 'stock:S-100']);
    expect(result.vehicles.map((v) => v.vehicle.model.value)).toEqual(['Focus', 'Civic']);
  });

  it('stops when the run is cancelled', async () => {
    const site = await dealerSite();
    const abort = new AbortController();
    const result = await extract(site, { signal: abort.signal, heartbeat: async () => abort.abort() });
    expect(result.complete).toBe(false);
    expect(result.vehicles).toHaveLength(5);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + PAGE2, detail: expect.stringMatching(/^run cancelled/) }]);
    expect(site.hits(PAGE2)).toBe(0);
  });

  it.each([
    ['offset pagination without {offset}', { ...CONFIG, endpoint: { url: '/api/inventory?limit={limit}' } }, /endpoint\.url/],
    ['page pagination without {page}', { ...CONFIG, pagination: { type: 'page' } }, /endpoint\.url/],
    ['cursor pagination without {cursor}', { ...CONFIG, pagination: { type: 'cursor', nextPath: 'next' } }, /endpoint\.url/],
    ['{limit} with no page size', { ...CONFIG, endpoint: { url: '/api/inventory?page={page}&limit={limit}' }, pagination: { type: 'page' } }, /endpoint\.url/],
    ['an unknown placeholder', { ...CONFIG, endpoint: { url: '/api/inventory?offset={offset}&limit={limit}&make={make}' } }, /endpoint\.url/],
    ['an endpoint on another host', { ...CONFIG, endpoint: { url: 'https://api.elsewhere.test/inventory?offset={offset}' } }, /endpoint\.url/],
    ['a malformed dot path', { ...CONFIG, fields: { vin: 'specs..vin' } }, /fields\.vin/],
    ['an unknown field name', { ...CONFIG, fields: { colour: 'colors.exterior' } }, /fields/],
    ['an unknown key', { ...CONFIG, guess: true }, /guess|Unrecognized/],
  ])('refuses an invalid config before fetching anything: %s', async (_name, config, problem) => {
    expect(createJsonSource().validateConfig(config)).toMatchObject({ ok: false, problem: expect.stringMatching(problem) });
    const site = await dealerSite();
    const result = await extract(site, { config });
    expect(result).toMatchObject({ vehicles: [], errors: [], pagesFetched: 0, complete: false, unsupportedReason: expect.stringMatching(/^INVALID_CONFIG: /) });
    expect(site.requests).toEqual([]);
  });

  it('fills in defaults for a minimal config', () => {
    expect(WebsiteJsonSourceConfigSchema.parse({ endpoint: { url: '/api/cars.json' } })).toMatchObject({
      maxPages: 200,
      minDelayMs: 1000,
      endpoint: { url: '/api/cars.json' },
      pagination: { type: 'none' },
      fields: {},
    });
    expect(WebsiteJsonSourceConfigSchema.parse({ endpoint: { url: '/api/cars?p={page}' }, pagination: { type: 'page' } }).pagination).toEqual({
      type: 'page',
      firstPage: 1,
      maxPages: 50,
    });
  });
});
