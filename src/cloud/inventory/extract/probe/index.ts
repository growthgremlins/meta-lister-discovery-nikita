import { fetcherVia } from '../../fetch/fetcher.js';
import { FetchError, parseRobots, PRODUCT_TOKEN, robotsAllows, type Clock, type SafeFetcher } from '../../fetch/index.js';
import type { ExtractionError, ExtractionResult, FetchedPage, InventoryRunContext, InventorySource, WebsiteStructuredConfig } from '../../model.js';
import { cutText } from '../../normalize/index.js';
import { jsonLdBlocks, microdataItems } from '../html.js';
import { runInventorySource, stopsTheRun, toExtractionError } from '../run.js';
import { DEFAULT_VDP_PATTERN, parseSitemap, robotsSitemaps } from '../sitemap.js';
import { parseHtml } from '../adapters/html/dom.js';

/*
 * The source probe: what staff run on a dealership's site before adding it as a source. It reads robots.txt, the
 * home page, the sitemaps and a few vehicle pages, and reports what it found: whether robots.txt lets this crawler
 * in, which sitemaps there are and how many vehicle pages they list, and whether a sample vehicle page carries
 * schema.org vehicle data (JSON-LD or microdata).
 *
 * When a sample page has that data, it suggests a website_structured config. Otherwise it says UNSUPPORTED_SOURCE
 * with the precise reason and, where it applies, a hint of what staff could configure by hand (website_html for
 * plain HTML pages, website_json for a public endpoint the site's own script calls). It never writes an HTML or JSON
 * config: those are written by staff who looked at the site, never guessed.
 *
 * Every request goes through the safe fetcher, inside one extraction run (runInventorySource): robots rules, the
 * polite delay, the page budget and challenge detection all apply. The probe stops at a bot challenge, a refusal or a
 * site that asks it to back off, and never works around one. It never runs the site's scripts and never reads the
 * endpoint it names. It writes nothing.
 */

/** Vehicle pages read for structured data. */
export const PROBE_SAMPLE_SIZE = 3;
/** Sitemaps (indexes included) read at most. */
export const PROBE_MAX_SITEMAPS = 20;
/** Sitemap index nesting followed: index -> index -> index -> urlset, as the structured adapter does. */
const MAX_SITEMAP_DEPTH = 3;
/** The probe's own page budget: robots.txt, the home page, the sitemaps and the sample pages. */
const PROBE_MAX_PAGES = 2 + PROBE_MAX_SITEMAPS + PROBE_SAMPLE_SIZE;
const PROBE_DELAY_MS = 1000;
/** Below this much visible text, a home page that has scripts is a script shell. */
const SHELL_TEXT_LIMIT = 200;
const MAX_ENDPOINTS = 5;
const VEHICLE_TYPES = new Set(['car', 'vehicle', 'motorcycle', 'motorizedbicycle', 'busorcoach']);

export interface ProbeOptions {
  fetcher: SafeFetcher;
  /** The dealership's site, http or https: its host is the one host the probe contacts. */
  siteUrl: string;
  clock?: Clock;
  signal?: AbortSignal;
  /** The site is read through this dealership box (a source whose collector is BOX): every request goes to its agent. */
  via?: { deviceId: string };
}

export type RobotsStatus = 'ALLOWS' | 'MISSING' | 'DISALLOWS_SITE' | 'UNREADABLE' | 'NOT_CHECKED';

export interface HomePage {
  url: string;
  /** It has scripts and almost no text of its own: its content is rendered by JavaScript. */
  scriptShell: boolean;
  /** It draws on a <canvas>. */
  canvas: boolean;
  /** Same-site inventory-like addresses its inline scripts name (path only), as candidates for staff to look at. */
  endpoints: string[];
}

export interface ProbeSample {
  url: string;
  structuredData: 'JSON_LD' | 'MICRODATA' | 'NONE' | 'UNREADABLE';
  detail?: string;
}

export type UnsupportedCode =
  | 'INVALID_SITE_URL'
  | 'ROBOTS_DISALLOWED'
  | 'ROBOTS_UNREADABLE'
  | 'CHALLENGE_PAGE'
  | 'AUTH_REQUIRED'
  | 'FETCH_FAILED'
  | 'NO_SITEMAP'
  | 'NO_VDP_URLS'
  | 'NO_STRUCTURED_DATA'
  | 'JS_RENDERED'
  | 'JS_ONLY_NO_ENDPOINT';

/** What staff could configure by hand for a site the probe cannot configure itself. */
export interface ProbeHint {
  kind: 'website_html' | 'website_json';
  detail: string;
}

export type ProbeOutcome =
  /** config is a website_structured config as stored (WebsiteStructuredConfigSchema input); listingPaths is left to its default. */
  | { result: 'SUPPORTED'; kind: 'website_structured'; config: Pick<WebsiteStructuredConfig, 'maxPages' | 'minDelayMs'>; notes?: string[] }
  | { result: 'UNSUPPORTED_SOURCE'; code: UnsupportedCode; reason: string; hints: ProbeHint[] };

export interface ProbeReport {
  siteUrl: string;
  robots: { status: RobotsStatus; url: string | null; sitemaps: string[]; detail?: string };
  home: HomePage | null;
  /** The sitemaps read, in the order read. */
  sitemaps: string[];
  /** Distinct vehicle-page addresses on the site's host in those sitemaps (DEFAULT_VDP_PATTERN). */
  vdpCount: number;
  samples: ProbeSample[];
  /** A sample vehicle page has JSON-LD vehicle data. */
  jsonLd: boolean;
  /** Requests made through the safe fetcher (robots.txt read as a page included). */
  pagesFetched: number;
  /** Per-address problems met on the way, as the extraction run would report them. */
  errors: ExtractionError[];
  notes: string[];
  outcome: ProbeOutcome;
}

type Got = { page: FetchedPage } | { error: ExtractionError; cause: unknown };

/** Thrown inside the probe to end it with an outcome. */
class Stop {
  constructor(
    readonly code: UnsupportedCode,
    readonly reason: string,
  ) {}
}

function typesOf(node: Record<string, unknown>): string[] {
  const raw = node['@type'];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().replace(/^https?:\/\/schema\.org\//i, '').toLowerCase());
}

/** True when a structured-data value holds a vehicle the structured adapter reads: Car, Vehicle, or a Product with an Offer. */
export function hasVehicleData(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (Array.isArray(value)) return value.some((v) => hasVehicleData(v, depth + 1));
  if (value === null || typeof value !== 'object') return false;
  const node = value as Record<string, unknown>;
  const types = typesOf(node);
  if (types.some((t) => VEHICLE_TYPES.has(t))) return true;
  if (types.includes('product') && node['offers'] !== null && typeof node['offers'] === 'object') return true;
  return ['@graph', 'mainEntity', 'itemListElement', 'item', 'itemOffered'].some((key) => key in node && hasVehicleData(node[key], depth + 1));
}

/** Text a visitor never reads: what a script shell holds before its scripts run. */
const HIDDEN_TEXT: ReadonlySet<string> = new Set(['script', 'style', 'noscript', 'template']);

/** The home page's shape: a script shell, a canvas, and inventory-like addresses named in its inline scripts. */
export function analyseHomePage(html: string, url: string): HomePage {
  const root = parseHtml(html);
  const scripts = root.querySelectorAll('script');
  const inline = scripts.filter((s) => s.getAttribute('src') === undefined && !/json/i.test(s.getAttribute('type') ?? ''));
  const body = root.querySelector('body') ?? root;
  const text = body.textWithout(HIDDEN_TEXT).replace(/\s+/g, ' ').trim();
  const host = new URL(url).host;
  const endpoints: string[] = [];
  for (const script of inline) {
    for (const m of script.textContent.matchAll(/(['"`])((?:https?:\/\/[^'"`\s/]+)?\/(?!\/)[^'"`\s]*)\1/g)) {
      let at: URL;
      try {
        at = new URL(m[2]!, url);
      } catch {
        continue;
      }
      if (at.host !== host) continue;
      const p = at.pathname;
      const inventoryLike = /(?:^|\/)(?:api|graphql|inventory|vehicles?|listings?|search)(?:\/|$|\.json)/i.test(p) || /\.json$/i.test(p);
      if (!inventoryLike || /\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?)$/i.test(p)) continue;
      if (!endpoints.includes(p) && endpoints.length < MAX_ENDPOINTS) endpoints.push(p);
    }
  }
  return { url, scriptShell: scripts.length > 0 && text.length < SHELL_TEXT_LIMIT, canvas: root.querySelector('canvas') !== null, endpoints };
}

function classify(html: string): ProbeSample['structuredData'] {
  if (jsonLdBlocks(html).some((b) => 'value' in b && hasVehicleData(b.value))) return 'JSON_LD';
  if (microdataItems(html).some((item) => hasVehicleData(item))) return 'MICRODATA';
  return 'NONE';
}

function absent(cause: unknown): number | null {
  return cause instanceof FetchError && cause.code === 'HTTP_ERROR' && (cause.status === 404 || cause.status === 410) ? cause.status : null;
}

/** The outcome code for a fetch failure after which the probe must not request anything more. */
function stopCode(error: ExtractionError): UnsupportedCode {
  if (error.code === 'CHALLENGE_PAGE') return 'CHALLENGE_PAGE';
  if (error.code === 'AUTH_REQUIRED') return 'AUTH_REQUIRED';
  if (error.code === 'NOT_ALLOWED_BY_ROBOTS') return 'ROBOTS_DISALLOWED';
  return 'FETCH_FAILED';
}

function stopReason(error: ExtractionError): string {
  const what = error.url ?? 'the site';
  if (error.code === 'CHALLENGE_PAGE') return `${what} answered with a bot challenge (${error.detail}); the probe stopped and does not work around it`;
  if (error.code === 'AUTH_REQUIRED') return `${what} refused access (${error.detail}); the probe stopped`;
  return `${what} could not be read (${error.detail}); the probe stopped`;
}

class Probe {
  private readonly report: ProbeReport;
  private readonly origin: string;

  constructor(
    private readonly ctx: InventoryRunContext<unknown>,
    private readonly site: URL,
  ) {
    this.origin = site.origin;
    this.report = {
      siteUrl: site.href,
      robots: { status: 'NOT_CHECKED', url: null, sitemaps: [] },
      home: null,
      sitemaps: [],
      vdpCount: 0,
      samples: [],
      jsonLd: false,
      pagesFetched: 0,
      errors: [],
      notes: [],
      outcome: { result: 'UNSUPPORTED_SOURCE', code: 'FETCH_FAILED', reason: 'the probe did not finish', hints: [] },
    };
  }

  async run(): Promise<ProbeReport> {
    try {
      this.report.outcome = await this.steps();
    } catch (stop) {
      if (!(stop instanceof Stop)) throw stop;
      this.report.outcome = { result: 'UNSUPPORTED_SOURCE', code: stop.code, reason: stop.reason, hints: [] };
    }
    return this.report;
  }

  /** One request through the run's safe fetcher. A failure that ends the run throws Stop. */
  private async get(url: string, accept: string): Promise<Got> {
    if (this.ctx.signal.aborted) throw new Stop('FETCH_FAILED', `the probe was cancelled before ${url} was requested`);
    this.report.pagesFetched++;
    try {
      return { page: await this.ctx.fetchPage(url, { accept }) };
    } catch (cause) {
      const error = toExtractionError(cause, url);
      if (stopsTheRun(error, cause)) {
        this.report.errors.push(error);
        throw new Stop(stopCode(error), stopReason(error));
      }
      return { error, cause };
    }
  }

  private async steps(): Promise<ProbeOutcome> {
    const named = await this.readRobots();
    await this.readHome();
    const found = await this.readSitemaps(named);
    const samples = await this.readSamples(found.vdps);
    if (samples.some((s) => s.structuredData === 'JSON_LD' || s.structuredData === 'MICRODATA')) return this.supported(found.vdps.length);
    return this.unsupported(found, samples);
  }

  private async readRobots(): Promise<string[]> {
    const url = `${this.origin}/robots.txt`;
    this.report.robots.url = url;
    let got: Got;
    try {
      got = await this.get(url, 'text/plain');
    } catch (stop) {
      if (stop instanceof Stop) this.report.robots.status = 'UNREADABLE';
      throw stop;
    }
    if ('page' in got) {
      const robots = parseRobots(got.page.body, PRODUCT_TOKEN);
      const named = this.resolve(robotsSitemaps(got.page.body), url, 'robots.txt');
      this.report.robots.sitemaps = named;
      if (!robotsAllows(robots, this.site.pathname + this.site.search)) {
        this.report.robots.status = 'DISALLOWS_SITE';
        throw new Stop('ROBOTS_DISALLOWED', `robots.txt disallows ${this.site.pathname} for this crawler (${PRODUCT_TOKEN}); the probe requested nothing else`);
      }
      this.report.robots.status = 'ALLOWS';
      return named;
    }
    const missing = absent(got.cause);
    if (missing !== null) {
      this.report.robots.status = 'MISSING';
      this.report.robots.detail = `robots.txt answered ${missing}`;
      return [];
    }
    this.report.errors.push(got.error);
    const cause = got.cause;
    if (cause instanceof FetchError && cause.code === 'ROBOTS_DISALLOWED') {
      if (/could not be read/.test(cause.detail)) {
        this.report.robots.status = 'UNREADABLE';
        this.report.robots.detail = cause.detail;
        throw new Stop('ROBOTS_UNREADABLE', `robots.txt could not be read (${cause.detail}); the probe requested nothing else`);
      }
      this.report.robots.status = 'DISALLOWS_SITE';
      this.report.robots.detail = cause.detail;
      throw new Stop('ROBOTS_DISALLOWED', `robots.txt disallows this crawler (${PRODUCT_TOKEN}) even robots.txt itself; the probe requested nothing else`);
    }
    // robots.txt is there but not a robots file (an HTML page, for example): the fetcher applies what it could read.
    this.report.robots.status = 'UNREADABLE';
    this.report.robots.detail = got.error.detail ?? got.error.code;
    return [];
  }

  private async readHome(): Promise<void> {
    const got = await this.get(this.site.href, 'text/html');
    if ('error' in got) {
      this.report.errors.push(got.error);
      this.report.notes.push(`the home page ${this.site.href} could not be read (${got.error.detail})`);
      return;
    }
    this.report.home = analyseHomePage(got.page.body, got.page.url);
  }

  /** Sitemap addresses named in a document, resolved against it; the invalid ones are one error. */
  private resolve(names: string[], at: string, subject: string): string[] {
    const out: string[] = [];
    let invalid = 0;
    for (const name of names) {
      try {
        const u = new URL(name, at).href;
        if (!out.includes(u)) out.push(u);
      } catch {
        invalid++;
      }
    }
    if (invalid > 0) this.report.errors.push({ code: 'PARSE_FAILED', url: at, detail: `${subject} names ${invalid} sitemap address(es) that are not valid URLs` });
    return out;
  }

  private async readSitemaps(named: string[]): Promise<{ vdps: string[]; pages: number; noSitemap?: string; failed: boolean }> {
    const pages = new Set<string>();
    const seen = new Set<string>();
    let failed = false;
    let noSitemap: string | undefined;

    const readOne = async (map: string, depth: number, fallback: boolean): Promise<void> => {
      if (seen.has(map)) return;
      seen.add(map);
      if (this.report.sitemaps.length >= PROBE_MAX_SITEMAPS) {
        failed = true;
        this.report.notes.push(`the probe reads at most ${PROBE_MAX_SITEMAPS} sitemaps; ${map} and any after it were not read, so the vehicle page count is a lower bound`);
        return;
      }
      const got = await this.get(map, 'application/xml');
      if ('error' in got) {
        const status = absent(got.cause);
        if (fallback && status !== null) {
          const robots = this.report.robots.status === 'MISSING' ? (this.report.robots.detail ?? 'robots.txt is missing') : 'robots.txt names no sitemap';
          noSitemap = `${robots} and /sitemap.xml answered ${status}`;
          return;
        }
        failed = true;
        this.report.errors.push(got.error);
        return;
      }
      this.report.sitemaps.push(got.page.url);
      const parsed = parseSitemap(got.page.body, got.page.contentType);
      if (parsed.type === 'invalid') {
        failed = true;
        this.report.errors.push({ code: 'PARSE_FAILED', url: got.page.url, detail: parsed.detail });
        return;
      }
      if (parsed.type === 'urlset') {
        for (const loc of parsed.urls) {
          try {
            const u = new URL(loc, got.page.url);
            if (u.host === this.site.host && (u.protocol === 'http:' || u.protocol === 'https:')) pages.add(u.href);
          } catch {
            // An address no parser accepts lists no page.
          }
        }
        return;
      }
      if (depth >= MAX_SITEMAP_DEPTH) {
        failed = true;
        this.report.errors.push({ code: 'PARSE_FAILED', url: got.page.url, detail: `sitemap index nested more than ${MAX_SITEMAP_DEPTH} deep` });
        return;
      }
      for (const child of this.resolve(parsed.sitemaps, got.page.url, 'the sitemap index')) await readOne(child, depth + 1, false);
    };

    if (named.length > 0) {
      for (const map of named) await readOne(map, 0, false);
    } else {
      await readOne(`${this.origin}/sitemap.xml`, 0, true);
    }
    const test = new RegExp(DEFAULT_VDP_PATTERN.source, DEFAULT_VDP_PATTERN.flags.replace(/[gy]/g, ''));
    const vdps = [...pages].filter((p) => {
      const u = new URL(p);
      return test.test(u.pathname + u.search);
    });
    this.report.vdpCount = vdps.length;
    const out: { vdps: string[]; pages: number; noSitemap?: string; failed: boolean } = { vdps, pages: pages.size, failed };
    if (noSitemap !== undefined) out.noSitemap = noSitemap;
    return out;
  }

  private async readSamples(vdps: string[]): Promise<ProbeSample[]> {
    for (const url of vdps.slice(0, PROBE_SAMPLE_SIZE)) {
      const got = await this.get(url, 'text/html');
      if ('error' in got) {
        this.report.errors.push(got.error);
        this.report.samples.push({ url, structuredData: 'UNREADABLE', detail: got.error.detail ?? got.error.code });
        continue;
      }
      const structuredData = classify(got.page.body);
      if (structuredData === 'JSON_LD') this.report.jsonLd = true;
      this.report.samples.push({ url, structuredData });
    }
    return this.report.samples;
  }

  /** A website_structured config sized for this site: robots.txt, the sitemaps and every vehicle page, with room. */
  private supported(vdpCount: number): ProbeOutcome {
    const needed = 1 + this.report.sitemaps.length + vdpCount;
    const maxPages = Math.min(1000, Math.ceil(needed * 1.5) + 10);
    const outcome: ProbeOutcome = { result: 'SUPPORTED', kind: 'website_structured', config: { maxPages, minDelayMs: PROBE_DELAY_MS } };
    if (needed > 1000) outcome.notes = [`a run needs about ${needed} pages and a source allows at most 1000, so a run of this site is incomplete`];
    return outcome;
  }

  private unsupported(found: { vdps: string[]; pages: number; noSitemap?: string; failed: boolean }, samples: ProbeSample[]): ProbeOutcome {
    const home = this.report.home;
    const hints: ProbeHint[] = [];
    if (home !== null && home.endpoints.length > 0) {
      hints.push({
        kind: 'website_json',
        detail: `the home page's own script calls ${home.endpoints.join(', ')}; staff can check whether that is a public inventory endpoint and write a website_json config for it: endpoint.url (a path on this site), pagination, itemsPath and fields`,
      });
    }
    const out = (code: UnsupportedCode, reason: string, withHtml: boolean): ProbeOutcome => {
      if (withHtml && home !== null && !home.scriptShell) {
        hints.unshift({ kind: 'website_html', detail: 'the pages are server-rendered HTML; staff can write a website_html config for this site: search (the results page path and its paging), card (the selector of one car and its fields) and vdp (fields on the car page)' });
      }
      return { result: 'UNSUPPORTED_SOURCE', code, reason, hints };
    };

    if (home !== null && home.scriptShell) {
      const drawn = home.canvas ? 'draws its content on a <canvas> by script' : 'is a script shell with almost no content of its own';
      if (home.endpoints.length > 0) {
        return out('JS_RENDERED', `the home page ${drawn}, rendered from ${home.endpoints.join(', ')}; the probe does not run scripts or read that endpoint`, false);
      }
      return out('JS_ONLY_NO_ENDPOINT', `the home page ${drawn} and names no public inventory endpoint, and ${this.structuredSays(found, samples)}; reading it would take a browser`, false);
    }
    if (found.noSitemap !== undefined) return out('NO_SITEMAP', found.noSitemap, true);
    if (found.vdps.length === 0) {
      if (found.failed) return out('FETCH_FAILED', `the sitemaps could not all be read (${this.firstError()}), and the ones read list no vehicle page`, true);
      return out('NO_VDP_URLS', `the sitemaps list ${found.pages} page addresses on this site and none matches the vehicle page pattern ${String(DEFAULT_VDP_PATTERN)}`, true);
    }
    if (samples.every((s) => s.structuredData === 'UNREADABLE')) {
      return out('FETCH_FAILED', `none of the ${samples.length} sampled vehicle pages could be read (${this.firstError()})`, false);
    }
    return out('NO_STRUCTURED_DATA', `none of the ${samples.length} sampled vehicle pages has schema.org Car, Vehicle or Product data (JSON-LD or microdata)`, true);
  }

  private structuredSays(found: { vdps: string[]; noSitemap?: string }, samples: ProbeSample[]): string {
    if (found.noSitemap !== undefined) return found.noSitemap;
    if (found.vdps.length === 0) return 'its sitemaps list no vehicle page';
    return `none of the ${samples.length} sampled vehicle pages has schema.org vehicle data`;
  }

  private firstError(): string {
    const e = this.report.errors[0];
    return e === undefined ? 'no detail' : cutText(`${e.url ?? ''}: ${e.detail ?? e.code}`, 200);
  }
}

/**
 * Probes one dealership site through the safe fetcher and reports what source config it supports. Never throws for a
 * site's answers; a site URL that is not http(s) is INVALID_SITE_URL without any request.
 */
export async function probeSite(options: ProbeOptions): Promise<ProbeReport> {
  let site: URL | null = null;
  try {
    site = new URL(options.siteUrl);
  } catch {
    site = null;
  }
  if (site === null || (site.protocol !== 'http:' && site.protocol !== 'https:')) {
    return {
      siteUrl: options.siteUrl,
      robots: { status: 'NOT_CHECKED', url: null, sitemaps: [] },
      home: null,
      sitemaps: [],
      vdpCount: 0,
      samples: [],
      jsonLd: false,
      pagesFetched: 0,
      errors: [],
      notes: [],
      outcome: { result: 'UNSUPPORTED_SOURCE', code: 'INVALID_SITE_URL', reason: 'the site URL is not an http or https address', hints: [] },
    };
  }
  const at = site;
  let report: ProbeReport | null = null;
  // The probe runs as one extraction run, so every request it makes passes the safe fetcher's rules.
  const adapter: InventorySource<unknown> = {
    kind: 'website_structured',
    validateConfig: () => ({ ok: true, config: { maxPages: PROBE_MAX_PAGES, minDelayMs: PROBE_DELAY_MS } }),
    async run(ctx): Promise<ExtractionResult> {
      report = await new Probe(ctx, at).run();
      return { vehicles: [], errors: report.errors, pagesFetched: report.pagesFetched, complete: true };
    },
  };
  await runInventorySource(adapter, {
    fetcher: options.via ? fetcherVia(options.fetcher, options.via.deviceId) : options.fetcher,
    ...(options.clock ? { clock: options.clock } : {}),
    // A probe belongs to no tenant's source yet and writes nothing; these identifiers only label the run.
    source: { sourceId: 'probe', tenantId: 'probe', dealershipId: 'probe', kind: 'website_structured', baseUrl: at.href },
    config: {},
    runId: `probe:${at.host}`,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return report!;
}
