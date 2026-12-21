import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PROBE_NAVIGATION_TIMEOUT_MS,
  assertThrowawayProfileDir,
  classifyStoreSourcePage,
  removeThrowawayProfile,
  runStoreSourceProbe,
  validateProbeUrl,
  type ProbeResult,
} from '../scripts/store-source-probe.js';

/**
 * LABEL: local fixture pages only (task str-1-store-source-check). No dealer site, no Facebook, no account profile.
 * Evidence class: SIMULATED. The live check (Gate S1, docs/ops/STORE_SOURCE_CHECK.md) is NOT RUN here.
 *
 * A local HTTP server on 127.0.0.1 serves the fixtures in test/fixtures/store-source/ with the status each case needs.
 * It counts the document requests per path (one navigation = one request) and the input events the pages' spy script
 * reports (the probe must cause none). The probe runs headless here; its CLI runs headed.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'store-source');
const PROBE_SOURCE = path.join(HERE, '..', 'scripts', 'store-source-probe.ts');

const DI_PATH = '/inventory/used-2020-fixture-hatch-2fxtrs00000000002/';

const ROUTES: Record<string, { file: string; status: number }> = {
  '/used/2021-fixture-sedan.htm': { file: 'dealercom-vdp.html', status: 200 },
  '/used/no-vehicle.htm': { file: 'dealercom-vdp-no-vehicle.html', status: 200 },
  '/used/no-site-id.htm': { file: 'dealercom-vdp-no-site-id.html', status: 200 },
  [DI_PATH]: { file: 'dealerinspire-vdp.html', status: 200 },
  '/vehicle/fixture-wagon': { file: 'dealeron-item.html', status: 200 },
  '/denied': { file: 'akamai-denied.html', status: 403 },
  '/denied-200': { file: 'akamai-denied.html', status: 200 },
  '/too-many': { file: 'too-many.html', status: 429 },
  '/challenge': { file: 'challenge.html', status: 403 },
  '/used-inventory/index.htm': { file: 'dealercom-srp.html', status: 200 },
  '/about': { file: 'plain.html', status: 200 },
  '/server-error': { file: 'plain.html', status: 500 },
  '/unavailable': { file: 'unavailable.html', status: 503 },
  '/used/with-similar.htm': { file: 'dealercom-vdp-with-srp.html', status: 200 },
  '/interstitial': { file: 'self-reload.html', status: 200 },
};

/** HTTP redirects. A target starting with "other:" goes to the second fixture server (another origin: other port). */
const REDIRECTS: Record<string, { status: number; to: string }> = {
  '/moved-same-site': { status: 301, to: '/used/2021-fixture-sedan.htm' },
  '/moved-away': { status: 302, to: 'other:/used/2021-fixture-sedan.htm' },
};

let server: Server;
let otherServer: Server;
let base = '';
let otherBase = '';
const documentHits = new Map<string, number>();
const inputEvents: string[] = [];
const cookiesSet: string[] = [];
let evidenceRoot = '';

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/__spy.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(readFileSync(path.join(FIXTURES, 'spy.js')));
    return;
  }
  if (url.pathname === '/__input') {
    inputEvents.push(url.searchParams.get('type') ?? '?');
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(404).end();
    return;
  }
  documentHits.set(url.pathname, (documentHits.get(url.pathname) ?? 0) + 1);
  const redirect = REDIRECTS[url.pathname];
  if (redirect) {
    const to = redirect.to.startsWith('other:') ? `${otherBase}${redirect.to.slice('other:'.length)}` : redirect.to;
    res.writeHead(redirect.status, { location: to }).end();
    return;
  }
  const route = ROUTES[url.pathname];
  if (!route) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  // A fixture cookie: the probe's result must never carry it.
  const cookie = `fixture_session=SECRET_FIXTURE_COOKIE_${url.pathname.length}`;
  cookiesSet.push(cookie);
  res.writeHead(route.status, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `${cookie}; Path=/` });
  res.end(readFileSync(path.join(FIXTURES, route.file)));
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  otherServer = createServer(handle);
  await new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
  otherBase = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
  evidenceRoot = mkdtempSync(path.join(tmpdir(), 'store-source-evidence-'));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => otherServer.close(() => resolve()));
  rmSync(evidenceRoot, { recursive: true, force: true });
});

beforeEach(() => {
  documentHits.clear();
  inputEvents.length = 0;
});

async function probe(pathname: string, name: string): Promise<ProbeResult> {
  const evidenceDir = path.join(evidenceRoot, name);
  const result = await runStoreSourceProbe({
    url: `${base}${pathname}`,
    evidenceDir,
    headless: true,
    allowLoopbackHttpForTests: true,
  });
  // Let any late spy beacon arrive before the counts are read.
  await new Promise((r) => setTimeout(r, 150));
  return result;
}

function expectReadOnlyRun(result: ProbeResult, pathname: string, name: string): void {
  // One navigation: one document request for the page, one main-frame navigation, one goto.
  expect(documentHits.get(pathname)).toBe(1);
  expect([...documentHits.keys()]).toEqual([pathname]);
  expect(result.gotoCalls).toBe(1);
  expect(result.mainFrameNavigations).toBe(1);
  // No input event of any kind reached the page.
  expect(inputEvents).toEqual([]);
  // A throwaway profile under the temp folder, removed afterwards; never an account profile.
  expect(path.resolve(result.profileDir).startsWith(path.resolve(tmpdir()))).toBe(true);
  expect(existsSync(result.profileDir)).toBe(false);
  expect(result.extensionsLoaded).toBe(false);
  // Evidence: the result file and a screenshot, and no cookie or page text in the result.
  const dir = path.join(evidenceRoot, name);
  const written = readFileSync(path.join(dir, 'result.json'), 'utf8');
  expect(JSON.parse(written)).toEqual(result);
  expect(result.screenshot).toBe('screenshot.png');
  expect(statSync(path.join(dir, 'screenshot.png')).size).toBeGreaterThan(0);
  for (const cookie of cookiesSet) expect(written).not.toContain(cookie.split('=')[1]);
  expect(written).not.toMatch(/fixture_session|Fixture Sedan|Verify you are human|Reference #|18\.0000fixture/i);
}

describe('store source probe on local fixture pages (SIMULATED; live dealer sites NOT RUN)', () => {
  it('classifies a Dealer.com-like vehicle page as ACCESSIBLE_VDP, with its markers and status', async () => {
    const p = '/used/2021-fixture-sedan.htm';
    const r = await probe(p, 'dealercom-vdp');
    expect(r.verdict).toBe('ACCESSIBLE_VDP');
    expect(r.httpStatus).toBe(200);
    expect(r.markers).toEqual(
      expect.arrayContaining([
        'dealercom.vdp-widget',
        'dealercom.ddc-site-id',
        'dealercom.ddc-vehicle-vin',
        'dealercom.pictures-dealer-com',
      ]),
    );
    expect(r.platform).toBe('dealercom');
    expectReadOnlyRun(r, p, 'dealercom-vdp');
  });

  it('classifies a DealerInspire-like car page whose VIN ends the URL as ACCESSIBLE_VDP', async () => {
    const r = await probe(DI_PATH, 'dealerinspire-vdp');
    expect(r.verdict).toBe('ACCESSIBLE_VDP');
    expect(r.platform).toBe('dealerinspire');
    expect(r.markers).toEqual(expect.arrayContaining(['dealerinspire.config', 'dealerinspire.car-vin-matches-url']));
    expectReadOnlyRun(r, DI_PATH, 'dealerinspire-vdp');
  });

  it('classifies an Akamai-like "Access Denied" page with a reference number (403) as BLOCKED', async () => {
    const r = await probe('/denied', 'akamai-403');
    expect(r.verdict).toBe('BLOCKED');
    expect(r.httpStatus).toBe(403);
    expect(r.markers).toEqual(expect.arrayContaining(['block.http-403', 'block.access-denied-title', 'block.reference-number']));
    expectReadOnlyRun(r, '/denied', 'akamai-403');
  });

  it('classifies the same denial served with 200 as BLOCKED (markers, not only the status)', async () => {
    const r = await probe('/denied-200', 'akamai-200');
    expect(r.verdict).toBe('BLOCKED');
    expect(r.httpStatus).toBe(200);
    expectReadOnlyRun(r, '/denied-200', 'akamai-200');
  });

  it('classifies HTTP 429 as BLOCKED', async () => {
    const r = await probe('/too-many', 'http-429');
    expect(r.verdict).toBe('BLOCKED');
    expect(r.httpStatus).toBe(429);
    expect(r.markers).toContain('block.http-429');
    expectReadOnlyRun(r, '/too-many', 'http-429');
  });

  it('classifies a bot-challenge interstitial as CHALLENGE, even when served with 403', async () => {
    const r = await probe('/challenge', 'challenge');
    expect(r.verdict).toBe('CHALLENGE');
    expect(r.httpStatus).toBe(403);
    expect(r.markers).toEqual(expect.arrayContaining(['challenge.title', 'challenge.form']));
    expectReadOnlyRun(r, '/challenge', 'challenge');
  });

  it('classifies a Dealer.com results page as NOT_A_VEHICLE_PAGE', async () => {
    const p = '/used-inventory/index.htm';
    const r = await probe(p, 'dealercom-srp');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.markers).toContain('dealercom.srp-widget');
    expectReadOnlyRun(r, p, 'dealercom-srp');
  });

  it('classifies a page with no dealer marker as NOT_A_VEHICLE_PAGE', async () => {
    const r = await probe('/about', 'plain');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.markers).toEqual([]);
    expectReadOnlyRun(r, '/about', 'plain');
  });

  it('classifies a DealerOn vehicle page as NOT_A_VEHICLE_PAGE (Store 1.3.0 mounts no button there)', async () => {
    const p = '/vehicle/fixture-wagon';
    const r = await probe(p, 'dealeron-item');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.markers).toEqual(expect.arrayContaining(['dealeron.tagging', 'dealeron.page-type-item']));
    expect(r.reason).toMatch(/DealerOn/);
    expectReadOnlyRun(r, p, 'dealeron-item');
  });

  it('classifies a Dealer.com vehicle widget without a dataLayer vehicle as NOT_A_VEHICLE_PAGE', async () => {
    const p = '/used/no-vehicle.htm';
    const r = await probe(p, 'dealercom-no-vehicle');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.markers).toContain('dealercom.vdp-widget');
    expect(r.markers).not.toContain('dealercom.ddc-vehicle-vin');
    expectReadOnlyRun(r, p, 'dealercom-no-vehicle');
  });

  it('classifies a Dealer.com vehicle page without DDC.siteSettings.siteId as NOT_A_VEHICLE_PAGE (the Store mounts no button)', async () => {
    // Store 0d14a5c src/lib/pageState.ts:72: no siteId gives a null page state; vdp.ts:43-50 then mounts no button.
    const p = '/used/no-site-id.htm';
    const r = await probe(p, 'dealercom-no-site-id');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.platform).toBe('dealercom');
    expect(r.markers).toEqual(expect.arrayContaining(['dealercom.vdp-widget', 'dealercom.ddc-vehicle-vin']));
    expect(r.markers).not.toContain('dealercom.ddc-site-id');
    expect(r.reason).toMatch(/siteId/);
    expectReadOnlyRun(r, p, 'dealercom-no-site-id');
  });

  it('classifies HTTP 500 as ERROR', async () => {
    const r = await probe('/server-error', 'http-500');
    expect(r.verdict).toBe('ERROR');
    expect(r.httpStatus).toBe(500);
    expectReadOnlyRun(r, '/server-error', 'http-500');
  });

  it("classifies HTTP 503 as BLOCKED, like the Store's own bot-check rule (regression/rules.ts:9)", async () => {
    const r = await probe('/unavailable', 'http-503');
    expect(r.verdict).toBe('BLOCKED');
    expect(r.httpStatus).toBe(503);
    expect(r.markers).toContain('block.http-503');
    expectReadOnlyRun(r, '/unavailable', 'http-503');
  });

  it('classifies a Dealer.com vehicle page that also has a results widget as NOT_A_VEHICLE_PAGE (the Store checks results first)', async () => {
    const p = '/used/with-similar.htm';
    const r = await probe(p, 'dealercom-vdp-with-srp');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.markers).toEqual(expect.arrayContaining(['dealercom.vdp-widget', 'dealercom.ddc-vehicle-vin', 'dealercom.srp-widget']));
    expect(r.reason).toMatch(/results/);
    expectReadOnlyRun(r, p, 'dealercom-vdp-with-srp');
  });

  it('classifies a page that loads another page by itself as CHALLENGE, even when it ends on a vehicle page', async () => {
    const r = await probe('/interstitial', 'self-reload');
    expect(r.verdict).toBe('CHALLENGE');
    expect(r.reason).toMatch(/by itself/);
    expect(r.gotoCalls).toBe(1);
    expect(r.mainFrameNavigations).toBe(2);
    // The probe loaded the interstitial once; the second load was the page's own, and the probe made no other.
    expect(documentHits.get('/interstitial')).toBe(1);
    expect(documentHits.get('/used/2021-fixture-sedan.htm') ?? 0).toBeLessThanOrEqual(1);
    expect([...documentHits.keys()].every((k) => k === '/interstitial' || k === '/used/2021-fixture-sedan.htm')).toBe(true);
    expect(inputEvents).toEqual([]);
    expect(existsSync(r.profileDir)).toBe(false);
    expect(JSON.parse(readFileSync(path.join(evidenceRoot, 'self-reload', 'result.json'), 'utf8'))).toEqual(r);
  });

  it('classifies an HTTP redirect to another origin as NOT_A_VEHICLE_PAGE, though the page there is a vehicle page', async () => {
    const r = await probe('/moved-away', 'moved-away');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.reason).toMatch(/another address/);
    expect(r.finalUrl).toBe(`${otherBase}/used/2021-fixture-sedan.htm`);
    expect(r.markers).toEqual(expect.arrayContaining(['dealercom.vdp-widget', 'dealercom.ddc-vehicle-vin']));
    // A redirect hop is not a second navigation: the probe still made one, and the page none of its own.
    expect(r.gotoCalls).toBe(1);
    expect(r.mainFrameNavigations).toBe(1);
    expect(documentHits.get('/moved-away')).toBe(1);
    expect(documentHits.get('/used/2021-fixture-sedan.htm')).toBe(1);
    expect(inputEvents).toEqual([]);
  });

  it('classifies a redirect to another address on the same site as NOT_A_VEHICLE_PAGE (S1 needs the approved address itself)', async () => {
    const r = await probe('/moved-same-site', 'moved-same-site');
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.reason).toMatch(/another address/);
    expect(r.finalUrl).toBe(`${base}/used/2021-fixture-sedan.htm`);
    expect(r.mainFrameNavigations).toBe(1);
    expect(documentHits.get('/moved-same-site')).toBe(1);
    expect(documentHits.get('/used/2021-fixture-sedan.htm')).toBe(1);
    expect(inputEvents).toEqual([]);
  });

  it('classifies a refused connection as ERROR after one attempt, with no retry', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const evidenceDir = path.join(evidenceRoot, 'refused');
    const r = await runStoreSourceProbe({
      url: `http://127.0.0.1:${port}/used/x.htm`,
      evidenceDir,
      headless: true,
      allowLoopbackHttpForTests: true,
    });
    expect(r.verdict).toBe('ERROR');
    expect(r.httpStatus).toBeNull();
    expect(r.gotoCalls).toBe(1);
    expect(r.reason).toMatch(/navigation failed/);
    expect(existsSync(r.profileDir)).toBe(false);
    expect(JSON.parse(readFileSync(path.join(evidenceDir, 'result.json'), 'utf8'))).toEqual(r);
  });
});

describe('store source probe: what it refuses', () => {
  it('accepts only one https URL with no credentials; http only for loopback in tests', () => {
    expect(() => validateProbeUrl('https://www.example-dealer.test/used/x.htm', false)).not.toThrow();
    expect(() => validateProbeUrl('http://www.example-dealer.test/used/x.htm', false)).toThrow(/https/);
    expect(() => validateProbeUrl('https://user:pw@www.example-dealer.test/', false)).toThrow(/credentials/);
    expect(() => validateProbeUrl('file:///etc/passwd', false)).toThrow(/https/);
    expect(() => validateProbeUrl('chrome-extension://abc/x.html', false)).toThrow(/https/);
    expect(() => validateProbeUrl('not a url', false)).toThrow();
    expect(() => validateProbeUrl('http://127.0.0.1:8080/x', false)).toThrow(/https/);
    expect(() => validateProbeUrl('http://127.0.0.1:8080/x', true)).not.toThrow();
    expect(() => validateProbeUrl('http://10.0.0.5/x', true)).toThrow(/https/);
  });

  it('refuses a profile folder outside the temp folder or inside any account profile root', () => {
    const t = tmpdir();
    expect(() => assertThrowawayProfileDir(path.join(t, 'store-source-probe-abc'))).not.toThrow();
    expect(() => assertThrowawayProfileDir('/var/lib/meta-lister-worker/profiles/acc_1')).toThrow();
    expect(() => assertThrowawayProfileDir(path.join(t, 'data', 'worker', 'profiles', 'acc_1'))).toThrow(/account profile/);
    expect(() => assertThrowawayProfileDir(path.join(t, 'store-source-probe-x', 'profiles', 'acc_1'))).toThrow(/account profile/);
    expect(() => assertThrowawayProfileDir(path.join(t, 'meta-lister-worker', 'x'))).toThrow(/account profile/);
    expect(() => assertThrowawayProfileDir(path.resolve('data', 'probe'))).toThrow(/temp/);
  });

  it('refuses a profile path inside META_LISTER_DATA_DIR, even under the temp folder', () => {
    const saved = process.env['META_LISTER_DATA_DIR'];
    const dataDir = mkdtempSync(path.join(tmpdir(), 'store-source-datadir-'));
    try {
      process.env['META_LISTER_DATA_DIR'] = dataDir;
      // Inside the worker data folder: refused, though the path is under the temp folder and has no profile segment.
      expect(() => assertThrowawayProfileDir(path.join(dataDir, 'store-source-probe-abc'))).toThrow(/worker data folder/);
      expect(() => assertThrowawayProfileDir(path.join(dataDir, 'a', 'b'))).toThrow(/worker data folder/);
      // A sibling under the temp folder, outside the data folder, is still accepted.
      expect(() => assertThrowawayProfileDir(path.join(tmpdir(), 'store-source-probe-sibling'))).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env['META_LISTER_DATA_DIR'];
      else process.env['META_LISTER_DATA_DIR'] = saved;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('refuses to run, before any browser starts, when its fresh profile would sit inside META_LISTER_DATA_DIR', async () => {
    const keys = ['META_LISTER_DATA_DIR', 'TEMP', 'TMP', 'TMPDIR'] as const;
    const saved = new Map(keys.map((k) => [k, process.env[k]]));
    const evidenceDir = path.join(evidenceRoot, 'refused-data-dir');
    // A private temp folder for this test only. The probe makes its profile under os.tmpdir(), which reads TEMP or TMP
    // (Windows) and TMPDIR (elsewhere). The cleanup check reads this folder, not the shared system temp folder, so a
    // probe run by another process on the same PC cannot change the result.
    const privateTmp = mkdtempSync(path.join(tmpdir(), 'store-source-private-tmp-'));
    let refusal: unknown = null;
    let leftovers: string[] = ['not read'];
    try {
      for (const k of ['TEMP', 'TMP', 'TMPDIR'] as const) process.env[k] = privateTmp;
      expect(path.resolve(tmpdir())).toBe(path.resolve(privateTmp));
      // The data folder is the (private) temp folder, so it covers the probe's fresh profile.
      process.env['META_LISTER_DATA_DIR'] = privateTmp;
      await runStoreSourceProbe({ url: `${base}/used/2021-fixture-sedan.htm`, evidenceDir, headless: true, allowLoopbackHttpForTests: true }).catch(
        (e: unknown) => {
          refusal = e;
        },
      );
      leftovers = readdirSync(privateTmp);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(privateTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    // Refused for the data folder, and the refused profile was made in the private temp folder (so the check below is
    // not empty by accident).
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/worker data folder/);
    expect((refusal as Error).message).toContain(path.join(path.resolve(privateTmp), 'store-source-probe-'));
    // No page load, no evidence folder, and the refused profile folder was removed.
    expect(documentHits.size).toBe(0);
    expect(existsSync(evidenceDir)).toBe(false);
    expect(leftovers).toEqual([]);
  });

  it('removes its throwaway profile folder and reports it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'store-source-cleanup-'));
    writeFileSync(path.join(dir, 'chrome_debug.log'), 'fixture log');
    expect(removeThrowawayProfile(dir)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('waits out a briefly locked profile file (Windows EBUSY) and never throws if the folder stays', () => {
    // On Windows the browser can hold chrome_debug.log for a moment after it closes. Removing the profile is local file
    // cleanup, not a page load: it may wait and try the delete again, and a folder that stays is reported, not thrown,
    // so the one allowed page load still ends with result.json.
    const dir = mkdtempSync(path.join(tmpdir(), 'store-source-cleanup-'));
    const options: unknown[] = [];
    const lockedRm = ((target: string, opts?: unknown) => {
      options.push(opts);
      const e = new Error(`EBUSY: resource busy or locked, unlink '${path.join(target, 'chrome_debug.log')}'`) as NodeJS.ErrnoException;
      e.code = 'EBUSY';
      throw e;
    }) as typeof rmSync;
    try {
      expect(removeThrowawayProfile(dir, lockedRm)).toBe(false);
      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({ recursive: true, force: true });
      const { maxRetries, retryDelay } = options[0] as { maxRetries?: number; retryDelay?: number };
      expect(maxRetries).toBeGreaterThanOrEqual(3);
      expect(retryDelay).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a non-https URL before any browser starts', async () => {
    const evidenceDir = path.join(evidenceRoot, 'refused-url');
    await expect(runStoreSourceProbe({ url: 'http://www.example-dealer.test/', evidenceDir })).rejects.toThrow(/https/);
    expect(existsSync(evidenceDir)).toBe(false);
  });

  it('has one fixed navigation timeout', () => {
    expect(PROBE_NAVIGATION_TIMEOUT_MS).toBe(30_000);
  });

  it('source never clicks, types, presses, reloads, retries, reads cookies or loads an extension', () => {
    const code = readFileSync(PROBE_SOURCE, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\s\/\/ .*$/gm, '');
    expect(code.match(/\.goto\(/g)?.length).toBe(1);
    // The profile is removed only through removeThrowawayProfile, which never throws.
    expect(code).not.toMatch(/rmSync\(/);
    for (const banned of [
      /\.click\(/, /\.dblclick\(/, /\.tap\(/, /\.fill\(/, /\.type\(/, /\.press\(/, /\.check\(/, /\.uncheck\(/,
      /\.selectOption\(/, /\.setInputFiles\(/, /\.dispatchEvent\(/, /\.hover\(/, /\.focus\(/, /\.dragTo\(/,
      /\bkeyboard\b/, /\bmouse\b/, /\btouchscreen\b/, /\.reload\(/, /\.goBack\(/, /\.goForward\(/, /\.route\(/,
      /\.cookies\(/, /addCookies/, /storageState/, /load-extension/, /ignoreDefaultArgs/, /\bretry\b/i, /\bwhile\s*\(/,
      /stealth/i, /userAgent/, /proxy/i,
    ]) {
      expect(code, String(banned)).not.toMatch(banned);
    }
  });
});

describe('store source probe: the input spy works (control)', () => {
  it('reports a click that Playwright sends, so a quiet spy in the probe runs means no input', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${base}/about`);
      await page.click('h1');
      await page.keyboard.press('a');
      await page.close();
    } finally {
      await browser.close();
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(inputEvents).toEqual(expect.arrayContaining(['click', 'mousedown', 'keydown']));
  });
});

describe('classifyStoreSourcePage (pure)', () => {
  const base0 = {
    httpStatus: 200 as number | null,
    markers: [] as string[],
    navigationError: null as string | null,
    navigations: 1,
    requestedUrl: 'https://www.example-dealer.test/used/x.htm',
    finalUrl: 'https://www.example-dealer.test/used/x.htm' as string | null,
  };
  const vdp = ['dealercom.vdp-widget', 'dealercom.ddc-site-id', 'dealercom.ddc-vehicle-vin'];
  it('orders challenge before block, block before error, and needs both Dealer.com readings for a VDP', () => {
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 403, markers: ['challenge.title'] }).verdict).toBe('CHALLENGE');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 403 }).verdict).toBe('BLOCKED');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 429 }).verdict).toBe('BLOCKED');
    expect(classifyStoreSourcePage({ ...base0, markers: ['block.access-denied-title', 'block.reference-number'] }).verdict).toBe('BLOCKED');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 503 }).verdict).toBe('BLOCKED');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 500 }).verdict).toBe('ERROR');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 404 }).verdict).toBe('ERROR');
    expect(classifyStoreSourcePage({ ...base0, httpStatus: null, navigationError: 'net::ERR_NAME_NOT_RESOLVED' }).verdict).toBe('ERROR');
    expect(classifyStoreSourcePage({ ...base0, markers: ['dealercom.vdp-widget'] }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(classifyStoreSourcePage({ ...base0, markers: ['dealercom.ddc-vehicle-vin'] }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(classifyStoreSourcePage({ ...base0, markers: vdp }).verdict).toBe('ACCESSIBLE_VDP');
    // Without DDC.siteSettings.siteId the Store reads no Dealer.com page state and mounts no button (0d14a5c
    // src/lib/pageState.ts:72, src/content/dealer/vdp.ts:43-50), so it is not a Gate S1 PASS.
    const noSiteId = classifyStoreSourcePage({ ...base0, markers: ['dealercom.vdp-widget', 'dealercom.ddc-vehicle-vin'] });
    expect(noSiteId.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(noSiteId.reason).toMatch(/siteId/);
    expect(classifyStoreSourcePage({ ...base0, markers: ['dealercom.vdp-widget', 'dealercom.ddc-site-id'] }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(classifyStoreSourcePage({ ...base0, markers: ['dealerinspire.car-vin-matches-url'] }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(
      classifyStoreSourcePage({ ...base0, markers: ['dealerinspire.config', 'dealerinspire.car-vin-matches-url'] }).verdict,
    ).toBe('ACCESSIBLE_VDP');
    // A page titled exactly "Access Denied" counts as a block even without a reference number (the conservative reading,
    // and the Store's own regression rule), and a block wins over any vehicle marker.
    expect(classifyStoreSourcePage({ ...base0, markers: ['block.access-denied-title'] }).verdict).toBe('BLOCKED');
    expect(
      classifyStoreSourcePage({ ...base0, markers: ['block.access-denied-title', 'dealercom.vdp-widget', 'dealercom.ddc-vehicle-vin'] }).verdict,
    ).toBe('BLOCKED');
  });

  it('gives ACCESSIBLE_VDP only for one navigation that ended on the requested address, as Gate S1 needs', () => {
    expect(classifyStoreSourcePage({ ...base0, markers: vdp }).verdict).toBe('ACCESSIBLE_VDP');
    // The page loaded another page by itself: a self-reloading interstitial looks like this. Never waited out.
    const self = classifyStoreSourcePage({ ...base0, markers: vdp, navigations: 2 });
    expect(self.verdict).toBe('CHALLENGE');
    expect(self.reason).toMatch(/by itself/);
    // Also when the page could not be read because it was replacing itself.
    expect(classifyStoreSourcePage({ ...base0, navigations: 3, navigationError: 'page-read-failed' }).verdict).toBe('CHALLENGE');
    // A redirect elsewhere: another origin, or another path on the same origin.
    expect(classifyStoreSourcePage({ ...base0, markers: vdp, finalUrl: 'https://dealer.other.test/used/x.htm' }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(classifyStoreSourcePage({ ...base0, markers: vdp, finalUrl: 'https://www.example-dealer.test/used/y.htm' }).verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(classifyStoreSourcePage({ ...base0, markers: vdp, finalUrl: null }).verdict).toBe('ERROR');
    // No navigation seen at all is not a page load.
    expect(classifyStoreSourcePage({ ...base0, markers: vdp, navigations: 0 }).verdict).toBe('ERROR');
    // Block and challenge readings still win over a redirect.
    expect(classifyStoreSourcePage({ ...base0, httpStatus: 403, finalUrl: 'https://dealer.other.test/x' }).verdict).toBe('BLOCKED');
  });

  it("follows the Store's Dealer.com order: a results widget means a results page, even with a vehicle widget", () => {
    const r = classifyStoreSourcePage({ ...base0, markers: [...vdp, 'dealercom.srp-widget'] });
    expect(r.verdict).toBe('NOT_A_VEHICLE_PAGE');
    expect(r.reason).toMatch(/results/);
  });
});
