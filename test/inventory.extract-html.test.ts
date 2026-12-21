import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compileSelector, MAX_DEPTH, parseHtml, SelectorError, type HtmlElement } from '../src/cloud/inventory/extract/adapters/html/dom.js';
import { createHtmlSource, WebsiteHtmlSourceConfigSchema } from '../src/cloud/inventory/extract/adapters/html/index.js';
import { REGEX_TIME_LIMIT_MS } from '../src/cloud/inventory/extract/adapters/html/regex.js';
import { runInventorySource, type RunOptions } from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { MAX_SNIPPET_LENGTH } from '../src/cloud/inventory/normalize/index.js';
import { VEHICLE_FIELDS, type ExtractedVehicle, type ExtractionResult, type InventorySource } from '../src/cloud/inventory/model.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The website_html adapter against a synthetic dealership site (test/fixtures/dealer-sites/lakeside-auto, original
 * content): three result pages of cards, vehicle pages with spec tables and no structured data. The site listens on
 * 127.0.0.1, port 0, reached as www.lakeside-auto.test through the stub resolver and the real safe fetcher.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/lakeside-auto');
const HOST = 'www.lakeside-auto.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-11T09:00:00.000Z');

const spec = (label: string) => `.specs tr:has(th:contains(${label})) td`;

/** The staff-written config for Lakeside: result pages by page number, card fields, vehicle-page fields that win. */
const CONFIG = {
  search: { url: '/inventory/?page={page}', firstPage: 1, pagination: { type: 'page', maxPages: 5 } },
  card: {
    selector: '.vehicle-card',
    vdpLink: 'a.vdp-link',
    fields: {
      stockNumber: { selector: '.stock', regex: 'Stock #\\s*(\\S+)' },
      year: { selector: '.title', regex: '^(\\d{4})\\b' },
      priceCents: '.price',
      mileage: '.miles',
    },
  },
  vdp: {
    fields: {
      vin: spec('VIN'),
      stockNumber: spec('Stock'),
      year: spec('Year'),
      make: spec('Make'),
      model: spec('Model'),
      trim: spec('Trim'),
      condition: spec('Condition'),
      mileage: spec('Mileage'),
      exteriorColor: spec('Exterior'),
      interiorColor: spec('Interior'),
      priceCents: '.vdp-price',
      features: { selector: 'ul.features li', all: true },
      description: '.description',
      availability: '.status',
    },
    photos: { selector: '.gallery img', attribute: 'data-src', orderAttribute: 'data-index' },
  },
};

const VDP = {
  civic: '/inventory/used-2018-honda-civic-ex-la1001.html',
  fusion: '/inventory/used-2016-ford-fusion-se-la1002.html',
  corolla: '/inventory/used-2020-toyota-corolla-le-la1003.html',
  silverado: '/inventory/used-2015-chevrolet-silverado-1500-la1004.html',
  elantra: '/inventory/used-2019-hyundai-elantra-sel-la1005.html',
  sportage: '/inventory/used-2021-kia-sportage-lx-la1006.html',
  altima: '/inventory/used-2021-nissan-altima-sv-la1007.html',
};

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
  vehicles: { page: string; listing: string; sourceKey: string; fields: Record<string, ExpectedField> }[];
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
    source: { sourceId: 'src-lakeside', tenantId: 'tenant-1', dealershipId: 'dealer-1', kind: 'website_html', baseUrl: `${site.origin}/` },
    config: options.config ?? CONFIG,
    runId: 'run-1',
  };
  if (options.signal) run.signal = options.signal;
  if (options.heartbeat) run.heartbeat = options.heartbeat;
  return runInventorySource(createHtmlSource() as InventorySource<unknown>, run);
}

const keyOf = (v: ExtractedVehicle) => v.sourceKey;
const urlOf = (v: ExtractedVehicle) => v.vehicle.sourceUrl.value;
const withPagination = (pagination: unknown, url = CONFIG.search.url) => ({ ...CONFIG, search: { ...CONFIG.search, url, pagination } });
const ALL_KEYS = ['2HGFC2F55JH5L1001', '3FA6P0H77GR2L1002', '4T1B11HK3LU8L1003', 'stock:LA1004', 'stock:LA1005', 'KNDPM3ACXM7L10070', '1N4BL4BV3MN3L1007', '1C4PJMCS1EW2L1008', 'JM1BPACL6N1L10090'];

describe('website_html adapter on the lakeside-auto fixture', () => {
  it('extracts every vehicle exactly as expected.json, field by field with provenance and locators', async () => {
    const site = await dealerSite();
    const want = expected(site);
    let beats = 0;
    const result = await extract(site, { heartbeat: async () => void beats++ });

    expect(result.unsupportedReason).toBeUndefined();
    expect(result.complete).toBe(want.complete);
    expect(result.pagesFetched).toBe(want.pagesFetched);
    expect(beats).toBe(result.pagesFetched);
    expect(result.errors).toEqual(want.errors.map((e) => ({ ...e, detail: expect.stringMatching(/^result card 3 on .* has no valid VIN, stock number or vehicle page/) })));
    expect(result.vehicles.map(keyOf)).toEqual(want.vehicles.map((v) => v.sourceKey));

    for (const [i, exp] of want.vehicles.entries()) {
      const got = result.vehicles[i]!;
      const vdpUrl = site.origin + exp.page;
      const listingUrl = site.origin + exp.listing;
      expect(Object.keys(exp.fields).sort(), `${exp.page}: expected.json lists every field`).toEqual([...VEHICLE_FIELDS].sort());
      for (const name of VEHICLE_FIELDS) {
        const field = got.vehicle[name];
        const e = exp.fields[name]!;
        expect(
          { value: field.value, provenance: field.provenance, locator: field.evidence?.locator, rule: field.evidence?.rule },
          `${exp.page} ${name}`,
        ).toEqual({ value: e.value, provenance: e.provenance, locator: e.locator, rule: e.rule });
        const from = e.locator?.startsWith('card: ') ? listingUrl : vdpUrl;
        expect(field.evidence?.url, `${exp.page} ${name} evidence url`).toBe(from);
        expect((field.evidence?.snippet ?? '').length, `${exp.page} ${name} snippet`).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
      }
      expect(got.vehicle.observedAt).toBe(new Date(Date.parse(got.vehicle.observedAt)).toISOString());
      expect(got.evidence.urls).toEqual([listingUrl, vdpUrl]);
      expect(got.evidence.pageSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    // The result pages, the empty fourth page that ends the pagination, and each vehicle page once.
    expect(site.hits('/inventory/')).toBe(4);
    expect(site.hits(VDP.altima)).toBe(1);
    expect(site.requests.some((r) => r.startsWith('/inventory/?page=5'))).toBe(false);
  });

  it('follows a next-page link instead, and stops at the last page', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: withPagination({ type: 'nextLink', selector: 'nav.pager a.next' }, '/inventory/') });
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS);
    expect(result.pagesFetched).toBe(3 + 9);
    expect(site.requests.filter((r) => r.startsWith('/inventory/') && !r.endsWith('.html'))).toEqual(['/inventory/', '/inventory/?page=2', '/inventory/?page=3']);
  });

  it('reads the cards alone when there is no vehicle-page config', async () => {
    const site = await dealerSite();
    const { vdp: _vdp, ...cardsOnly } = CONFIG;
    const result = await extract(site, { config: cardsOnly });
    expect(result.complete).toBe(true);
    expect(result.pagesFetched).toBe(4);
    expect(result.vehicles.map(keyOf)).toEqual(['LA1001', 'LA1002', 'LA1003', 'LA1004', 'LA1005', 'LA1006', 'LA1007', 'LA1008', 'LA1009'].map((s) => `stock:${s}`));
    const corolla = result.vehicles[2]!.vehicle;
    expect(corolla.mileage).toMatchObject({ value: 29826, provenance: 'inferred', evidence: { url: `${site.origin}/inventory/?page=1`, locator: 'card: .miles' } });
    expect(corolla.year).toMatchObject({ value: 2020, evidence: { locator: 'card: .title', snippet: '2020' } });
    expect(corolla.make.provenance).toBe('missing');
    expect(site.requests.some((r) => r.endsWith('.html'))).toBe(false);
  });

  it('reports NO_CARDS, not a complete empty run, when the card selector matches nothing', async () => {
    const site = await dealerSite();
    const config = { ...CONFIG, card: { ...CONFIG.card, selector: '.srp-card' } };
    let result = await extract(site, { config });
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false, pagesFetched: 1 });
    expect(result.unsupportedReason).toMatch(/^NO_CARDS: no element on the result page .*\/inventory\/\?page=1 matches the card selector "\.srp-card"/);
    expect(site.hits('/inventory/')).toBe(1);

    // Following next-page links, every result page is read before the run says so.
    result = await extract(site, { config: { ...withPagination({ type: 'nextLink', selector: 'nav.pager a.next' }, '/inventory/'), card: config.card } });
    expect(result).toMatchObject({ vehicles: [], errors: [], complete: false, pagesFetched: 3 });
    expect(result.unsupportedReason).toMatch(/^NO_CARDS: no element on the 3 result pages read from .*\/inventory\/ matches the card selector "\.srp-card"/);
  });

  it('stops at the pagination limit with PAGE_LIMIT when more pages may follow', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: withPagination({ type: 'page', maxPages: 2 }) });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 7));
    expect(result.errors).toEqual([
      { code: 'RECORD_INVALID', url: `${site.origin}/inventory/?page=2`, detail: expect.any(String) },
      { code: 'PAGE_LIMIT', url: `${site.origin}/inventory/?page=3`, detail: expect.stringMatching(/pagination\.maxPages 2/) },
    ]);
    expect(site.hits('/inventory/')).toBe(2);
  });

  it('stops at the run page budget (maxPages) with PAGE_LIMIT', async () => {
    const site = await dealerSite();
    const result = await extract(site, { config: { ...CONFIG, maxPages: 6 } });
    expect(result.complete).toBe(false);
    expect(result.pagesFetched).toBe(6);
    // Page 1, its four vehicle pages, page 2; the first card of page 2 is not read.
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 4));
    expect(result.errors).toEqual([{ code: 'PAGE_LIMIT', url: site.origin + VDP.elantra, detail: expect.stringMatching(/maxPages 6/) }]);
    expect(site.hits(VDP.elantra)).toBe(0);
  });

  it('drops a vehicle whose page answers 500 or 404, names the page, and reads the rest', async () => {
    const site = await dealerSite();
    site.fail(VDP.fusion, 500);
    site.remove(VDP.sportage);
    let beats = 0;
    const result = await extract(site, { heartbeat: async () => void beats++ });
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      { code: 'HTTP_STATUS', url: site.origin + VDP.fusion, detail: expect.stringMatching(/^HTTP_ERROR: .*500/) },
      { code: 'HTTP_STATUS', url: site.origin + VDP.sportage, detail: expect.stringMatching(/^HTTP_ERROR: .*404/) },
      { code: 'RECORD_INVALID', url: `${site.origin}/inventory/?page=2`, detail: expect.any(String) },
    ]);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.filter((k) => k !== '3FA6P0H77GR2L1002' && k !== 'KNDPM3ACXM7L10070'));
    expect(site.hits(VDP.fusion)).toBe(3); // the fetcher's two retries, then the adapter moves on
    expect(beats).toBe(result.pagesFetched);
  });

  it('records a failed result page, keeps what it read before, and stops paginating', async () => {
    const site = await dealerSite();
    site.fail('/inventory/?page=2', 500);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 4));
    expect(result.errors).toEqual([{ code: 'HTTP_STATUS', url: `${site.origin}/inventory/?page=2`, detail: expect.stringMatching(/500/) }]);
    expect(site.requests.some((r) => r.startsWith('/inventory/?page=3'))).toBe(false);
  });

  it('records a timeout as FETCH_FAILED for that page and reads the rest', async () => {
    const site = await dealerSite();
    site.timeout(VDP.corolla);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors.filter((e) => e.code !== 'RECORD_INVALID')).toEqual([
      { code: 'FETCH_FAILED', url: site.origin + VDP.corolla, detail: expect.stringMatching(/^TIMEOUT: /) },
    ]);
    expect(result.vehicles).toHaveLength(8);
  });

  it('stops at a bot challenge and never retries or works around it', async () => {
    const site = await dealerSite();
    site.challenge(VDP.corolla);
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'CHALLENGE_PAGE', url: site.origin + VDP.corolla, detail: expect.stringMatching(/^BLOCKED_BY_SITE: /) }]);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 2));
    expect(site.hits(VDP.corolla)).toBe(1);
    expect(site.hits(VDP.silverado)).toBe(0);
    expect(site.hits('/inventory/')).toBe(1);
  });

  it('never reads a page robots.txt disallows', async () => {
    const site = await dealerSite();
    site.setRobots('User-agent: *\nDisallow: /inventory/used-2016-ford\n');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors.filter((e) => e.code !== 'RECORD_INVALID')).toEqual([
      { code: 'NOT_ALLOWED_BY_ROBOTS', url: site.origin + VDP.fusion, detail: expect.stringMatching(/^ROBOTS_DISALLOWED: /) },
    ]);
    expect(site.hits(VDP.fusion)).toBe(0);
    expect(result.vehicles).toHaveLength(8);
  });

  it('does not follow a vehicle link to another host', async () => {
    const site = await dealerSite();
    site.replacePage(
      '/inventory/?page=1',
      '<!DOCTYPE html><html><body><article class="vehicle-card"><a class="vdp-link" href="https://cars.elsewhere.test/v/1">2019 Ford Edge</a><p class="stock">Stock # LA2001</p><p class="price">$19,000</p></article></body></html>',
    );
    const result = await extract(site, { config: withPagination({ type: 'none' }) });
    expect(result.complete).toBe(true);
    expect(result.pagesFetched).toBe(1);
    expect(result.vehicles.map(keyOf)).toEqual(['stock:LA2001']);
    expect(result.vehicles[0]!.vehicle.sourceUrl).toMatchObject({
      value: null,
      provenance: 'missing',
      evidence: { locator: 'card: a.vdp-link@href', snippet: 'https://cars.elsewhere.test/v/1', rule: "not on the source's host" },
    });
    expect(result.vehicles[0]!.vehicle.priceCents.value).toBe(1900000);
  });

  it('gives up on a field regex that runs past its time limit: the field is missing and the run says so once', async () => {
    const site = await dealerSite();
    // ^(a+)+$ backtracks on "aa…a!" for a time that doubles with each a: without the limit these two cards held the run
    // for 108 s (the test's own timeout cannot stop a regex, which runs without yielding).
    const slow = `${'a'.repeat(30)}!`;
    const card = (stock: string) => `<article class="vehicle-card"><h2 class="title">${slow}</h2><p class="stock">Stock # ${stock}</p></article>`;
    site.replacePage('/inventory/?page=1', `<!DOCTYPE html><html><body>${card('LA3001')}${card('LA3002')}</body></html>`);
    const { vdp: _vdp, ...base } = withPagination({ type: 'none' });
    const { vdpLink: _vdpLink, ...cardOnly } = base.card;
    const config = { ...base, card: { ...cardOnly, fields: { ...cardOnly.fields, year: { selector: '.title', regex: '^(a+)+$' } } } };

    const started = performance.now();
    const result = await extract(site, { config });
    expect(performance.now() - started).toBeLessThan(2_000);

    expect(result.vehicles.map(keyOf)).toEqual(['stock:LA3001', 'stock:LA3002']);
    const [first, second] = result.vehicles.map((v) => v.vehicle.year);
    expect(first).toMatchObject({
      value: null,
      provenance: 'missing',
      evidence: { locator: 'card: .title', snippet: slow, rule: `regex ^(a+)+$ ran longer than ${REGEX_TIME_LIMIT_MS} ms; not used` },
    });
    // Run once past the limit, the pattern is not run again: a slow pattern costs a run its time limit once.
    expect(second!.evidence?.rule).toBe(`regex ^(a+)+$ ran longer than ${REGEX_TIME_LIMIT_MS} ms earlier in this run; not used`);
    // A config problem, not a record problem: the run is incomplete, so sync takes no vehicle as gone from it.
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([
      {
        code: 'PARSE_FAILED',
        url: `${site.origin}/inventory/?page=1`,
        detail: `card.fields.year: regex ^(a+)+$ ran longer than ${REGEX_TIME_LIMIT_MS} ms on a value on this page and is not used for the rest of the run`,
      },
    ]);
  }, 60_000);

  it('stops when the run is cancelled', async () => {
    const site = await dealerSite();
    const abort = new AbortController();
    let beats = 0;
    // Beats 1-3: result page 1, then the Civic and Fusion pages.
    const result = await extract(site, {
      signal: abort.signal,
      heartbeat: async () => {
        if (++beats === 3) abort.abort();
      },
    });
    expect(result.complete).toBe(false);
    expect(result.vehicles.map(keyOf)).toEqual(ALL_KEYS.slice(0, 2));
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + VDP.corolla, detail: expect.stringMatching(/^run cancelled/) }]);
    expect(site.hits(VDP.corolla)).toBe(0);
  });

  it.each([
    ['an unparseable selector', { ...CONFIG, card: { ...CONFIG.card, selector: 'div[' } }, /card\.selector/],
    ['page pagination without {page}', withPagination({ type: 'page' }, '/inventory/'), /search\.url/],
    ['a placeholder other than {page}', withPagination({ type: 'none' }, '/inventory/?make={make}'), /search\.url/],
    ['a search URL on another host', withPagination({ type: 'none' }, 'https://elsewhere.test/inventory/'), /search\.url/],
    ['a regex that does not compile', { ...CONFIG, card: { ...CONFIG.card, fields: { year: { selector: '.title', regex: '(' } } } }, /card\.fields\.year/],
    ['an unknown field name', { ...CONFIG, card: { ...CONFIG.card, fields: { colour: '.c' } } }, /card\.fields/],
    ['vehicle-page fields without a vehicle link', { ...CONFIG, card: { selector: '.vehicle-card', fields: {} } }, /vdp/],
    ['an unknown key', { ...CONFIG, guess: true }, /guess|Unrecognized/],
  ])('refuses an invalid config before fetching anything: %s', async (_name, config, problem) => {
    expect(createHtmlSource().validateConfig(config)).toMatchObject({ ok: false, problem: expect.stringMatching(problem) });
    const site = await dealerSite();
    const result = await extract(site, { config });
    expect(result).toMatchObject({ vehicles: [], errors: [], pagesFetched: 0, complete: false, unsupportedReason: expect.stringMatching(/^INVALID_CONFIG: /) });
    expect(site.requests).toEqual([]);
  });

  it('fills in defaults for a minimal config', () => {
    const parsed = WebsiteHtmlSourceConfigSchema.parse({ search: { url: '/cars/' }, card: { selector: '.car', vdpLink: 'a' } });
    expect(parsed).toMatchObject({
      maxPages: 200,
      minDelayMs: 1000,
      search: { url: '/cars/', firstPage: 1, pagination: { type: 'none' } },
      card: { selector: '.car', vdpLink: { selector: 'a', attribute: 'href' }, fields: {} },
    });
  });
});

/*
 * The HTML reader the adapter and the probe use (adapters/html/dom.ts): an in-repo parser and CSS selector engine, so
 * the cloud reads dealership pages with no third-party package (a dependency the program's shared install lacked broke
 * the integration typecheck once). The cases pin the selector set staff may write and the lenient parsing of markup.
 */
describe('the HTML reader (adapters/html/dom)', () => {
  const texts = (root: HtmlElement, selector: string) => root.querySelectorAll(selector).map((el) => el.textContent.trim());

  it('imports nothing outside the repo but zod and node builtins', () => {
    const roots = ['src/cloud/inventory/extract/adapters', 'src/cloud/inventory/extract/probe'];
    const files = roots.flatMap((dir) =>
      readdirSync(path.resolve(dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join(dir, f)),
    );
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) {
      const source = readFileSync(path.resolve(file), 'utf8');
      for (const m of source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!;
        expect([file, spec, spec.startsWith('.') || spec.startsWith('node:') || spec === 'zod']).toEqual([file, spec, true]);
      }
    }
  });

  it('reads attributes in every quoting style, the first of a repeated name, entities decoded', () => {
    const root = parseHtml(`<A HREF='/x?a=1&amp;b=2' data-n=3 hidden title="say &quot;hi&quot;" title="second" class = "a  b">t</A>`);
    const a = root.querySelector('a')!;
    expect(a.tagName).toBe('a');
    expect(a.getAttribute('href')).toBe('/x?a=1&b=2');
    expect(a.getAttribute('data-n')).toBe('3');
    expect(a.getAttribute('hidden')).toBe('');
    expect(a.getAttribute('title')).toBe('say "hi"');
    expect(a.getAttribute('class')).toBe('a  b');
    expect(a.getAttribute('missing')).toBeUndefined();
    expect(root.querySelector('.a.b[hidden]')).toBe(a);
  });

  it('gives the source markup as innerHTML and decoded text without comments', () => {
    const root = parseHtml('<div class="d"><p>One &amp; <b>two</b></p><!-- <p>hidden</p> --><p>3&#8239;000&nbsp;km</p></div>');
    const div = root.querySelector('.d')!;
    expect(div.innerHTML).toBe('<p>One &amp; <b>two</b></p><!-- <p>hidden</p> --><p>3&#8239;000&nbsp;km</p>');
    // Entities decode as everywhere else in inventory (normalize decodeEntities): &nbsp; is a plain space.
    expect(texts(root, 'p')).toEqual(['One & two', '3 000 km']);
    expect(div.textContent).toBe('One & two3 000 km');
  });

  it('keeps script, style, noscript, template and textarea text as text, never as elements', () => {
    const root = parseHtml(
      '<script>if (a < b) { s = "<div class=x></div>"; }</script><STYLE>.x>p{}</STYLE><noscript><img src="/n.jpg"></noscript>' +
        '<template><div class="x">t</div></template><textarea><p>&lt;q&gt;</p></textarea><div class="x">real</div>',
    );
    expect(texts(root, '.x')).toEqual(['real']);
    expect(root.querySelectorAll('img')).toEqual([]);
    expect(root.querySelector('script')!.innerHTML).toBe('if (a < b) { s = "<div class=x></div>"; }');
    expect(root.querySelector('script')!.textContent).toBe('if (a < b) { s = "<div class=x></div>"; }');
    expect(root.querySelector('textarea')!.textContent).toBe('<p><q></p>');
  });

  it('closes elements HTML closes implicitly: li, p, dt/dd, tr, td/th, option, nested a and headings', () => {
    const root = parseHtml(
      '<ul><li>One<li>Two</ul><p>a<p>b<div class="after">c</div>' +
        '<table class="t"><tr><th>Year<td>2018<tr><th>Make<td>Honda</table>' +
        '<dl><dt>K<dd>V<dt>K2<dd>V2</dl><select><option>1<option>2</select><a href="/1">x<a href="/2">y</a><h2>h<h3>i</h3>',
    );
    expect(texts(root, 'li')).toEqual(['One', 'Two']);
    expect(texts(root, 'p')).toEqual(['a', 'b']);
    expect(root.querySelector('p .after')).toBeNull();
    expect(texts(root, '.t tr')).toEqual(['Year2018', 'MakeHonda']);
    expect(texts(root, '.t tr > td')).toEqual(['2018', 'Honda']);
    expect(texts(root, 'dd')).toEqual(['V', 'V2']);
    expect(texts(root, 'option')).toEqual(['1', '2']);
    expect(texts(root, 'a')).toEqual(['x', 'y']);
    expect(root.querySelector('h2 h3')).toBeNull();
  });

  it('ignores a stray end tag and never closes across a table cell', () => {
    const root = parseHtml('<div class="o"><table><tr><td><span>in</div>still</span></td></tr></table><p>after</p></div></span><i>tail</i>');
    expect(texts(root, '.o td')).toEqual(['instill']);
    expect(texts(root, '.o > p')).toEqual(['after']);
    expect(root.querySelector('.o i')).toBeNull();
    expect(texts(root, 'i')).toEqual(['tail']);
  });

  it('treats void and self-closed elements as empty', () => {
    const root = parseHtml('<div><img src="/a.jpg"><br><p>t</p><svg><path d="M0"/><circle r="1"/></svg></div>');
    expect(root.querySelector('img p')).toBeNull();
    expect(root.querySelector('img + br + p')!.textContent).toBe('t');
    expect(root.querySelectorAll('svg > *').map((el) => el.tagName)).toEqual(['path', 'circle']);
  });

  it('reads broken markup as browsers do: a lone < is text, an unterminated comment or tag runs to the end and is dropped', () => {
    expect(parseHtml('<p>a < b and 1<2</p>').querySelector('p')!.textContent).toBe('a < b and 1<2');
    expect(texts(parseHtml('<p>x</p><!-- never closed <p>y</p>'), 'p')).toEqual(['x']);
    const cut = parseHtml('<p>x</p><div class="a');
    expect([cut.querySelectorAll('p').length, cut.querySelectorAll('div').length]).toEqual([1, 0]);
    expect(parseHtml('<a href="/x>text</a>').querySelector('a')).toBeNull();
  });

  it('keeps what the page wrote where a browser repairs it: no tbody added, no foster parenting, no adoption agency', () => {
    // As documented in dom.ts: a selector copied from developer tools as "table > tbody > tr" reads "table tr" here.
    const table = parseHtml('<table class="t"><div class="misplaced">x</div><tr><td>1</td></tr></table>');
    expect(table.querySelector('.t tbody')).toBeNull();
    expect(texts(table, '.t > tr')).toEqual(['1']);
    expect(texts(table, '.t > .misplaced')).toEqual(['x']);
    // </b> closes the i inside it too, so y is in neither (a browser opens a second i for it), and </i> is ignored.
    const misnested = parseHtml('<p><b><i>x</b>y</i>z</p>');
    expect(texts(misnested, 'i')).toEqual(['x']);
    expect(texts(misnested, 'b > i')).toEqual(['x']);
    expect(texts(misnested, 'p')).toEqual(['xyz']);
  });

  it('survives deep nesting and large pages without recursion', () => {
    const deep = parseHtml(`${'<div>'.repeat(20_000)}<b>end</b>`);
    expect(deep.querySelectorAll('div').length).toBe(20_000);
    expect(deep.querySelector('div')!.textContent).toBe('end');
    expect(deep.querySelector('div > div > b')!.textContent).toBe('end');
    const cards = Array.from({ length: 5_000 }, (_, i) => `<article class="card"><p class="price">$${i}</p></article>`).join('');
    const big = parseHtml(`<section class="results">${cards}</section>`);
    expect(big.querySelectorAll('.results .card > .price').length).toBe(5_000);
  });

  it('nests at most MAX_DEPTH (512) levels, as Chrome does, so unclosed elements read in linear time', () => {
    const depthOf = (el: HtmlElement) => {
      let depth = 0;
      for (let at: HtmlElement | null = el; at !== null && at.tagName !== '#document'; at = at.parent) depth++;
      return depth;
    };
    expect(MAX_DEPTH).toBe(512);
    const deep = parseHtml(`${'<div>'.repeat(20_000)}<b>end</b><img src="/x.jpg">`);
    expect(depthOf(deep.querySelector('b')!)).toBe(MAX_DEPTH);
    expect(depthOf(deep.querySelector('img')!)).toBe(MAX_DEPTH);
    expect(Math.max(...deep.querySelectorAll('div').map(depthOf))).toBe(MAX_DEPTH);
    // An element past the limit opens beside the deepest open one, so no element is lost.
    expect(deep.querySelectorAll('div').length).toBe(20_000);
    // Each start tag looks at no more than MAX_DEPTH open elements: these 300,000 unclosed ones took 0.85 s to read on a
    // development machine, where walking every open element took 6 s for 40,000 nested divs and grew with the square.
    const started = performance.now();
    const wide = parseHtml(`${'<div>'.repeat(100_000)}${'<span>'.repeat(100_000)}${'<li>x'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(['div', 'span', 'li'].map((tag) => wide.querySelectorAll(tag).length)).toEqual([100_000, 100_000, 100_000]);
  }, 30_000);

  it.each([
    ['div', ['d1', 'd2', 'd3']],
    ['*.k', ['p1', 'd3']],
    ['#d2', ['d2']],
    ['div.k', ['d3']],
    ['[data-x]', ['d1', 'd2']],
    ['[data-x=one]', ['d1']],
    ['[data-x="two words"]', ['d2']],
    ['[data-x~=words]', ['d2']],
    ['[lang|=en]', ['p1', 'p2']],
    ['[href^="/inv"]', ['a1']],
    ['[href$=".html"]', ['a1']],
    ['[href*=ventory]', ['a1']],
    ['[data-x=ONE i]', ['d1']],
    ['[data-x=ONE]', []],
    ['#d1 p', ['p1', 'p3']],
    ['#d1 span', ['p2', 's1']],
    ['#d1 > p', ['p1', 'p3']],
    ['#p1 + span', ['s1']],
    ['#p1 ~ *', ['s1', 'p3', 'a1']],
    ['#d1 > :first-child', ['p1']],
    ['#d1 > :last-child', ['a1']],
    ['#d1 > p:last-of-type', ['p3']],
    ['#d1 > :nth-child(2n+1)', ['p1', 'p3']],
    ['#d1 > :nth-child(odd)', ['p1', 'p3']],
    ['#d1 > :nth-child(even)', ['s1', 'a1']],
    ['#d1 > :nth-child(-n+2)', ['p1', 's1']],
    ['#d1 > :nth-last-child(1)', ['a1']],
    ['#d1 > p:nth-of-type(2)', ['p3']],
    ['#d1 > :not(p)', ['s1', 'a1']],
    ['#d1 > :is(span, a)', ['s1', 'a1']],
    ['div:has(> span)', ['d1']],
    ['div:has(.k)', ['d1']],
    ['p:has(+ a)', ['p3']],
    ['p:contains(Stock #)', ['p3']],
    ['p:contains("Stock #")', ['p3']],
    ['div:has(p:contains(Stock)) > a', ['a1']],
    ['span:only-child', ['p2']],
    ['b:empty', ['b1']],
    ['.md\\:flex', ['d3']],
    ['a, #d3, p.k', ['p1', 'a1', 'd3']],
  ])('selects %s', (selector, ids) => {
    const root = parseHtml(
      '<div id="d1" data-x="one"><p id="p1" class="k" lang="en">x <span id="p2" lang="en-GB">in</span></p><span id="s1">s</span>' +
        '<p id="p3">Stock # A1</p><a id="a1" href="/inventory/a.html">a</a></div>' +
        '<div id="d2" data-x="two words"></div><div id="d3" class="k md:flex"><b id="b1"></b></div>',
    );
    expect(root.querySelectorAll(selector).map((el) => el.getAttribute('id'))).toEqual(ids);
  });

  it('lists matches in page order, each once, and reads selectors inside an element as the DOM does', () => {
    const root = parseHtml('<section class="results"><article class="card"><p class="price">$1</p><p class="note">n</p></article><p class="price">$2</p></section>');
    expect(texts(root, '.note, .price, p')).toEqual(['$1', 'n', '$2']);
    const card = root.querySelector('.card')!;
    expect(texts(card, '.price')).toEqual(['$1']);
    expect(texts(card, '.results .price')).toEqual(['$1']);
    expect(texts(card, ':scope > p')).toEqual(['$1', 'n']);
    expect(card.querySelector('.card')).toBeNull();
  });

  it.each(['', 'div[', 'a::before', 'a:hover', 'div >', '> div', 'a,', ',a', ':nth-child(x)', ':contains()', 'ns|a', '#', '.', 'a[b=]', ':not()', 'a)'])(
    'refuses the selector %j',
    (selector) => {
      expect(() => compileSelector(selector)).toThrow(SelectorError);
      expect(() => parseHtml('<p></p>').querySelector(selector)).toThrow(SelectorError);
    },
  );

  it('names the selector problem when a config uses one it cannot read', () => {
    const problem = createHtmlSource().validateConfig({ ...CONFIG, card: { ...CONFIG.card, selector: 'a:hover' } });
    expect(problem).toMatchObject({ ok: false, problem: expect.stringMatching(/card\.selector.*:hover/) });
  });
});
