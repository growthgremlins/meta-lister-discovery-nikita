import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DOT_PATH } from '../src/cloud/inventory/extract/adapters/json/config.js';
import { embeddedJson } from '../src/cloud/inventory/extract/adapters/json/embedded.js';
import { createJsonSource, segmentsOf, valueAt, WebsiteJsonSourceConfigSchema } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { runInventorySource, type RunOptions } from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { normalizeAvailability, normalizeAvailabilityByValues, normalizeCondition, normalizeMileage, normalizePrice } from '../src/cloud/inventory/normalize/index.js';
import type { ExtractedVehicle, ExtractionResult, InventorySource } from '../src/cloud/inventory/model.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The website_json adapter reading inventory a site embeds in its listing pages, with the Dealer.com config staff
 * will store (docs/ops/inventory-configs/dealer-com.json) exactly as written.
 *
 * The fixture (test/fixtures/inventory/dealer-com) is one listing page trimmed from a real Dealer.com page saved on
 * 2026-12-01: the script structure around the data and the vehicle objects are the site's own, the other megabyte of
 * markup is cut, and buttons, badge links, videos and incentive ids are removed from the vehicles. It keeps four
 * vehicles: a used one with a price and 37 photos, a new one without an odometer reading, a used one with a packages
 * list, and one EDITED record (VIN 5YFS4MCE3TP000001, stock EDITED1): the saved page lists no vehicle without a price,
 * so that record is a real one rewritten to the "call for price" shape (internetPrice "0", askingPrice
 * "PLEASE_CALL", no price lines, one image) under an identity of its own. The site is served on 127.0.0.1 under a
 * .test host through the stub resolver and the real safe fetcher; no real site is contacted.
 */

const FIXTURE = path.resolve('test/fixtures/inventory/dealer-com');
const HOST = 'www.dealer-com-fixture.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-12-01T09:00:00.000Z');
const LIST = '/all-inventory/index.htm';
const PAGE1 = `${LIST}?start=0`;
const MARKER = "DDC.WS.state['ws-inv-data']['inventory-data-bus";

const DEALER_COM = JSON.parse(readFileSync(path.resolve('docs/ops/inventory-configs/dealer-com.json'), 'utf8')) as Record<string, unknown>;
const FIXTURE_PAGE = readFileSync(path.join(FIXTURE, 'site/all-inventory/index.htm/start=0.html'), 'utf8');

interface RawVehicle {
  vin: string;
  link: string;
  images: { uri: string }[];
  attributes: { name: string; value: string }[];
  packages?: string[];
}
interface RawDoc {
  WIS: { pageInfo: { totalCount: number; pageSize: number; pageStart: number }; inventory: RawVehicle[] };
}

/**
 * The fixture's data read without the code under test: the fixture writes the whole assignment on one line, so the
 * JSON is that line without its "… = " start and its ";" end.
 */
const DATA_LINE = FIXTURE_PAGE.split('\n').find((line) => line.startsWith(`${MARKER}2'] = `))!;
const RAW = JSON.parse(DATA_LINE.slice(`${MARKER}2'] = `.length, -1)) as RawDoc;

/** A listing page in the fixture's shape holding `vehicles`, announcing `total`, under the widget id `bus`. */
function listingPage(vehicles: RawVehicle[], total: number, bus = 'bus1'): string {
  const doc = { ...RAW, WIS: { ...RAW.WIS, pageInfo: { ...RAW.WIS.pageInfo, totalCount: total }, inventory: vehicles } };
  return FIXTURE_PAGE.replace(DATA_LINE, `DDC.WS.state['ws-inv-data']['inventory-data-${bus}'] = ${JSON.stringify(doc)};`);
}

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

async function dealerSite(): Promise<DealerSite> {
  const site = await serveDealerSite(FIXTURE, { host: HOST });
  cleanups.push(() => site.close());
  return site;
}

async function extract(site: DealerSite, config: unknown = DEALER_COM, clock = new FakeClock(), signal?: AbortSignal): Promise<ExtractionResult> {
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
    source: { sourceId: 'src-ddc', tenantId: 'tenant-1', dealershipId: 'dealer-1', kind: 'website_json', baseUrl: `${site.origin}/` },
    config,
    runId: 'run-1',
    ...(signal ? { signal } : {}),
  };
  return runInventorySource(createJsonSource() as InventorySource<unknown>, run);
}

const keyOf = (v: ExtractedVehicle) => v.sourceKey;
const at = { url: 'https://dealer.example/list', locator: 'x' };
/** The fields of one extracted vehicle as value, provenance, locator (within the item) and rule. */
function fieldsOf(v: ExtractedVehicle, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(v.vehicle)) {
    if (name === 'observedAt' || name === 'photos' || name === 'description') continue;
    const f = field as { value: unknown; provenance: string; evidence?: { locator?: string; rule?: string } };
    const prefix = `WIS.inventory[${index}].`;
    const locator = f.evidence?.locator;
    if (locator !== undefined) expect(locator.startsWith(prefix), `${name} locator ${locator}`).toBe(true);
    const entry: Record<string, unknown> = { value: f.value, provenance: f.provenance };
    if (locator !== undefined) entry.locator = locator.slice(prefix.length);
    if (f.evidence?.rule !== undefined) entry.rule = f.evidence.rule;
    out[name] = entry;
  }
  return out;
}
const observedAt = (value: unknown, locator: string) => ({ value, provenance: 'observed', locator });
const missingAt = (locator: string, rule?: string) => (rule === undefined ? { value: null, provenance: 'missing', locator } : { value: null, provenance: 'missing', locator, rule });
/** What normalizeDescription is documented to do, written out independently: tags to spaces, whitespace collapsed. */
const plain = (html: string) => html.replace(/<br>/g, ' ').replace(/\s+/g, ' ').trim();
const commentsOf = (v: RawVehicle) => v.attributes.find((a) => a.name === 'comments')!.value;

describe('website_json adapter with the Dealer.com config on a real listing page (trimmed)', () => {
  it('accepts docs/ops/inventory-configs/dealer-com.json, which names no host', () => {
    const check = createJsonSource().validateConfig(DEALER_COM);
    expect(check).toMatchObject({ ok: true });
    expect(JSON.stringify(DEALER_COM)).not.toMatch(/https?:|\/\//);
    expect(WebsiteJsonSourceConfigSchema.parse(DEALER_COM)).toMatchObject({
      maxPages: 100,
      minDelayMs: 2000,
      embedded: { after: MARKER },
      pagination: { type: 'offset', limit: 24, start: 0, maxPages: 100 },
    });
    // 100 pages of 24 cover 2,000 vehicles.
    expect(100 * 24).toBeGreaterThanOrEqual(2000);
  });

  it('extracts every vehicle of the page with exact values and provenance', async () => {
    const site = await dealerSite();
    const result = await extract(site);
    const pageUrl = site.origin + PAGE1;

    expect(result.errors).toEqual([]);
    expect(result.unsupportedReason).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.pagesFetched).toBe(1);
    expect(site.requests).toEqual(['/robots.txt', PAGE1]);
    expect(result.vehicles.map(keyOf)).toEqual(['JTJAM7BX4P5900101', '5YFS4MCE3TP000001', '5TFLA5ABXTX900102', '1GT4UNEY3SF900103']);
    const [gx, edited, tundra, sierra] = result.vehicles as [ExtractedVehicle, ExtractedVehicle, ExtractedVehicle, ExtractedVehicle];

    // A used vehicle: the price is the page's "Net Price" line, which includes the documentary fee (owner decision
    // 2026-12-02, night), not its "THE RIGHT PRICE" line ($52,828); the mileage is the plain odometer number.
    expect(fieldsOf(gx, 0)).toEqual({
      vin: observedAt('JTJAM7BX4P5900101', 'vin'),
      stockNumber: observedAt('P90001', 'stockNumber'),
      year: observedAt(2023, 'year'),
      make: observedAt('LEXUS', 'make'),
      model: observedAt('GX 460', 'model'),
      trim: observedAt('460', 'trim'),
      condition: observedAt('USED', 'condition'),
      mileage: observedAt(32033, 'trackingAttributes[name=odometer].value'),
      priceCents: observedAt(5305300, 'pricing.dprice[typeClass=internetPrice].value'),
      exteriorColor: observedAt('Eminent White Pearl', 'trackingAttributes[name=exteriorColor].value'),
      interiorColor: observedAt('Rioja Red', 'trackingAttributes[name=interiorColor].value'),
      features: missingAt('packages'),
      availability: observedAt('UNKNOWN', 'status'),
      sourceUrl: observedAt(`${site.origin}/used/LEXUS/2023-LEXUS-GX-460-in-Fairview-near-Testville-TX-00000000000000000000000000000002.htm`, 'link'),
    });
    expect(gx.vehicle.priceCents.evidence).toMatchObject({ url: pageUrl, snippet: '$53,053' });
    expect(gx.vehicle.mileage.evidence?.snippet).toBe('32033');
    // The description: the site's HTML line breaks become plain text.
    const gxDescription = gx.vehicle.description.value!;
    expect(gx.vehicle.description).toMatchObject({ provenance: 'observed', evidence: { locator: 'WIS.inventory[0].attributes[name=comments].value' } });
    expect(gxDescription).toBe(plain(commentsOf(RAW.WIS.inventory[0]!)));
    expect(gxDescription).toMatch(/^COME SEE US AT PILOT TOYOTA!!!! HOLIDAY SALE This 2023 Lexus GX 460 in pristine white/);
    expect(gxDescription).toContain('adventure. - One Owner - 4WD with Driver Assistance Package - Leather Seats');
    expect(gxDescription).toMatch(/refuse to compromise on quality or performance\.$/);
    expect(gxDescription).not.toMatch(/[<>\n]/);
    // The photos in the page's order: the first 20 of its 37 (the normalizer's limit), on the picture host.
    expect(RAW.WIS.inventory[0]!.images).toHaveLength(37);
    expect(gx.vehicle.photos.provenance).toBe('observed');
    expect(gx.vehicle.photos.evidence?.locator).toBe('WIS.inventory[0].images[].uri');
    expect(gx.vehicle.photos.value).toEqual(RAW.WIS.inventory[0]!.images.slice(0, 20).map((image, position) => ({ url: image.uri, position })));
    expect(gx.vehicle.photos.value![0]!.url).toMatch(/^https:\/\/pictures\.dealer\.com\/.+\.jpg$/);
    expect(gx.evidence.urls).toEqual([pageUrl]);

    // The edited record: no price lines and "0" where the price with the fee would be, so the price is missing with
    // the reason; nothing is made up and the "PLEASE_CALL" asking price is not read.
    expect(fieldsOf(edited, 1)).toMatchObject({
      vin: observedAt('5YFS4MCE3TP000001', 'vin'),
      stockNumber: observedAt('EDITED1', 'stockNumber'),
      year: observedAt(2026, 'year'),
      make: observedAt('Toyota', 'make'),
      model: observedAt('Corolla', 'model'),
      trim: observedAt('SE', 'trim'),
      condition: observedAt('USED', 'condition'),
      mileage: observedAt(9893, 'trackingAttributes[name=odometer].value'),
      priceCents: missingAt('trackingPricing.internetPrice', 'ZERO_PRICE: a price of 0 is a placeholder, not a price'),
      exteriorColor: observedAt('Classic Silver Metallic', 'trackingAttributes[name=exteriorColor].value'),
      interiorColor: observedAt('Black Red', 'trackingAttributes[name=interiorColor].value'),
    });
    expect(edited.vehicle.photos.value).toEqual([{ url: RAW.WIS.inventory[1]!.images[0]!.uri, position: 0 }]);
    expect(edited.vehicle.sourceUrl.value).toBe(`${site.origin}/used/Toyota/2026-Toyota-Corolla-edited-fixture-record-00000000000000000000000000000001.htm`);

    // A new vehicle: the page carries no odometer reading for it, so the mileage is missing, not 0. Its price is
    // the page's "Advertised Price" line: MSRP $56,001 less the dealer discount $2,889, plus the documentary fee $225.
    expect(fieldsOf(tundra, 2)).toEqual({
      vin: observedAt('5TFLA5ABXTX900102', 'vin'),
      stockNumber: observedAt('TX900102', 'stockNumber'),
      year: observedAt(2026, 'year'),
      make: observedAt('Toyota', 'make'),
      model: observedAt('Tundra', 'model'),
      trim: observedAt('SR5', 'trim'),
      condition: observedAt('NEW', 'condition'),
      mileage: missingAt('trackingAttributes[name=odometer].value'),
      priceCents: observedAt(5333700, 'pricing.dprice[typeClass=internetPrice].value'),
      exteriorColor: observedAt('Supersonic Red', 'trackingAttributes[name=exteriorColor].value'),
      interiorColor: observedAt('SX Black Fabric', 'trackingAttributes[name=interiorColor].value'),
      features: missingAt('packages'),
      availability: observedAt('UNKNOWN', 'status'),
      sourceUrl: observedAt(`${site.origin}/new/Toyota/2026-Toyota-Tundra-in-Fairview-near-Testville-TX-00000000000000000000000000000003.htm`, 'link'),
    });
    expect(tundra.vehicle.description.value).toBe(
      '...Includes WIRELESS APPLE CARPLAY AND ANDROID AUTO, SATELLITE RADIO AND BLUETOOTH AUDIO STREAMING, AMAZON ALEXA, 2 USB CHARGE-PORTS, TOYOTA SAFETY SENSE, PRE-COLLISION SYSTEM, STAR SAFETY SYSTEM(VSC,TRAC,ABS,EBD,BA,SST), PRE-COLLISION SYSTEM w/ PEDESTRIAN DETECTION, DYNAMIC RADAR CRUISE CONTROL, LANE DEPARTURE ALERT WITH STEERING ASSIST, AUTOMATIC HIGH BEAMS, BLUETOOTH/HANDS FREE CELL PHONE, REAR BACKUP CAMERA, **2 YEARS FREE MAINTENANCE INCLUDED ON ALL NEW TOYOTAS**2026 Toyota Tundra SR5 Red RWD 10-Speed Automatic',
    );
    expect(tundra.vehicle.photos.value).toEqual(RAW.WIS.inventory[2]!.images.slice(0, 20).map((image, position) => ({ url: image.uri, position })));

    // A used vehicle with the page's packages list, read as its features.
    expect(fieldsOf(sierra, 3)).toMatchObject({
      vin: observedAt('1GT4UNEY3SF900103', 'vin'),
      stockNumber: observedAt('P90002', 'stockNumber'),
      year: observedAt(2025, 'year'),
      make: observedAt('GMC', 'make'),
      model: observedAt('Sierra 2500 HD', 'model'),
      trim: observedAt('SLT', 'trim'),
      condition: observedAt('USED', 'condition'),
      mileage: observedAt(40711, 'trackingAttributes[name=odometer].value'),
      priceCents: observedAt(5922500, 'pricing.dprice[typeClass=internetPrice].value'),
      exteriorColor: observedAt('Summit White', 'trackingAttributes[name=exteriorColor].value'),
      interiorColor: observedAt('Jet Black', 'trackingAttributes[name=interiorColor].value'),
    });
    expect(sierra.vehicle.features.value).toEqual(RAW.WIS.inventory[3]!.packages);
    expect(sierra.vehicle.features.value).toHaveLength(12);
    expect(sierra.vehicle.features.value![0]).toBe('Engine: Duramax 6.6L Turbo-Diesel V8');
  });

  it('never reads the price without the documentary fee: without a fee-inclusive price the price is missing', async () => {
    // Owner decision 2026-12-02 (night; it replaced "no documentary fee" of the same day): the listed price is the
    // one WITH the documentary fee, the number the website prints as the final price. The config names no askingPrice
    // path at all, so a vehicle whose page carries only the asking price gets no price rather than that one, and the
    // fee is never added by arithmetic.
    expect((DEALER_COM['fields'] as Record<string, unknown>)['priceCents']).toEqual(['pricing.dprice[typeClass=internetPrice].value', 'trackingPricing.internetPrice']);
    expect(JSON.stringify(DEALER_COM)).not.toContain('askingPrice');

    type Priced = RawVehicle & { pricing: { dprice: { typeClass: string; value: string }[] }; trackingPricing: Record<string, string> };
    const gx = RAW.WIS.inventory[0] as Priced;
    expect(gx.pricing.dprice.map((line) => line.typeClass)).toEqual(expect.arrayContaining(['askingPrice', 'internetPrice']));
    const { internetPrice: withFee, ...trackingWithoutFeePrice } = gx.trackingPricing;
    expect(withFee).toBe('$53,053');
    const askingOnly: Priced = { ...gx, pricing: { ...gx.pricing, dprice: gx.pricing.dprice.filter((line) => line.typeClass !== 'internetPrice') }, trackingPricing: trackingWithoutFeePrice };
    // The asking price and the fee line are still on the page; neither is read, and they are not added up.
    expect(askingOnly.pricing.dprice.find((line) => line.typeClass === 'askingPrice')!.value).toBe('$52,828');
    expect(askingOnly.pricing.dprice.find((line) => line.typeClass === 'totalFees')!.value).toBe('$225');
    expect(askingOnly.trackingPricing['askingPrice']).toBe('$52,828');
    expect(JSON.stringify(askingOnly)).not.toContain('internetPrice');

    const site = await dealerSite();
    site.replacePage(PAGE1, listingPage([askingOnly], 1));
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['JTJAM7BX4P5900101']);
    const price = result.vehicles[0]!.vehicle.priceCents;
    expect(price).toMatchObject({ value: null, provenance: 'missing', evidence: { locator: 'WIS.inventory[0].pricing.dprice[typeClass=internetPrice].value' } });
    expect(price.evidence?.snippet).toBeUndefined();
  });

  it('pages by ?start= until the announced total, whatever the widget id of each page', async () => {
    const site = await dealerSite();
    const all = RAW.WIS.inventory;
    site.replacePage(`${LIST}?start=0`, listingPage(all.slice(0, 2), 4, 'bus2'));
    site.replacePage(`${LIST}?start=2`, listingPage(all.slice(2, 4), 4, 'bus17'));
    const result = await extract(site, { ...DEALER_COM, pagination: { type: 'offset', limit: 2, maxPages: 10 } });
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.pagesFetched).toBe(2);
    expect(result.vehicles.map(keyOf)).toEqual(all.map((v) => v.vin));
    expect(result.vehicles[2]!.vehicle.vin.evidence).toMatchObject({ url: `${site.origin}${LIST}?start=2`, locator: 'WIS.inventory[0].vin' });
    expect(site.requests.filter((r) => r !== '/robots.txt')).toEqual([`${LIST}?start=0`, `${LIST}?start=2`]);
  });

  it('keeps the total check: a page list that ends before the announced total leaves the run incomplete', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, listingPage(RAW.WIS.inventory, 633));
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.vehicles).toHaveLength(4);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/ended after 4 of the 633 items it announced at WIS\.pageInfo\.totalCount/) }]);
  });

  describe('a page that comes back without its list (#411, live 2026-12-04 to 12-10)', () => {
    const PAGE2 = `${LIST}?start=24`;
    const PAGE3 = `${LIST}?start=48`;
    const car = (n: number): RawVehicle => ({ ...RAW.WIS.inventory[0]!, vin: `5YFS4MCE3TP${String(100_000 + n)}`, link: `/used/${n}.htm` });
    const cars = (from: number, count: number) => Array.from({ length: count }, (_, i) => car(from + i));
    const page = (from: number, count: number) => listingPage(cars(from, count), 50);
    /** The site's own page with its data, but no inventory in it. */
    const NO_LIST = page(0, 1).replace('"inventory":[', '"inventoryGone":[');
    const NO_MARKER = '<!DOCTYPE html><html><head><title>Inventory</title></head><body>Our cars</body></html>';

    /** Three pages (24, 24 and 2 cars). `waits` collects every wait longer than the ordinary delay; `onWait` runs after it. */
    async function threePages(onWait: (site: DealerSite, nth: number) => void = () => {}) {
      const site = await dealerSite();
      site.replacePage(PAGE1, page(0, 24));
      site.replacePage(PAGE2, page(24, 24));
      site.replacePage(PAGE3, page(48, 2));
      const waits: number[] = [];
      const clock = new FakeClock();
      const sleep = clock.sleep;
      clock.sleep = async (ms) => {
        await sleep(ms);
        if (ms > 5_000) onWait(site, waits.push(ms));
      };
      return { site, clock, waits };
    }
    const listRequests = (site: DealerSite) => site.requests.filter((r) => r.startsWith(LIST));

    it.each([
      ['its data holds no list', NO_LIST],
      ['it has no data at all', NO_MARKER],
    ])('is read again after a wait, and the run is complete (%s)', async (_, odd) => {
      const { site, clock, waits } = await threePages((s) => s.replacePage(PAGE2, page(24, 24)));
      site.replacePage(PAGE2, odd);
      const result = await extract(site, DEALER_COM, clock);
      expect(result).toMatchObject({ errors: [], complete: true, pagesFetched: 4 });
      expect(result.vehicles).toHaveLength(50);
      expect(listRequests(site)).toEqual([PAGE1, PAGE2, PAGE2, PAGE3]);
      expect(waits).toHaveLength(1);
    });

    it('is read at most twice more in a run, the second time after a longer wait; then the run ends as before', async () => {
      const { site, clock, waits } = await threePages();
      site.replacePage(PAGE2, NO_LIST);
      const result = await extract(site, DEALER_COM, clock);
      expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE2, detail: 'WIS.inventory is not a list of items' }]);
      expect(result.complete).toBe(false);
      expect(result.vehicles).toHaveLength(24);
      expect(listRequests(site)).toEqual([PAGE1, PAGE2, PAGE2, PAGE2]);
      expect(waits[1]).toBeGreaterThan(waits[0]!);
    });

    it('the two extra reads are for the whole run, not for each page', async () => {
      const { site, clock } = await threePages((s, nth) => nth === 2 && s.replacePage(PAGE2, page(24, 24)));
      site.replacePage(PAGE2, NO_LIST);
      site.replacePage(PAGE3, NO_LIST);
      expect((await extract(site, DEALER_COM, clock)).complete).toBe(false);
      expect(listRequests(site)).toEqual([PAGE1, PAGE2, PAGE2, PAGE2, PAGE3]);
    });

    it('is not read again when it is the first page: the config may not fit the site', async () => {
      const { site, clock, waits } = await threePages();
      site.replacePage(PAGE1, NO_LIST);
      expect(await extract(site, DEALER_COM, clock)).toMatchObject({ complete: false, errors: [{ code: 'PARSE_FAILED' }] });
      expect(listRequests(site)).toEqual([PAGE1]);
      expect(waits).toEqual([]);
    });

    it('a challenge or a denial is never read again, also when it is the answer to the second read', async () => {
      const first = await threePages();
      first.site.challenge(PAGE2);
      expect((await extract(first.site, DEALER_COM, first.clock)).errors).toMatchObject([{ code: 'CHALLENGE_PAGE' }]);
      expect(listRequests(first.site)).toEqual([PAGE1, PAGE2]);

      const denied = await threePages();
      denied.site.fail(PAGE2, 403);
      expect((await extract(denied.site, DEALER_COM, denied.clock)).errors).toMatchObject([{ code: 'AUTH_REQUIRED' }]);
      expect(listRequests(denied.site)).toEqual([PAGE1, PAGE2]);

      const second = await threePages((s) => s.challenge(PAGE2));
      second.site.replacePage(PAGE2, NO_LIST);
      expect((await extract(second.site, DEALER_COM, second.clock)).errors).toMatchObject([{ code: 'CHALLENGE_PAGE' }]);
      expect(listRequests(second.site)).toEqual([PAGE1, PAGE2, PAGE2]);
    });

    it('is not read again past maxPages: the error names the page, as before', async () => {
      const { site, clock } = await threePages();
      site.replacePage(PAGE2, NO_LIST);
      expect((await extract(site, { ...DEALER_COM, maxPages: 2 }, clock)).errors).toMatchObject([{ code: 'PARSE_FAILED' }]);
      expect(listRequests(site)).toEqual([PAGE1, PAGE2]);
    });

    it('a stop during the wait ends the run at once, without another request', async () => {
      const { site, clock } = await threePages();
      site.replacePage(PAGE2, NO_LIST);
      const stop = new AbortController();
      const sleep = clock.sleep;
      clock.sleep = (ms) => (ms > 5_000 ? (setTimeout(() => stop.abort(), 5), new Promise<void>(() => {})) : sleep(ms));
      expect((await extract(site, DEALER_COM, clock, stop.signal)).complete).toBe(false);
      expect(listRequests(site)).toEqual([PAGE1, PAGE2]);
    });
  });

  it('reports a page without the marker as PARSE_FAILED', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, '<!DOCTYPE html><html><body><h1>Inventory</h1><script>var cars = {"a": 1};</script></body></html>');
    const result = await extract(site);
    expect(result).toMatchObject({ complete: false, vehicles: [], pagesFetched: 1 });
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^embedded data not read: the marker ".*inventory-data-bus" is not in the page$/) }]);
  });

  it('reports data cut short, or data that is not JSON, as PARSE_FAILED', async () => {
    const site = await dealerSite();
    const cut = FIXTURE_PAGE.indexOf('"images"');
    site.replacePage(PAGE1, FIXTURE_PAGE.slice(0, cut));
    let result = await extract(site);
    expect(result).toMatchObject({ complete: false, vehicles: [], pagesFetched: 1 });
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^embedded data not read: the JSON value after the marker .* does not end/) }]);

    site.replacePage(PAGE1, `<!DOCTYPE html><html><body><script>\n${MARKER}2'] = {WIS: {inventory: []}};\n</script></body></html>`);
    result = await extract(site);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^embedded data not read: the text after the marker .* is not JSON \(/) }]);

    site.replacePage(PAGE1, `<!DOCTYPE html><html><body><script>\n${MARKER}2'] = null;\n</script></body></html>`);
    result = await extract(site);
    expect(result.errors).toEqual([{ code: 'PARSE_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^embedded data not read: no JSON value follows the marker/) }]);
  });

  it('asks for the page as HTML: an embedded source that answers JSON is refused by the fetcher', async () => {
    const site = await dealerSite();
    site.replacePage(PAGE1, JSON.stringify(RAW), 'application/json');
    const result = await extract(site);
    expect(result.complete).toBe(false);
    expect(result.errors).toEqual([{ code: 'FETCH_FAILED', url: site.origin + PAGE1, detail: expect.stringMatching(/^BAD_CONTENT_TYPE: /) }]);
  });

  it('refuses an invalid embedded marker, filter or fallback list before fetching anything', () => {
    const invalid = (config: unknown, problem: RegExp) => expect(createJsonSource().validateConfig(config)).toMatchObject({ ok: false, problem: expect.stringMatching(problem) });
    invalid({ ...DEALER_COM, embedded: { after: '' } }, /embedded\.after/);
    invalid({ ...DEALER_COM, embedded: { after: 'x'.repeat(201) } }, /embedded\.after/);
    invalid({ ...DEALER_COM, embedded: { after: 'x', before: 'y' } }, /embedded/);
    invalid({ ...DEALER_COM, fields: { vin: 'attributes[name=two words].value' } }, /fields\.vin: not a dot path .*\[key=value\]/);
    invalid({ ...DEALER_COM, fields: { vin: [] } }, /fields\.vin: .*at least 1/);
    invalid({ ...DEALER_COM, fields: { vin: ['a', 'b', 'c', 'd', 'e'] } }, /fields\.vin: .*(at most 4|1 to 4)/);
    invalid({ ...DEALER_COM, fields: { vin: 7 } }, /fields\.vin: not a dot path .* nor a list of 1 to 4 of them/);
    invalid({ ...DEALER_COM, fields: { vin: ['vin', 'specs..vin'] } }, /fields\.vin\.1: not a dot path/);
    invalid({ ...DEALER_COM, itemsPath: 'WIS[=x].inventory' }, /itemsPath: not a dot path/);
  });
});

/*
 * inv-in-transit-status: the fixture (test/fixtures/inventory/dealer-com-in-transit) is the first two vehicles of a real
 * Dealer.com listing page read once on 2026-12-02 (page start=600 of the Pilot Toyota of Fairview site, where all
 * 24 vehicles were in transit), trimmed as its HTML comment says. The site marks them "status":"in_transit_at_factory";
 * they carry no stock number and no odometer reading.
 */
const IN_TRANSIT_FIXTURE = path.resolve('test/fixtures/inventory/dealer-com-in-transit');

describe('website_json adapter with the Dealer.com config on real in-transit records (trimmed)', () => {
  async function inTransitSite(): Promise<DealerSite> {
    const site = await serveDealerSite(IN_TRANSIT_FIXTURE, { host: HOST });
    cleanups.push(() => site.close());
    return site;
  }

  it('maps the site status "in_transit_at_factory" to IN_TRANSIT through the config value map', () => {
    expect((DEALER_COM.fields as Record<string, unknown>).availability).toBe('status');
    expect(DEALER_COM.availabilityValues).toEqual({ in_transit_at_factory: 'IN_TRANSIT' });
  });

  it('reads both records as in transit, without a stock number or a mileage, and makes nothing up', async () => {
    const site = await inTransitSite();
    const result = await extract(site);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.vehicles.map(keyOf)).toEqual(['3TYLB5JN3TT900105', '2T36CRAV7TW900104']);
    const [tacoma, rav4] = result.vehicles as [ExtractedVehicle, ExtractedVehicle];
    expect(fieldsOf(tacoma, 0)).toMatchObject({
      vin: observedAt('3TYLB5JN3TT900105', 'vin'),
      stockNumber: missingAt('stockNumber'),
      year: observedAt(2026, 'year'),
      make: observedAt('Toyota', 'make'),
      model: observedAt('Tacoma', 'model'),
      trim: observedAt('SR5', 'trim'),
      condition: observedAt('NEW', 'condition'),
      mileage: missingAt('trackingAttributes[name=odometer].value'),
      priceCents: observedAt(4304600, 'pricing.dprice[typeClass=internetPrice].value'),
      availability: observedAt('IN_TRANSIT', 'status'),
    });
    expect(tacoma.vehicle.availability.evidence?.snippet).toBe('in_transit_at_factory');
    expect(fieldsOf(rav4, 1)).toMatchObject({
      vin: observedAt('2T36CRAV7TW900104', 'vin'),
      stockNumber: missingAt('stockNumber'),
      mileage: missingAt('trackingAttributes[name=odometer].value'),
      priceCents: observedAt(4601300, 'pricing.dprice[typeClass=internetPrice].value'),
      availability: observedAt('IN_TRANSIT', 'status'),
    });
  });

  it('without the value map the same records are not in transit: the generic availability rule does not know the word', async () => {
    const site = await inTransitSite();
    const { availabilityValues: _dropped, ...withoutMap } = DEALER_COM;
    const result = await extract(site, withoutMap);
    expect(result.vehicles.map((v) => v.vehicle.availability.value)).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(normalizeAvailability('in_transit_at_factory', at).value).toBe('UNKNOWN');
  });

  it('matches the value map trimmed and without case; any other text is an observed UNKNOWN, an empty one missing', async () => {
    const site = await inTransitSite();
    const raw = readFileSync(path.join(IN_TRANSIT_FIXTURE, 'site/all-inventory/index.htm/start=0.html'), 'utf8');
    // The same page with the first status in another case and spacing, and the second one a word the map lacks.
    // (The page's HTML comment quotes the marker too; the data's own fields follow "spotlightedVehicle":false.)
    const status = '"spotlightedVehicle":false,"status":"in_transit_at_factory"';
    const page = raw.replace(status, '"spotlightedVehicle":false,"status":"  In_Transit_At_Factory "').replace(status, '"spotlightedVehicle":false,"status":"live"');
    expect(page).not.toContain(status);
    site.replacePage(PAGE1, page);
    const result = await extract(site);
    expect(result.vehicles.map((v) => v.vehicle.availability)).toMatchObject([
      { value: 'IN_TRANSIT', provenance: 'observed' },
      { value: 'UNKNOWN', provenance: 'observed' },
    ]);
    const map = { in_transit_at_factory: 'IN_TRANSIT', Sold: 'SOLD' } as const;
    expect(normalizeAvailabilityByValues('SOLD ', at, map)).toMatchObject({ value: 'SOLD', provenance: 'observed' });
    expect(normalizeAvailabilityByValues('in stock', at, map)).toMatchObject({ value: 'UNKNOWN', provenance: 'observed' });
    expect(normalizeAvailabilityByValues('  ', at, map)).toMatchObject({ value: null, provenance: 'missing' });
    expect(normalizeAvailabilityByValues(undefined, at, map)).toMatchObject({ value: null, provenance: 'missing' });
  });

  it('refuses a value map with an unknown availability, an empty text or the same text twice', () => {
    const check = (availabilityValues: unknown) => createJsonSource().validateConfig({ ...DEALER_COM, availabilityValues });
    expect(check({ in_transit_at_factory: 'IN_TRANSIT', live: 'AVAILABLE', sold: 'SOLD', pending: 'PENDING_SALE' })).toMatchObject({ ok: true });
    expect(check({ in_transit_at_factory: 'ON_THE_WAY' })).toMatchObject({ ok: false });
    expect(check({ '': 'IN_TRANSIT' })).toMatchObject({ ok: false });
    expect(check({ In_Transit: 'IN_TRANSIT', ' in_transit ': 'SOLD' })).toMatchObject({ ok: false });
    expect(check({ x: 'UNKNOWN' })).toMatchObject({ ok: false });
  });
});

describe('embeddedJson', () => {
  it('reads the first complete JSON value after the marker, whatever follows it', () => {
    const body = `<script>\nstate['other'] = {"a": 1};\nstate['data-7'] = {"list": [1, {"b": [2, 3]}], "n": null};\nstate['later'] = {"c": 4};</script>`;
    expect(embeddedJson(body, "state['data-")).toEqual({ ok: true, doc: { list: [1, { b: [2, 3] }], n: null } });
    // A list as the value, and a marker that is directly followed by it.
    expect(embeddedJson('var rows = [{"vin": "A"}, {"vin": "B"}]; var x = [];', 'var rows = ')).toEqual({ ok: true, doc: [{ vin: 'A' }, { vin: 'B' }] });
    // Only the first occurrence of the marker counts.
    expect(embeddedJson('m {"first": true} m {"second": true}', 'm')).toEqual({ ok: true, doc: { first: true } });
  });

  it('does not count brackets inside strings, and an escaped quote does not end a string', () => {
    const doc = { text: 'a } b ] c { d [', quoted: 'say "hi" }', path: 'C:\\dir\\', html: '<a href="#">x</a></script>', nested: [{ label: '\\"}' }], unicode: 'caf\u00e9 \ud83d\ude97' };
    const json = JSON.stringify(doc).replace('</script>', '<\\/script>');
    expect(embeddedJson(`x = ${json};\ny = {"after": "}"};`, 'x = ')).toEqual({ ok: true, doc });
  });

  it('says which step failed', () => {
    expect(embeddedJson('<html></html>', 'data = ')).toEqual({ ok: false, problem: 'the marker "data = " is not in the page' });
    expect(embeddedJson('data = null;', 'data = ')).toEqual({ ok: false, problem: 'no JSON value follows the marker "data = "' });
    expect(embeddedJson('data = {"a": [1, 2, {"b": "c', 'data = ')).toMatchObject({ ok: false, problem: expect.stringMatching(/does not end/) });
    expect(embeddedJson('data = {"a": "unterminated }', 'data = ')).toMatchObject({ ok: false, problem: expect.stringMatching(/does not end/) });
    expect(embeddedJson("data = {a: 'not json'};", 'data = ')).toMatchObject({ ok: false, problem: expect.stringMatching(/is not JSON \(/) });
    expect(embeddedJson('data = {"a": [1, 2}];', 'data = ')).toMatchObject({ ok: false, problem: expect.stringMatching(/is not JSON \(/) });
  });

  it('reads a large page in one pass', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ vin: `VIN${i}`, comments: 'x {"y"} [z] \\ " '.repeat(8) }));
    const body = `${'<div class="filler">{ [ " </div>\n'.repeat(20_000)}<script>data = ${JSON.stringify({ rows })};</script>${'<p>}</p>'.repeat(20_000)}`;
    expect(body.length).toBeGreaterThan(3_000_000);
    const started = performance.now();
    const found = embeddedJson(body, 'data = ');
    expect(performance.now() - started).toBeLessThan(2000);
    expect(found.ok && (found.doc as { rows: unknown[] }).rows.length).toBe(20_000);
  });
});

describe('dot paths with [key=value] filters', () => {
  const item = {
    trackingAttributes: [
      { name: 'exteriorColor', value: 'Red' },
      { name: 'odometer', value: '100879' },
      { name: 'odometer', value: 'second' },
      { name: 'doors', value: 4 },
    ],
    pricing: { dprice: [{ typeClass: 'askingPrice', value: '$11,665' }, null, 'text', { typeClass: 'internetPrice', value: '$11,890', parts: [{ k: 'fee', v: 225 }] }] },
    codes: [{ id: 7, on: true, label: 'seven' }, { id: '7', label: 'text seven' }],
    plain: { name: 'odometer', value: 'not a list' },
    media: { photos: [{ url: 'a' }, { url: 'b' }] },
  };

  it('selects the first list entry whose key reads the value', () => {
    expect(valueAt(item, 'trackingAttributes[name=odometer].value')).toBe('100879');
    expect(valueAt(item, 'trackingAttributes[name=odometer]')).toEqual({ name: 'odometer', value: '100879' });
    expect(valueAt(item, 'pricing.dprice[typeClass=internetPrice].value')).toBe('$11,890');
    expect(valueAt(item, 'pricing.dprice[typeClass=internetPrice].parts[k=fee].v')).toBe(225);
    expect(valueAt(item, 'pricing.dprice[typeClass=internetPrice].parts[0].k')).toBe('fee');
    // Compared as text: a number or a boolean in the data reads as its text.
    expect(valueAt(item, 'codes[id=7].label')).toBe('seven');
    expect(valueAt(item, 'codes[on=true].label')).toBe('seven');
    expect(valueAt(item, 'trackingAttributes[value=4].name')).toBe('doors');
    expect(valueAt({ rows: [[{ k: 'a', v: 1 }], [{ k: 'b', v: 2 }]] }, 'rows[1][k=b].v')).toBe(2);
  });

  it('is undefined when nothing matches or the value there is not a list of objects', () => {
    expect(valueAt(item, 'trackingAttributes[name=transmission].value')).toBeUndefined();
    expect(valueAt(item, 'trackingAttributes[name=Odometer].value')).toBeUndefined();
    expect(valueAt(item, 'plain[name=odometer].value')).toBeUndefined();
    expect(valueAt(item, 'absent[name=odometer].value')).toBeUndefined();
    expect(valueAt(item, 'pricing.dprice[typeClass=msrp].value')).toBeUndefined();
    expect(valueAt({ list: [{ name: { deep: 'odometer' } }] }, 'list[name=odometer]')).toBeUndefined();
  });

  it('leaves plain paths as they were', () => {
    expect(segmentsOf('media.photos[0].url')).toEqual(['media', 'photos', 0, 'url']);
    expect(segmentsOf('a[1][2].b')).toEqual(['a', 1, 2, 'b']);
    expect(segmentsOf('attributes[name=odometer].value')).toEqual(['attributes', { key: 'name', value: 'odometer' }, 'value']);
    expect(valueAt(item, 'media.photos[1].url')).toBe('b');
    expect(valueAt(item, 'media.photos[2].url')).toBeUndefined();
    expect(valueAt(item, 'plain.name')).toBe('odometer');
  });

  it.each([
    ['vin', true],
    ['pricing.internet', true],
    ['media.photos[0]', true],
    ['a[1][2].b-c.$d', true],
    ['trackingAttributes[name=odometer].value', true],
    ['pricing.dprice[typeClass=internetPrice].value', true],
    ['a[k=v-1_x][0].b', true],
    ['a[k=two words]', false],
    ['a[k=]', false],
    ['a[=v]', false],
    ['a[k=v=w]', false],
    ['a[k="v"]', false],
    ['[k=v]', false],
    ['a..b', false],
    ['a[x]', false],
    ['a.[0]', false],
  ])('DOT_PATH %s: %s', (pathText, valid) => {
    expect(DOT_PATH.test(pathText)).toBe(valid);
  });
});

describe('fallback paths', () => {
  const config = {
    endpoint: { url: '/api/stock.json' },
    fields: {
      vin: 'vin',
      stockNumber: 'stock',
      priceCents: ['pricing.dprice[typeClass=internetPrice].value', 'trackingPricing.internetPrice', 'trackingPricing.askingPrice'],
      mileage: ['trackingAttributes[name=odometer].value', 'attributes[name=odometer].value'],
      make: ['make'],
    },
  };
  const rows = [
    // The first path has it.
    { stock: 'A', make: 'Ford', pricing: { dprice: [{ typeClass: 'internetPrice', value: '$11,890' }] }, trackingPricing: { internetPrice: '$1', askingPrice: '$2' }, trackingAttributes: [{ name: 'odometer', value: '100879' }] },
    // The first is absent, the second a placeholder, the third a bare number of dollars; the mileage only as "100,879 miles".
    { stock: 'B', make: 'Ford', pricing: { dprice: [{ typeClass: 'askingPrice', value: '$9' }] }, trackingPricing: { internetPrice: '0', askingPrice: '53112' }, attributes: [{ name: 'odometer', value: '100,879 miles' }] },
    // Nothing usable anywhere: missing, with the first unusable text as the evidence.
    { stock: 'C', make: 'Ford', trackingPricing: { internetPrice: 'PLEASE_CALL', askingPrice: '0' } },
    // Nothing there at all: missing at the first path.
    { stock: 'D' },
  ];

  it('takes the first path that gives a usable value, and stays missing when none does', async () => {
    const site = await dealerSite();
    site.replacePage('/api/stock.json', JSON.stringify(rows), 'application/json');
    const result = await extract(site, config);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    const [a, b, c, d] = result.vehicles.map((v) => v.vehicle) as [ExtractedVehicle['vehicle'], ExtractedVehicle['vehicle'], ExtractedVehicle['vehicle'], ExtractedVehicle['vehicle']];

    expect(a.priceCents).toMatchObject({ value: 1189000, provenance: 'observed', evidence: { locator: '[0].pricing.dprice[typeClass=internetPrice].value', snippet: '$11,890' } });
    expect(a.mileage).toMatchObject({ value: 100879, provenance: 'observed', evidence: { locator: '[0].trackingAttributes[name=odometer].value' } });
    expect(a.make).toMatchObject({ value: 'Ford', evidence: { locator: '[0].make' } });

    expect(b.priceCents).toMatchObject({ value: 5311200, provenance: 'observed', evidence: { locator: '[1].trackingPricing.askingPrice', snippet: '53112' } });
    expect(b.mileage).toMatchObject({ value: 100879, provenance: 'observed', evidence: { locator: '[1].attributes[name=odometer].value', snippet: '100,879 miles' } });

    expect(c.priceCents).toMatchObject({ value: null, provenance: 'missing', evidence: { locator: '[2].trackingPricing.internetPrice', snippet: 'PLEASE_CALL', rule: 'CALL_FOR_PRICE' } });
    expect(c.mileage).toEqual({ value: null, provenance: 'missing', evidence: expect.objectContaining({ locator: '[2].trackingAttributes[name=odometer].value' }) });

    expect(d.priceCents).toMatchObject({ value: null, provenance: 'missing', evidence: { locator: '[3].pricing.dprice[typeClass=internetPrice].value' } });
    expect(d.priceCents.evidence?.snippet).toBeUndefined();
  });
});

describe('the normalizers on the values Dealer.com pages carry', () => {
  it('reads a price only when the text is one', () => {
    expect(normalizePrice('$11,890', at).field.value).toBe(1189000);
    expect(normalizePrice('53112', at).field.value).toBe(5311200);
    expect(normalizePrice('0', at)).toMatchObject({ field: { value: null, provenance: 'missing' }, issue: 'ZERO_PRICE' });
    expect(normalizePrice('$0', at)).toMatchObject({ field: { value: null }, issue: 'ZERO_PRICE' });
    expect(normalizePrice('PLEASE_CALL', at)).toMatchObject({ field: { value: null, provenance: 'missing' }, issue: 'CALL_FOR_PRICE' });
    expect(normalizePrice('Call for price', at)).toMatchObject({ field: { value: null }, issue: 'CALL_FOR_PRICE' });
    expect(normalizePrice('', at)).toMatchObject({ field: { value: null }, issue: 'MISSING_PRICE' });
    expect(normalizePrice(undefined, at)).toMatchObject({ field: { value: null }, issue: 'MISSING_PRICE' });
  });

  it('reads the mileage, the condition, and does not guess an availability from "live"', () => {
    expect(normalizeMileage('100879', at)).toMatchObject({ value: 100879, provenance: 'observed' });
    expect(normalizeMileage('100,879 miles', at)).toMatchObject({ value: 100879, provenance: 'observed' });
    expect(normalizeMileage(undefined, at)).toMatchObject({ value: null, provenance: 'missing' });
    expect(normalizeCondition('Pre-Owned', at).value).toBe('USED');
    expect(normalizeCondition('used', at).value).toBe('USED');
    expect(normalizeCondition('New', at).value).toBe('NEW');
    expect(normalizeCondition('Certified Pre-Owned', at).value).toBe('CERTIFIED');
    // "live" is the site's word for a published record, not one the availability rule knows, and the Dealer.com
    // config's value map names only the in-transit word (inv-in-transit-status): "live" stays UNKNOWN either way.
    expect(normalizeAvailability('live', at).value).toBe('UNKNOWN');
    expect(Object.keys(DEALER_COM.availabilityValues as object)).not.toContain('live');
  });
});
