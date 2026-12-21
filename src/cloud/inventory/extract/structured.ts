import { FetchError } from '../fetch/index.js';
import {
  observed,
  VEHICLE_FIELDS,
  WebsiteStructuredConfigSchema,
  type ExtractedVehicle,
  type ExtractionError,
  type ExtractionResult,
  type FetchedPage,
  type InventoryRunContext,
  type InventorySource,
  type NormalizedVehicle,
  type RawEvidence,
  type WebsiteStructuredConfig,
} from '../model.js';
import {
  cutText,
  normalizeAvailability,
  normalizeColor,
  normalizeCondition,
  normalizeDescription,
  normalizeFeatures,
  normalizeMileage,
  normalizePhotos,
  normalizePrice,
  normalizeText,
  normalizeVin,
  normalizeYear,
  type Where,
} from '../normalize/index.js';
import { jsonLdBlocks, microdataItems } from './html.js';
import { stopsTheRun, toExtractionError } from './run.js';
import { DEFAULT_VDP_PATTERN, parseSitemap, robotsSitemaps } from './sitemap.js';

/*
 * The website_structured adapter. It finds the dealership's vehicle pages through its sitemaps (the Sitemap lines of
 * robots.txt, else /sitemap.xml; sitemap indexes followed), keeps the addresses on the source's host that match the
 * vehicle-page pattern, and reads each page's schema.org data: JSON-LD Car, Vehicle, or Product with an Offer, and
 * microdata when a page has no JSON-LD vehicle. Every fetch goes through ctx.fetchPage (the safe fetcher). A source
 * with no sitemap, no vehicle pages in it, or no structured data on any of them is UNSUPPORTED_SOURCE with the reason.
 */

export interface StructuredSourceOptions {
  /** Tested on each sitemap address's path and query. Default DEFAULT_VDP_PATTERN. */
  vdpPattern?: RegExp;
}

/** Sitemap index nesting followed: index -> index -> index -> urlset. */
const MAX_SITEMAP_DEPTH = 3;
const VEHICLE_TYPES = new Set(['car', 'vehicle', 'motorcycle', 'motorizedbicycle', 'busorcoach']);

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

function typesOf(node: Node): string[] {
  const raw = node['@type'];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((t): t is string => typeof t === 'string').map((t) => t.replace(/^.*[/#:]/, '').toLowerCase());
}

/** A property's value with its locator; the first entry of an array value, with "[0]" in the locator. */
function prop(node: Node | undefined, path: string, name: string): { raw: unknown; at: string } {
  const at = `${path}.${name}`;
  const raw = node?.[name];
  if (Array.isArray(raw)) {
    const i = raw.findIndex((v) => v !== null && v !== undefined && v !== '');
    return i < 0 ? { raw: undefined, at } : { raw: raw[i], at: `${at}[${i}]` };
  }
  return { raw, at };
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

interface Candidate {
  node: Node;
  path: string;
  /** The offer that prices the vehicle: its own offers, or the Offer whose itemOffered it is. */
  offer?: { node: Node; path: string };
  product: boolean;
}

function ownOffer(node: Node, path: string): Candidate['offer'] {
  const { raw, at } = prop(node, path, 'offers');
  return isNode(raw) ? { node: raw, path: at } : undefined;
}

/** Vehicle nodes in one structured-data value: top level, arrays, @graph, item lists, main entities and Offer.itemOffered. */
function collect(value: unknown, path: string, out: Candidate[], offer?: Candidate['offer'], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => collect(v, `${path}[${i}]`, out, offer, depth + 1));
    return;
  }
  if (!isNode(value)) return;
  const types = typesOf(value);
  if (types.some((t) => VEHICLE_TYPES.has(t))) {
    out.push({ node: value, path, offer: offer ?? ownOffer(value, path), product: false });
    return;
  }
  if (types.includes('product') && (offer || isNode(prop(value, path, 'offers').raw))) {
    out.push({ node: value, path, offer: offer ?? ownOffer(value, path), product: true });
    return;
  }
  if (types.includes('offer') || types.includes('aggregateoffer')) {
    collect(value['itemOffered'], `${path}.itemOffered`, out, { node: value, path }, depth + 1);
  }
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item']) {
    if (key in value) collect(value[key], `${path}.${key}`, out, undefined, depth + 1);
  }
}

function sameAddress(a: unknown, pageUrls: readonly string[]): boolean {
  if (typeof a !== 'string' || a.trim() === '') return false;
  const norm = (s: string, base?: string) => {
    try {
      const u = new URL(s, base);
      u.hash = '';
      return u.href.replace(/\/$/, '');
    } catch {
      return null;
    }
  };
  const target = norm(a.trim(), pageUrls[0]);
  return target !== null && pageUrls.some((p) => norm(p) === target);
}

type PageVehicle = { candidate: Candidate } | { error: string; noStructuredData: boolean };

/** The one vehicle a page describes, or why there is none. */
function pageVehicle(body: string, pageUrls: readonly string[]): PageVehicle {
  const blocks = jsonLdBlocks(body);
  let found: Candidate[] = [];
  for (const block of blocks) if ('value' in block) collect(block.value, `json-ld[${block.index}]`, found);
  if (found.length === 0) microdataItems(body).forEach((item, i) => collect(item, `microdata[${i}]`, found));
  if (found.some((c) => !c.product)) found = found.filter((c) => !c.product);
  // The same vehicle can appear twice (by @id or VIN); keep its first appearance.
  const seen = new Set<string>();
  found = found.filter((c) => {
    const id = [c.node['@id'], c.node['vehicleIdentificationNumber']].find((v): v is string => typeof v === 'string' && v.trim() !== '');
    if (id === undefined) return true;
    const key = id.trim().toUpperCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (found.length === 1) return { candidate: found[0]! };
  if (found.length > 1) {
    const own = found.filter((c) => [c.node['url'], c.node['@id'], c.offer?.node['url']].some((u) => sameAddress(u, pageUrls)));
    if (own.length === 1) return { candidate: own[0]! };
    const why = own.length === 0 ? 'none is for this address (no url or @id names it)' : `${own.length} name this address`;
    return { error: `${found.length} vehicles on the page and ${why}`, noStructuredData: false };
  }
  const broken = blocks.flatMap((b) => ('error' in b ? [b.error] : []));
  const none = 'no schema.org Car, Vehicle or Product data on the page (JSON-LD or microdata)';
  return { error: broken.length > 0 ? `${broken.join('; ')}; ${none}` : none, noStructuredData: true };
}

function textList(raw: unknown): unknown[] {
  return raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
}

/** additionalProperty entries as feature text: "Name" for a yes/true/valueless entry, "Name: value" otherwise. */
function featureList(raw: unknown): string[] {
  const out: string[] = [];
  for (const entry of textList(raw)) {
    if (typeof entry === 'string') {
      out.push(entry);
      continue;
    }
    if (!isNode(entry)) continue;
    const name = typeof entry['name'] === 'string' ? entry['name'].trim() : '';
    if (name === '') continue;
    const value = Array.isArray(entry['value']) ? entry['value'][0] : entry['value'];
    if (value === undefined || value === null || value === true || (typeof value === 'string' && /^\s*(?:yes|y|true|included|standard)?\s*$/i.test(value))) {
      out.push(name);
    } else if (value === false || (typeof value === 'string' && /^\s*(?:no|n|false|none|not included)\s*$/i.test(value))) {
      continue;
    } else if (typeof value === 'string' || typeof value === 'number') {
      out.push(`${name}: ${String(value).trim()}`);
    }
  }
  return out;
}

function imageList(raw: unknown): string[] {
  return textList(raw).flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (isNode(entry)) {
      const url = [entry['url'], entry['contentUrl']].find((u): u is string => typeof u === 'string' && u.trim() !== '');
      return url ? [url] : [];
    }
    return [];
  });
}

/** The name of a Brand/Organization, or the text itself. */
function named(node: Node, path: string, name: string): { raw: unknown; at: string } {
  const p = prop(node, path, name);
  if (isNode(p.raw)) return prop(p.raw, p.at, 'name');
  return p;
}

function normalizeCandidate(c: Candidate, pageUrl: string, now: Date): NormalizedVehicle {
  const { node, path } = c;
  const offerPath = c.offer?.path ?? `${path}.offers`;
  const offer = c.offer?.node;
  const where = (at: string): Where => ({ url: pageUrl, locator: at });
  const first = (...options: Array<{ raw: unknown; at: string }>) => options.find((o) => present(o.raw)) ?? options[0]!;

  const vin = prop(node, path, 'vehicleIdentificationNumber');
  const sku = first(prop(node, path, 'sku'), prop(offer, offerPath, 'sku'));
  const year = first(prop(node, path, 'vehicleModelDate'), prop(node, path, 'modelDate'));
  const make = first(named(node, path, 'brand'), named(node, path, 'manufacturer'));
  const model = named(node, path, 'model');
  const condition = first(prop(node, path, 'itemCondition'), prop(offer, offerPath, 'itemCondition'));
  const odometer = prop(node, path, 'mileageFromOdometer');
  const mileage = isNode(odometer.raw) ? { ...prop(odometer.raw, odometer.at, 'value'), unit: odometer.raw['unitCode'] } : { ...odometer, unit: undefined };
  let price = prop(offer, offerPath, 'price');
  let currency = prop(offer, offerPath, 'priceCurrency').raw;
  const spec = offer?.['priceSpecification'];
  if (!present(price.raw) && isNode(spec)) {
    price = prop(spec, `${offerPath}.priceSpecification`, 'price');
    currency = spec['priceCurrency'] ?? currency;
  }
  const photos = { raw: node['image'], at: `${path}.image` };

  return {
    vin: normalizeVin(vin.raw, where(vin.at)).field,
    stockNumber: normalizeText(sku.raw, where(sku.at)),
    year: normalizeYear(year.raw, where(year.at), now),
    make: normalizeText(make.raw, where(make.at)),
    model: normalizeText(model.raw, where(model.at)),
    trim: normalizeText(prop(node, path, 'vehicleConfiguration').raw, where(prop(node, path, 'vehicleConfiguration').at)),
    condition: normalizeCondition(condition.raw, where(condition.at)),
    mileage: normalizeMileage(mileage.raw, where(mileage.at), mileage.unit),
    priceCents: normalizePrice(price.raw, where(price.at), currency).field,
    features: normalizeFeatures(featureList(node['additionalProperty']), where(`${path}.additionalProperty`)),
    description: normalizeDescription(prop(node, path, 'description').raw, where(prop(node, path, 'description').at)),
    exteriorColor: normalizeColor(prop(node, path, 'color').raw, where(prop(node, path, 'color').at)),
    interiorColor: normalizeColor(prop(node, path, 'vehicleInteriorColor').raw, where(prop(node, path, 'vehicleInteriorColor').at)),
    photos: normalizePhotos(imageList(photos.raw), where(photos.at)),
    sourceUrl: observed(pageUrl, { url: pageUrl }),
    availability: normalizeAvailability(prop(offer, offerPath, 'availability').raw, where(prop(offer, offerPath, 'availability').at)),
    observedAt: now.toISOString(),
  };
}

/**
 * The record's identity on this source: its VIN when valid, else its stock number, else its page path. Two pages for
 * one VIN (the same car listed twice) give two records with the same key in one run; the adapter keeps both, with their
 * evidence, and sync decides between them (DUPLICATE_IN_SOURCE).
 */
function sourceKeyOf(vehicle: NormalizedVehicle, pageUrl: string): string {
  if (vehicle.vin.value !== null) return vehicle.vin.value;
  if (vehicle.stockNumber.value !== null) return `stock:${vehicle.stockNumber.value}`;
  const u = new URL(pageUrl);
  return `url:${u.pathname}${u.search}`;
}

function rawEvidence(vehicle: NormalizedVehicle, page: FetchedPage): RawEvidence {
  const snippets: RawEvidence['snippets'] = {};
  for (const name of VEHICLE_FIELDS) {
    const snippet = vehicle[name].evidence?.snippet;
    if (snippet !== undefined) snippets[name] = snippet;
  }
  return { urls: [page.url], pageSha256: page.sha256, snippets };
}

type Got = { page: FetchedPage } | { error: ExtractionError; cause: unknown };

class StructuredRun {
  private readonly vehicles: ExtractedVehicle[] = [];
  private readonly errors: ExtractionError[] = [];
  private pagesFetched = 0;
  private stopped = false;
  private readonly base: URL;
  private readonly maxPages: number;

  constructor(
    private readonly ctx: InventoryRunContext<WebsiteStructuredConfig>,
    private readonly pattern: RegExp,
  ) {
    this.base = new URL(ctx.source.baseUrl);
    this.maxPages = ctx.config.maxPages;
  }

  /** Records an error; `cause` is the fetch error behind it, when there was one (a 429 stops the run). */
  private fail(error: ExtractionError, cause?: unknown): void {
    this.errors.push(error);
    if (stopsTheRun(error, cause)) this.stopped = true;
  }

  /** One page through the run's fetcher, counted against maxPages. Null when the run must not fetch any more. */
  private async get(url: string, accept: string, unread: () => string): Promise<Got | null> {
    if (this.stopped) return null;
    if (this.ctx.signal.aborted) {
      this.fail({ code: 'FETCH_FAILED', url, detail: `run cancelled; ${unread()}` });
      this.stopped = true;
      return null;
    }
    if (this.pagesFetched >= this.maxPages) {
      this.fail({ code: 'PAGE_LIMIT', url, detail: `stopped at maxPages ${this.maxPages}: ${unread()}` });
      return null;
    }
    this.pagesFetched++;
    let got: Got;
    try {
      got = { page: await this.ctx.fetchPage(url, { accept }) };
    } catch (cause) {
      got = { error: toExtractionError(cause, url), cause };
    }
    // After every request, answered or failed, so a run of failing pages still shows it is alive. A heartbeat that
    // throws ends the run.
    await this.ctx.heartbeat();
    return got;
  }

  private onSource(url: string): URL | null {
    try {
      const u = new URL(url, this.base);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.host !== this.base.host) return null;
      u.hash = '';
      return u;
    } catch {
      return null;
    }
  }

  /**
   * The sitemap addresses a document (robots.txt or a sitemap index) names, resolved against `base`. The ones no URL
   * parser accepts are one PARSE_FAILED for that document: a sitemap the site names but nobody can read leaves the
   * discovery, and so the run, incomplete.
   */
  private resolveNamed(names: readonly string[], base: string, at: string, subject: string, noun: string): string[] {
    const resolved: string[] = [];
    const invalid: string[] = [];
    for (const name of names) {
      try {
        resolved.push(new URL(name, base).href);
      } catch {
        invalid.push(name);
      }
    }
    if (invalid.length > 0) {
      const one = invalid.length === 1;
      const listed = invalid.slice(0, 3).map((s) => JSON.stringify(cutText(s, 100))).join(', ') + (invalid.length > 3 ? ` and ${invalid.length - 3} more` : '');
      this.fail({
        code: 'PARSE_FAILED',
        url: at,
        detail: `${subject} names ${invalid.length} ${noun}${one ? ' that is not a valid URL' : 'es that are not valid URLs'}: ${listed}`,
      });
    }
    return resolved;
  }

  /**
   * The Sitemap lines of robots.txt, where they were read, and what to say about robots.txt when the source turns out
   * to have no sitemap. A missing robots.txt (404, 410) is an answer. One served as a web page is read again as HTML:
   * robots text with the wrong type gives its Sitemap lines, a markup page counts as no robots file. Any other failure
   * is recorded, which leaves the run incomplete. Null when the run must not fetch any more.
   */
  private async readRobots(url: string, unread: () => string): Promise<{ named: string[]; at: string; said: string } | null> {
    const got = await this.get(url, 'text/plain', unread);
    if (got === null) return null;
    if ('page' in got) return { named: robotsSitemaps(got.page.body), at: got.page.url, said: 'robots.txt names no sitemap' };
    if (absent(got.cause)) return { named: [], at: url, said: `robots.txt answered ${(got.cause as FetchError).status}` };
    const served = servedAs(got.cause);
    if (served === 'text/html' || served === 'application/xhtml+xml') {
      const again = await this.get(url, 'text/html', unread);
      if (again === null) return null;
      if ('page' in again) {
        if (/^\s*</.test(again.page.body)) return { named: [], at: again.page.url, said: 'robots.txt is an HTML page, not a robots file,' };
        return { named: robotsSitemaps(again.page.body), at: again.page.url, said: `robots.txt (served as ${served}) names no sitemap` };
      }
      this.fail(again.error, again.cause);
      return { named: [], at: url, said: `robots.txt could not be read (${again.error.detail})` };
    }
    this.fail(got.error, got.cause);
    return { named: [], at: url, said: `robots.txt could not be read (${got.error.detail})` };
  }

  /** The vehicle-page addresses in the source's sitemaps, or why there are none. */
  private async discover(): Promise<{ vdps: string[] } | { unsupported: string }> {
    const origin = this.base.origin;
    const notAll = () => 'the sitemaps were not all read';
    const robots = await this.readRobots(`${origin}/robots.txt`, notAll);
    if (robots === null) return { vdps: [] };

    const pages: string[] = [];
    const seenPages = new Set<string>();
    const seenMaps = new Set<string>();
    // A named sitemap that answers with an ordinary web page (#442: DealerInspire's /dealer-inspire-inventory/geositemap)
    // holds no sitemap addresses. It is skipped when the other sitemaps list vehicle pages; when none do, it stays a
    // failure, so a site serving its only sitemap as a page is never read as a site with no cars.
    const webPages: Array<{ error: ExtractionError; cause: unknown }> = [];
    const read = (body: string, contentType: string | null, at: string, depth: number): Promise<void> | void => {
      const parsed = parseSitemap(body, contentType);
      if (parsed.type === 'invalid') return this.fail({ code: 'PARSE_FAILED', url: at, detail: parsed.detail });
      if (parsed.type === 'urlset') {
        for (const loc of parsed.urls) {
          const u = this.onSource(loc);
          if (u && !seenPages.has(u.href)) {
            seenPages.add(u.href);
            pages.push(u.href);
          }
        }
        return;
      }
      if (depth >= MAX_SITEMAP_DEPTH) return this.fail({ code: 'PARSE_FAILED', url: at, detail: `sitemap index nested more than ${MAX_SITEMAP_DEPTH} deep` });
      return walk(this.resolveNamed(parsed.sitemaps, at, at, 'the sitemap index', 'address'), depth + 1);
    };
    const walk = async (maps: string[], depth: number): Promise<void> => {
      for (const map of maps) {
        if (this.stopped) return;
        if (seenMaps.has(map)) continue;
        seenMaps.add(map);
        const got = await this.get(map, 'application/xml', notAll);
        if (got === null) return;
        if ('error' in got) {
          const served = servedAs(got.cause);
          if (served === 'text/html' || served === 'application/xhtml+xml') webPages.push(got);
          else this.fail(got.error, got.cause);
          continue;
        }
        await read(got.page.body, got.page.contentType, got.page.url, depth);
      }
    };

    if (robots.named.length > 0) {
      await walk(this.resolveNamed(robots.named, origin, robots.at, 'robots.txt', 'sitemap address'), 0);
    } else {
      const fallback = `${origin}/sitemap.xml`;
      seenMaps.add(fallback);
      const got = await this.get(fallback, 'application/xml', notAll);
      if (got === null) return { vdps: [] };
      if ('error' in got) {
        if (absent(got.cause)) {
          const status = (got.cause as FetchError).status;
          return { unsupported: `NO_SITEMAP: ${robots.said} and /sitemap.xml answered ${status}` };
        }
        this.fail(got.error, got.cause);
        return { vdps: [] };
      }
      await read(got.page.body, got.page.contentType, got.page.url, 0);
    }

    const test = new RegExp(this.pattern.source, this.pattern.flags.replace(/[gy]/g, ''));
    const vdps = pages.filter((p) => {
      const u = new URL(p);
      return test.test(u.pathname + u.search);
    });
    if (vdps.length === 0) for (const w of webPages) this.fail(w.error, w.cause);
    if (vdps.length === 0 && this.errors.length === 0) {
      return {
        unsupported: `NO_VDP_URLS: the sitemaps list ${pages.length} page addresses on this site and none matches the vehicle page pattern ${String(this.pattern)}`,
      };
    }
    return { vdps };
  }

  async run(): Promise<ExtractionResult> {
    const found = await this.discover();
    if ('unsupported' in found) return this.result(found.unsupported);
    const { vdps } = found;
    let noStructuredData = 0;
    for (const [i, url] of vdps.entries()) {
      const got = await this.get(url, 'text/html', () => `${vdps.length - i} vehicle pages not read`);
      if (got === null) break;
      if ('error' in got) {
        this.fail(got.error, got.cause);
        if (this.stopped) break;
        continue;
      }
      const page = got.page;
      const read = pageVehicle(page.body, [page.url, url]);
      if ('error' in read) {
        if (read.noStructuredData) noStructuredData++;
        this.fail({ code: 'PARSE_FAILED', url, detail: read.error });
      } else {
        const vehicle = normalizeCandidate(read.candidate, page.url, this.ctx.now());
        const identified =
          vehicle.vin.value !== null ||
          vehicle.vin.evidence?.snippet !== undefined ||
          vehicle.stockNumber.value !== null ||
          vehicle.make.value !== null ||
          vehicle.model.value !== null;
        if (identified) {
          this.vehicles.push({ sourceKey: sourceKeyOf(vehicle, page.url), vehicle, evidence: rawEvidence(vehicle, page) });
        } else {
          this.fail({ code: 'RECORD_INVALID', url, detail: 'the vehicle data on this page has no VIN, stock number, make or model to identify it' });
        }
      }
    }
    if (vdps.length > 0 && noStructuredData === vdps.length && this.vehicles.length === 0) {
      return this.result(`NO_STRUCTURED_DATA: none of the ${vdps.length} vehicle pages has schema.org Car, Vehicle or Product data (JSON-LD or microdata)`);
    }
    return this.result();
  }

  private result(unsupportedReason?: string): ExtractionResult {
    const complete = unsupportedReason === undefined && !this.stopped && this.errors.every((e) => e.code === 'RECORD_INVALID');
    const result: ExtractionResult = { vehicles: this.vehicles, errors: this.errors, pagesFetched: this.pagesFetched, complete };
    if (unsupportedReason !== undefined) result.unsupportedReason = unsupportedReason;
    return result;
  }
}

/** A 404 or 410: the page does not exist, which for robots.txt and /sitemap.xml is an answer, not a failure. */
function absent(cause: unknown): boolean {
  return cause instanceof FetchError && cause.code === 'HTTP_ERROR' && (cause.status === 404 || cause.status === 410);
}

/** The bare media type of a response the fetcher refused for its type, from the fetch error's evidence; else null. */
function servedAs(cause: unknown): string | null {
  if (!(cause instanceof FetchError) || cause.code !== 'BAD_CONTENT_TYPE') return null;
  const type = cause.evidence?.headers?.['content-type'];
  return type === undefined ? null : type.split(';')[0]!.trim().toLowerCase();
}

export function createStructuredSource(options: StructuredSourceOptions = {}): InventorySource<WebsiteStructuredConfig> {
  const pattern = options.vdpPattern ?? DEFAULT_VDP_PATTERN;
  return {
    kind: 'website_structured',
    validateConfig(raw) {
      const parsed = WebsiteStructuredConfigSchema.safeParse(raw ?? {});
      if (parsed.success) return { ok: true, config: parsed.data };
      const problem = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : 'config'}: ${i.message}`).join('; ');
      return { ok: false, problem };
    },
    run: (ctx) => new StructuredRun(ctx, pattern).run(),
  };
}
