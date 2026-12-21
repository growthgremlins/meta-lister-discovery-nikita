/**
 * Store source probe (task str-1-store-source-check): one read-only page load of one dealer vehicle-page URL. It
 * answers one question before any Store listing run: can this browser load this page, and does the page carry the
 * markers that the Market Lister Store build 1.3.0 (DREIDAS/dreidas-market-lister 0d14a5c) needs to show its
 * "Send to Market Lister" button? See docs/ops/STORE_SOURCE_CHECK.md (Gate S1) and
 * 00_COMMAND_CENTER/evidence/store-source-audit/AUDIT.md.
 *
 * What it does, and nothing more:
 *   - one https URL (no credentials in it), checked before any browser starts;
 *   - a throwaway Chromium profile made fresh under the temp folder and deleted afterwards. It is never an account
 *     profile: assertThrowawayProfileDir refuses any path outside the temp folder or with a profiles /
 *     meta-lister-worker / "User Data" segment. No extension is loaded (Playwright's default --disable-extensions
 *     stays in force, and nothing adds one);
 *   - headed by default (the CLI is always headed);
 *   - exactly one navigation (page.goto) with a fixed timeout. No click, no key, no pointer, no form, no scrolling,
 *     no reload, no second attempt. A page that is blocked, challenged or slow is recorded as such and the probe
 *     stops: it never tries to get around a block or a challenge;
 *   - it records the HTTP status of the main document, the NAMES of the markers it found, and a viewport screenshot,
 *     into the evidence folder. It never records cookies, headers, storage or page text (the page is read in the
 *     page itself and only marker names come back). The query string of the URL is not recorded.
 *
 * Verdicts:
 *   ACCESSIBLE_VDP      one page load (the page started none of its own), ended on the requested address, and the
 *                       page carries a Store-supported vehicle-page marker set (Dealer.com: the ws-vehicle-title
 *                       widget, DDC.siteSettings.siteId, DDC.dataLayer.vehicles[0] with a VIN, and no ws-inv-listing
 *                       results widget, which the Store checks first; without the siteId the Store reads no page
 *                       state and mounts no button, 0d14a5c src/lib/pageState.ts:72 and src/content/dealer/vdp.ts:43-50;
 *                       DealerInspire: its config script plus a schema.org Car whose VIN ends the URL). It does NOT
 *                       prove the Store's button appears: that is Gate S1b, in the pilot profile.
 *   BLOCKED             HTTP 403, 429 or 503 (the Store's own bot-check statuses), or an "Access Denied" page (Akamai
 *                       style, usually with "Reference #...").
 *   CHALLENGE           a bot-challenge or captcha interstitial (checked before BLOCKED: challenges often send 403),
 *                       or a page that loaded another page by itself, as a self-reloading interstitial does.
 *   NOT_A_VEHICLE_PAGE  it loaded, but not as a Store-supported vehicle page at the requested address: a redirect to
 *                       another address, results pages, Dealer.com pages without a DDC siteId or a dataLayer VIN,
 *                       DealerOn vehicle pages (Store 1.3.0 gives them no button),
 *                       Dealer Alchemist / DealereProcess pages (this probe does not recognise them), anything else.
 *   ERROR               the navigation failed or timed out, the page could not be read, or another HTTP error.
 *
 * Results are testmarket only. Exit codes (CLI): 0 ACCESSIBLE_VDP, 3 any other verdict, 1 usage or setup error.
 *
 *   npx tsx scripts/store-source-probe.ts --url https://<dealer>/<vehicle page> --evidence <empty or new folder>
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium, type BrowserContext } from 'playwright';

export type StoreSourceVerdict = 'ACCESSIBLE_VDP' | 'BLOCKED' | 'CHALLENGE' | 'NOT_A_VEHICLE_PAGE' | 'ERROR';
export type StoreSourcePlatform = 'dealercom' | 'dealerinspire' | 'dealeron' | null;

/** The one navigation's fixed timeout. Not configurable, so a slow page cannot be "fixed" by waiting and trying again. */
export const PROBE_NAVIGATION_TIMEOUT_MS = 30_000;
/** After DOMContentLoaded, how long the probe waits (once) for the load event before reading the markers. */
const PROBE_LOAD_WAIT_MS = 10_000;
const SCREENSHOT_TIMEOUT_MS = 10_000;

export interface ProbeOptions {
  url: string;
  /** Folder for result.json and screenshot.png. Created if missing; refused if it already has files. */
  evidenceDir: string;
  /** Tests only. The CLI is always headed. */
  headless?: boolean;
  /** Tests only: also accept http://127.0.0.1 (the local fixture server). */
  allowLoopbackHttpForTests?: boolean;
}

export interface ProbeResult {
  probe: 'store-source-probe';
  version: 1;
  label: string;
  startedAt: string;
  finishedAt: string;
  /** Origin and path only; the query string is never recorded. */
  url: string;
  queryDropped: boolean;
  /** Origin and path the main frame ended on (after redirects), or null. */
  finalUrl: string | null;
  verdict: StoreSourceVerdict;
  reason: string;
  platform: StoreSourcePlatform;
  httpStatus: number | null;
  markers: string[];
  screenshot: string | null;
  /** Always 1: the probe calls page.goto exactly once. */
  gotoCalls: number;
  /**
   * Document loads the main frame started. 1 is the probe's own goto; more means the page loaded another page by
   * itself (a script or meta refresh), which is classified CHALLENGE. HTTP redirect hops are not counted.
   */
  mainFrameNavigations: number;
  headless: boolean;
  profileDir: string;
  profileRemoved: boolean;
  extensionsLoaded: boolean;
}

export interface PageSignals {
  httpStatus: number | null;
  markers: string[];
  /** A short code (net::ERR_..., timeout, page-read-failed) when the page could not be loaded or read. */
  navigationError: string | null;
  /** Document loads the main frame started: 1 is the probe's own goto; more means the page loaded another by itself. */
  navigations: number;
  /** Origin and path the probe asked for. */
  requestedUrl: string;
  /** Origin and path the main frame ended on, or null when it is not an http(s) page. */
  finalUrl: string | null;
}

/** HTTP statuses read as a refusal: the Store's own bot-check rule (0d14a5c regression/rules.ts:9). */
const BLOCK_STATUSES: readonly number[] = [403, 429, 503];

const LABEL = 'Store source probe: one read-only page load, throwaway profile, no extension, no input. Testmarket only.';

/** One https URL without credentials. http only for 127.0.0.1 when a test asks for it. */
export function validateProbeUrl(raw: string, allowLoopbackHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('store-source-probe: not a valid URL');
  }
  const loopbackHttp = allowLoopbackHttp && url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !loopbackHttp) throw new Error('store-source-probe: only https URLs are probed');
  if (url.username !== '' || url.password !== '') throw new Error('store-source-probe: the URL must not carry credentials');
  return url;
}

const ACCOUNT_PROFILE_SEGMENTS = ['profiles', 'meta-lister-worker', 'user data'];

/**
 * The probe's browser profile must be a fresh folder under the temp folder and must not sit in, or look like, any
 * account profile root: the worker's (<data-dir>/profiles/<account>, /var/lib/meta-lister-worker/profiles) or a
 * Chrome "User Data" folder. Throws otherwise.
 */
export function assertThrowawayProfileDir(dir: string): void {
  const resolved = path.resolve(dir);
  const segments = resolved.split(/[\\/]+/).map((s) => s.toLowerCase());
  if (segments.some((s) => ACCOUNT_PROFILE_SEGMENTS.includes(s))) {
    throw new Error(`store-source-probe: refusing a path that looks like an account profile root (${resolved})`);
  }
  const dataDir = process.env['META_LISTER_DATA_DIR'];
  if (dataDir && isInside(resolved, path.resolve(dataDir))) {
    throw new Error(`store-source-probe: refusing a path inside the worker data folder, an account profile root (${resolved})`);
  }
  if (!isInside(resolved, path.resolve(tmpdir()))) {
    throw new Error(`store-source-probe: the profile must be a fresh folder under the temp folder (${resolved})`);
  }
}

const PROFILE_REMOVE_MAX_TRIES = 5;
const PROFILE_REMOVE_DELAY_MS = 200;

/**
 * Removes the throwaway profile folder and reports whether it is gone. Local file cleanup only: the page is never
 * loaded again. On Windows the browser can still hold a file such as chrome_debug.log for a moment after it closes
 * (EBUSY), so Node's rm waits and tries the delete again a few times (maxRetries, growing retryDelay). It never throws:
 * a folder that stays is reported as profileRemoved=false, so the one allowed page load still ends with result.json.
 */
export function removeThrowawayProfile(dir: string, rm: typeof rmSync = rmSync): boolean {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: PROFILE_REMOVE_MAX_TRIES, retryDelay: PROFILE_REMOVE_DELAY_MS });
  } catch {
    // Reported through the return value (profileRemoved in result.json and the CLI output).
  }
  return !existsSync(dir);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function has(markers: readonly string[], name: string): boolean {
  return markers.includes(name);
}

/**
 * Pure classification of what one page load saw, so the verdict alone carries Gate S1's PASS (ACCESSIBLE_VDP means one
 * navigation, ended on the requested address, a Store-supported vehicle page). Order: challenge, block, the page
 * loading another page by itself, load error, HTTP error, address changed, vehicle page in the Store's own order.
 */
export function classifyStoreSourcePage(s: PageSignals): { verdict: StoreSourceVerdict; reason: string; platform: StoreSourcePlatform } {
  const m = s.markers;
  const platform: StoreSourcePlatform = m.some((x) => x.startsWith('dealercom.'))
    ? 'dealercom'
    : m.some((x) => x.startsWith('dealerinspire.'))
      ? 'dealerinspire'
      : m.some((x) => x.startsWith('dealeron.'))
        ? 'dealeron'
        : null;
  if (m.some((x) => x.startsWith('challenge.'))) {
    return { verdict: 'CHALLENGE', reason: 'a bot-challenge page was served; stopped, not answered', platform };
  }
  const blockStatus = s.httpStatus !== null && BLOCK_STATUSES.includes(s.httpStatus);
  if (blockStatus || has(m, 'block.access-denied-title')) {
    const what = blockStatus ? `HTTP ${s.httpStatus}` : 'an "Access Denied" page';
    const ref = has(m, 'block.reference-number') ? ' with a reference number' : '';
    return { verdict: 'BLOCKED', reason: `the site refused this browser: ${what}${ref}; stopped, not worked around`, platform };
  }
  if (s.navigations > 1) {
    // A self-reloading edge interstitial looks exactly like this. The probe cannot tell it from a harmless script, so
    // it counts as a challenge: a page that only shows after the site's own extra load was, in effect, waited out.
    return {
      verdict: 'CHALLENGE',
      reason: `the page loaded another page by itself (${s.navigations} page loads for one navigation), as a self-reloading bot check does; stopped, not waited out`,
      platform,
    };
  }
  if (s.navigationError !== null || s.navigations < 1) {
    const what = s.navigationError ?? 'no page load was seen';
    return { verdict: 'ERROR', reason: `navigation failed (${what}); stopped, not attempted again`, platform };
  }
  if (s.httpStatus === null || s.httpStatus >= 400) {
    return { verdict: 'ERROR', reason: `HTTP ${s.httpStatus ?? 'status unknown'}`, platform };
  }
  if (s.finalUrl === null) {
    return { verdict: 'ERROR', reason: 'the page address after loading could not be read', platform };
  }
  if (s.finalUrl !== s.requestedUrl) {
    return {
      verdict: 'NOT_A_VEHICLE_PAGE',
      reason: `the address redirected to another address (${s.finalUrl}); Gate S1 needs the approved address itself to be the vehicle page`,
      platform,
    };
  }
  if (has(m, 'dealercom.srp-widget')) {
    // Store dealercom.ts:123-125 (0d14a5c) checks the results widget before the vehicle widget.
    return { verdict: 'NOT_A_VEHICLE_PAGE', reason: 'Dealer.com results widget (ws-inv-listing) present: the Store reads this as a results page and mounts no vehicle-page button', platform };
  }
  if (has(m, 'dealercom.vdp-widget') && has(m, 'dealercom.ddc-vehicle-vin') && has(m, 'dealercom.ddc-site-id')) {
    return {
      verdict: 'ACCESSIBLE_VDP',
      reason: 'Dealer.com vehicle page: ws-vehicle-title widget, DDC siteId and a dataLayer vehicle with a VIN',
      platform: 'dealercom',
    };
  }
  if (has(m, 'dealerinspire.config') && has(m, 'dealerinspire.car-vin-matches-url')) {
    return { verdict: 'ACCESSIBLE_VDP', reason: 'DealerInspire car page: config script and a schema.org Car whose VIN ends the URL', platform: 'dealerinspire' };
  }
  if (has(m, 'dealeron.page-type-item')) {
    return { verdict: 'NOT_A_VEHICLE_PAGE', reason: 'DealerOn vehicle page: Store 1.3.0 mounts no Send to Market Lister button on DealerOn vehicle pages', platform };
  }
  if (has(m, 'dealercom.vdp-widget') && !has(m, 'dealercom.ddc-site-id')) {
    // Store 0d14a5c src/lib/pageState.ts:72: no DDC.siteSettings.siteId gives a null page state, and
    // src/content/dealer/vdp.ts:43-50 then mounts no button.
    return { verdict: 'NOT_A_VEHICLE_PAGE', reason: 'Dealer.com vehicle widget without DDC.siteSettings.siteId: the Store reads no page state and mounts no button', platform };
  }
  if (has(m, 'dealercom.vdp-widget')) {
    return { verdict: 'NOT_A_VEHICLE_PAGE', reason: 'Dealer.com vehicle widget without a dataLayer vehicle VIN: the Store button would show but could not read the car', platform };
  }
  return { verdict: 'NOT_A_VEHICLE_PAGE', reason: 'no Store-supported vehicle-page marker set on this page', platform };
}

/**
 * Runs inside the page (a string, so no bundler helper leaks into it). Reads the DOM and window.DDC only; changes
 * nothing; returns marker NAMES, never page text. Markers mirror the Store source at 0d14a5c:
 * dealercom.ts:23-27 (widgets), pageState.ts:94-98 (DDC), dealerinspire/identity.ts:20,30,147-160,
 * dealerinspire/dom.ts:21, dealeron/identity.ts:60-76, manifest host pictures.dealer.com; block and challenge titles as
 * in the Store's regression/rules (CHALLENGE_TITLES) plus common challenge widgets.
 */
const SIGNALS_SCRIPT = String.raw`(() => {
  const m = [];
  const q = (s) => { try { return document.querySelector(s) !== null; } catch (e) { return false; } };
  const title = (document.title || '').trim();
  const text = document.body ? (document.body.innerText || '') : '';
  const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
  if (title === 'Access Denied') m.push('block.access-denied-title');
  if (/Reference\s*#\s*[0-9]+\.[0-9a-z.]+/i.test(text)) m.push('block.reference-number');
  if (text.indexOf('errors.edgesuite.net') >= 0) m.push('block.akamai-errors-link');
  if (['Just a moment...', 'Attention Required! | Cloudflare', 'Pardon Our Interruption', 'Please Wait... | Cloudflare'].indexOf(title) >= 0) m.push('challenge.title');
  if (q('#challenge-form') || q('#challenge-running') || q('#cf-challenge-running') || q('#px-captcha')) m.push('challenge.form');
  if (q('.cf-turnstile') || q('.g-recaptcha') || q('.h-captcha') || q('iframe[src*="captcha"]') || q('iframe[src*="challenges.cloudflare.com"]')) m.push('challenge.captcha-widget');
  if (/verify (that )?you are (a )?human/i.test(text)) m.push('challenge.verify-human-text');
  if (q('[data-widget-name="ws-vehicle-title"]')) m.push('dealercom.vdp-widget');
  if (q('[data-widget-name="ws-inv-listing"]')) m.push('dealercom.srp-widget');
  try {
    const ddc = window.DDC;
    if (ddc && ddc.siteSettings && typeof ddc.siteSettings.siteId === 'string' && ddc.siteSettings.siteId) m.push('dealercom.ddc-site-id');
    const v = ddc && ddc.dataLayer && Array.isArray(ddc.dataLayer.vehicles) ? ddc.dataLayer.vehicles[0] : null;
    if (v && typeof v.vin === 'string' && VIN.test(v.vin.trim().toUpperCase())) m.push('dealercom.ddc-vehicle-vin');
  } catch (e) {}
  try {
    const hosts = Array.from(document.querySelectorAll('img[src], meta[property="og:image"], link[rel="preload"][href]')).map((el) => {
      const raw = el.getAttribute('src') || el.getAttribute('content') || el.getAttribute('href') || '';
      try { return new URL(raw, location.href).hostname; } catch (e) { return ''; }
    });
    if (hosts.indexOf('pictures.dealer.com') >= 0) m.push('dealercom.pictures-dealer-com');
  } catch (e) {}
  if (q('#idpSearchServiceHelper-js-extra')) m.push('dealerinspire.config');
  if (q('#lvrp-results-wrapper')) m.push('dealerinspire.srp-results');
  const objects = [];
  for (const node of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      const parsed = JSON.parse(node.textContent || '');
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const o of list) {
        if (o && typeof o === 'object') {
          objects.push(o);
          if (Array.isArray(o['@graph'])) for (const g of o['@graph']) if (g && typeof g === 'object') objects.push(g);
        }
      }
    } catch (e) {}
  }
  const isCar = (o) => Array.isArray(o['@type']) ? o['@type'].indexOf('Car') >= 0 : o['@type'] === 'Car';
  const car = objects.find(isCar);
  if (car) {
    m.push('dealerinspire.car-ld-json');
    const vin = typeof car.vehicleIdentificationNumber === 'string' ? car.vehicleIdentificationNumber.trim().toUpperCase() : '';
    const pathEnd = location.pathname.toLowerCase().replace(/\/+$/, '');
    if (VIN.test(vin) && pathEnd.endsWith('-' + vin.toLowerCase())) m.push('dealerinspire.car-vin-matches-url');
  }
  const tag = document.getElementById('dealeron_tagging_data');
  if (tag) {
    m.push('dealeron.tagging');
    try { if (JSON.parse(tag.textContent || '').pageType === 'item') m.push('dealeron.page-type-item'); } catch (e) {}
  }
  return m;
})()`;

function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const net = /net::ERR_[A-Z_]+/.exec(msg);
  if (net) return net[0];
  if (/timeout/i.test(msg)) return `timeout after ${PROBE_NAVIGATION_TIMEOUT_MS} ms`;
  return 'navigation error';
}

function originAndPath(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

/** One read-only page load. Throws only for a refused URL or evidence folder (before any browser starts). */
export async function runStoreSourceProbe(opts: ProbeOptions): Promise<ProbeResult> {
  const target = validateProbeUrl(opts.url, opts.allowLoopbackHttpForTests === true);
  const evidenceDir = path.resolve(opts.evidenceDir);
  if (existsSync(evidenceDir) && readdirSync(evidenceDir).length > 0) {
    throw new Error(`store-source-probe: the evidence folder already has files; use a new one (${evidenceDir})`);
  }
  const headless = opts.headless ?? false;
  const startedAt = new Date().toISOString();
  const profileDir = mkdtempSync(path.join(tmpdir(), 'store-source-probe-'));
  try {
    assertThrowawayProfileDir(profileDir);
  } catch (e) {
    removeThrowawayProfile(profileDir);
    throw e;
  }
  mkdirSync(evidenceDir, { recursive: true });

  let context: BrowserContext | null = null;
  let gotoCalls = 0;
  let mainFrameNavigations = 0;
  let httpStatus: number | null = null;
  let navigationError: string | null = null;
  let markers: string[] = [];
  let screenshot: string | null = null;
  let finalUrl: string | null = null;
  let extensionsLoaded = false;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: { width: 1366, height: 900 },
      acceptDownloads: false,
    });
    const page = context.pages()[0] ?? (await context.newPage());
    // Counts document loads the main frame starts: the probe's goto, plus any the page starts itself (a script or meta
    // refresh). An HTTP redirect hop is part of the same load (redirectedFrom is set), and a same-document URL change
    // (history API, #hash) sends no request, so neither counts.
    page.on('request', (request) => {
      try {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame() && request.redirectedFrom() === null) {
          mainFrameNavigations += 1;
        }
      } catch {
        // A request with no frame (a service worker's) is not a main-frame load.
      }
    });
    gotoCalls += 1;
    try {
      const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: PROBE_NAVIGATION_TIMEOUT_MS });
      httpStatus = response ? response.status() : null;
    } catch (e) {
      navigationError = shortError(e);
    }
    if (navigationError === null) {
      await page.waitForLoadState('load', { timeout: PROBE_LOAD_WAIT_MS }).catch(() => undefined);
      try {
        const found: unknown = await page.evaluate(SIGNALS_SCRIPT);
        markers = Array.isArray(found) ? found.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        navigationError = 'page-read-failed';
      }
    }
    try {
      await page.screenshot({ path: path.join(evidenceDir, 'screenshot.png'), timeout: SCREENSHOT_TIMEOUT_MS });
      screenshot = 'screenshot.png';
    } catch {
      screenshot = null;
    }
    finalUrl = originAndPath(page.url());
    extensionsLoaded = context.serviceWorkers().some((w) => w.url().startsWith('chrome-extension://'));
  } catch (e) {
    navigationError ??= `browser error: ${shortError(e)}`;
  } finally {
    if (context) await context.close().catch(() => undefined);
  }
  const profileRemoved = removeThrowawayProfile(profileDir);

  if (httpStatus !== null && BLOCK_STATUSES.includes(httpStatus)) markers = [`block.http-${httpStatus}`, ...markers];
  const requestedUrl = `${target.origin}${target.pathname}`;
  const { verdict, reason, platform } = classifyStoreSourcePage({
    httpStatus,
    markers,
    navigationError,
    navigations: mainFrameNavigations,
    requestedUrl,
    finalUrl,
  });
  const result: ProbeResult = {
    probe: 'store-source-probe',
    version: 1,
    label: LABEL,
    startedAt,
    finishedAt: new Date().toISOString(),
    url: requestedUrl,
    queryDropped: target.search !== '',
    finalUrl,
    verdict,
    reason,
    platform,
    httpStatus,
    markers,
    screenshot,
    gotoCalls,
    mainFrameNavigations,
    headless,
    profileDir,
    profileRemoved,
    extensionsLoaded,
  };
  writeFileSync(path.join(evidenceDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

async function main(argv: string[]): Promise<number> {
  let values: { url?: string; evidence?: string };
  try {
    ({ values } = parseArgs({ args: argv, allowPositionals: false, options: { url: { type: 'string' }, evidence: { type: 'string' } } }));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  if (!values.url || !values.evidence) {
    console.error('usage: npx tsx scripts/store-source-probe.ts --url https://<dealer>/<vehicle page> --evidence <new folder>');
    return 1;
  }
  try {
    const r = await runStoreSourceProbe({ url: values.url, evidenceDir: values.evidence });
    console.log(
      `STORE_SOURCE_PROBE verdict=${r.verdict} http=${r.httpStatus ?? 'none'} platform=${r.platform ?? 'none'} ` +
        `markers=${r.markers.join(',') || 'none'} navigations=${r.mainFrameNavigations} final=${r.finalUrl ?? 'none'} ` +
        `screenshot=${r.screenshot ?? 'none'}`,
    );
    console.log(`reason: ${r.reason}`);
    if (!r.profileRemoved) console.log(`note: the throwaway profile could not be removed; delete it by hand: ${r.profileDir}`);
    console.log(`evidence: ${path.resolve(values.evidence)} (result.json${r.screenshot ? ', screenshot.png' : ''})`);
    return r.verdict === 'ACCESSIBLE_VDP' ? 0 : 3;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
