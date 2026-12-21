import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type LaunchOptions } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hostAllowed, PageFetcher, RETURNED_HEADERS, type PageFetcherOptions } from '../src/inventory-agent/fetcher.js';
import { AGENT_TEST_LOOPBACK } from '../src/inventory-agent/for-tests.js';
import { FetchResultSchema, type FetchRequest, type FetchResultBody } from '../src/shared/inventory-protocol.js';
import { DENIED_BODY, IMAGE_BODY, PAGE_BODY, startFixtureSite, type FixtureSite } from './fixtures/inventory-agent/site.js';

/*
 * The agent's page fetcher against a loopback site, with real Chromium. Headless here (Windows and CI have no
 * display); the box runs the same class headed. Loopback is reachable only through the test-only symbol. The test
 * setup (test/setup/network-isolation.ts) keeps every browser started here from resolving any name but localhost.
 */

let site: FixtureSite;
const fetchers: PageFetcher[] = [];
let launches: Browser[] = [];

beforeAll(async () => {
  site = await startFixtureSite();
});
afterAll(async () => {
  await site.close();
});
afterEach(async () => {
  for (const fetcher of fetchers.splice(0)) await fetcher.close();
  launches = [];
  site.seen.length = 0;
});

/** A fetcher for tests: headless, loopback allowed, and every browser it starts is recorded. */
function fetcherFor(options: PageFetcherOptions = {}): PageFetcher {
  const fetcher = new PageFetcher({
    headless: true,
    allowLoopbackForTests: AGENT_TEST_LOOPBACK,
    launch: async (launchOptions: LaunchOptions) => {
      const browser = await chromium.launch(launchOptions);
      launches.push(browser);
      return browser;
    },
    ...options,
  });
  fetchers.push(fetcher);
  return fetcher;
}

let seq = 0;
function request(pathname: string, over: Partial<FetchRequest> = {}): FetchRequest {
  return { id: `req-${++seq}-abcdef`, url: `${site.origin}${pathname}`, kind: 'document', allowed_hosts: ['127.0.0.1'], timeout_ms: 20_000, max_bytes: 1024 * 1024, ...over };
}

function ok(result: FetchResultBody): Extract<FetchResultBody, { ok: true }> {
  expect(FetchResultSchema.safeParse(result).success).toBe(true);
  if (!result.ok) throw new Error(`expected a response, got ${result.code}: ${result.detail}`);
  return result;
}

function failed(result: FetchResultBody): Extract<FetchResultBody, { ok: false }> {
  expect(FetchResultSchema.safeParse(result).success).toBe(true);
  if (result.ok) throw new Error(`expected a failure, got status ${result.status}`);
  return result;
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('inventory agent: page fetcher', () => {
  it('returns the raw document byte for byte and loads nothing else of the page', async () => {
    const fetcher = fetcherFor();
    const result = ok(await fetcher.fetch(request('/page')));
    expect(result.status).toBe(200);
    expect(result.final_url).toBe(`${site.origin}/page`);
    expect(Buffer.from(result.body_base64, 'base64').equals(PAGE_BODY)).toBe(true);
    // Only the names the contract lists, lower-case; no cookie and no other header leaves the box.
    expect(result.headers).toEqual({
      'content-type': 'text/html; charset=windows-1252',
      etag: '"page-v1"',
      'last-modified': 'Tue, 01 Dec 2026 08:00:00 GMT',
      'x-robots-tag': 'noarchive',
      server: 'fixture',
    });
    for (const name of Object.keys(result.headers)) expect(RETURNED_HEADERS as readonly string[]).toContain(name);
    // The page's script, style sheet, image, frame and its /beacon calls: none was requested.
    await settle(400);
    expect(site.seen).toEqual(['GET /page']);
    expect(fetcher.fetchesDone).toBe(1);
    expect(fetcher.browserOpen).toBe(true);
  });

  it('launches lazily and uses one browser for consecutive requests', async () => {
    const fetcher = fetcherFor();
    expect(launches).toHaveLength(0);
    expect(fetcher.browserOpen).toBe(false);
    ok(await fetcher.fetch(request('/page')));
    ok(await fetcher.fetch(request('/page')));
    expect(launches).toHaveLength(1);
    expect(launches[0]!.contexts()).toHaveLength(1);
    expect(launches[0]!.contexts()[0]!.pages()).toHaveLength(1);
    // The page is left blank between requests.
    expect(launches[0]!.contexts()[0]!.pages()[0]!.url()).toBe('about:blank');
  });

  it('follows a redirect onto an allowed host and reports the final address', async () => {
    const result = ok(await fetcherFor().fetch(request('/redirect-same')));
    expect(result.final_url).toBe(`${site.origin}/page`);
    expect(Buffer.from(result.body_base64, 'base64').equals(PAGE_BODY)).toBe(true);
    expect(site.seen).toEqual(['GET /redirect-same', 'GET /page']);
  });

  it('refuses a redirect onto a host that is not allowed, before that host is contacted', async () => {
    const result = failed(await fetcherFor().fetch(request('/redirect-out')));
    expect(result.code).toBe('HOST_NOT_ALLOWED');
    expect(result.detail).toContain('localhost');
    expect(site.seen).toEqual(['GET /redirect-out']);
  });

  it('refuses a redirect onto an allowed name that resolves to a private address', async () => {
    const fetcher = fetcherFor({ resolve: async (host) => (host === 'intranet.example' ? ['192.168.1.20'] : ['127.0.0.1']) });
    const result = failed(await fetcher.fetch(request('/redirect-intranet', { allowed_hosts: ['127.0.0.1', '*.example'] })));
    expect(result.code).toBe('ADDRESS_NOT_ALLOWED');
    expect(result.detail).toContain('private address');
  });

  it('refuses a first address outside the allowed hosts without starting a browser', async () => {
    const result = failed(await fetcherFor().fetch(request('/page', { allowed_hosts: ['dealer.example', '*.dealer.example'] })));
    expect(result.code).toBe('HOST_NOT_ALLOWED');
    expect(launches).toHaveLength(0);
    expect(site.seen).toEqual([]);
  });

  it('refuses loopback and private addresses without the test-only option', async () => {
    const production = new PageFetcher({ headless: true, launch: async () => Promise.reject(new Error('must not launch')) });
    fetchers.push(production);
    const loopback = failed(await production.fetch(request('/page')));
    expect(loopback.code).toBe('ADDRESS_NOT_ALLOWED');
    expect(loopback.detail).toContain('loopback');
    const byName = failed(await production.fetch(request('/page', { url: `http://localhost:${site.port}/page`, allowed_hosts: ['localhost'] })));
    expect(byName.code).toBe('ADDRESS_NOT_ALLOWED');
    for (const address of ['10.0.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.9', '[::1]', '[fd00::1]']) {
      const result = failed(await production.fetch(request('/', { url: `http://${address}/`, allowed_hosts: [address] })));
      expect(result.code, address).toBe('ADDRESS_NOT_ALLOWED');
    }
    // A public-looking name whose DNS answer includes one private address is refused as a whole.
    const mixed = new PageFetcher({ headless: true, resolve: async () => ['93.184.216.34', '10.1.2.3'], launch: async () => Promise.reject(new Error('must not launch')) });
    fetchers.push(mixed);
    const result = failed(await mixed.fetch(request('/', { url: 'https://www.dealer.example/', allowed_hosts: ['www.dealer.example'] })));
    expect(result.code).toBe('ADDRESS_NOT_ALLOWED');
    expect(site.seen).toEqual([]);
  });

  it('accepts only the for-tests symbol for the loopback allowance', () => {
    for (const lookAlike of [true, 'inventory-agent-loopback-for-tests', Symbol('inventory-agent-loopback-for-tests'), {}]) {
      expect(() => new PageFetcher({ allowLoopbackForTests: lookAlike as never })).toThrow(/for-tests symbol/);
    }
    // The production entry points never mention the allowance.
    for (const file of ['main.ts', 'fetch-once.ts', 'agent.ts', 'cloud.ts', 'config.ts']) {
      const source = readFileSync(fileURLToPath(new URL(`../src/inventory-agent/${file}`, import.meta.url)), 'utf8');
      expect(source, file).not.toMatch(/for-tests|allowLoopbackForTests|AGENT_TEST_LOOPBACK/);
    }
  });

  it('refuses schemes other than http and https', async () => {
    const result = failed(await fetcherFor().fetch(request('/', { url: 'file:///etc/passwd', allowed_hosts: ['127.0.0.1'] })));
    expect(result.code).toBe('HOST_NOT_ALLOWED');
    expect(launches).toHaveLength(0);
  });

  it('returns image bytes for an image request', async () => {
    const result = ok(await fetcherFor().fetch(request('/image.png', { kind: 'image' })));
    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toBe('image/png');
    expect(Buffer.from(result.body_base64, 'base64').equals(IMAGE_BODY)).toBe(true);
    expect(site.seen).toEqual(['GET /image.png']);
  });

  it('returns the decoded bytes of a compressed response', async () => {
    const result = ok(await fetcherFor().fetch(request('/gzip')));
    expect(Buffer.from(result.body_base64, 'base64').equals(PAGE_BODY)).toBe(true);
  });

  it('asks the site again for an address it fetched before, never the browser cache', async () => {
    const fetcher = fetcherFor();
    const first = ok(await fetcher.fetch(request('/cacheable')));
    const second = ok(await fetcher.fetch(request('/cacheable')));
    expect(site.seen).toEqual(['GET /cacheable', 'GET /cacheable']);
    expect(Buffer.from(first.body_base64, 'base64').toString()).toBe('<p>request 1</p>');
    expect(Buffer.from(second.body_base64, 'base64').toString()).toBe('<p>request 2</p>');
  });

  it('returns a response the browser would otherwise download, and an empty one', async () => {
    const fetcher = fetcherFor();
    const download = ok(await fetcher.fetch(request('/download')));
    expect(download.headers['content-type']).toBe('application/octet-stream');
    expect(Buffer.from(download.body_base64, 'base64').equals(IMAGE_BODY)).toBe(true);
    const empty = ok(await fetcher.fetch(request('/no-content')));
    expect(empty.status).toBe(204);
    expect(empty.body_base64).toBe('');
  });

  it('answers TOO_LARGE for a body above max_bytes, declared or not', async () => {
    const fetcher = fetcherFor();
    const declared = failed(await fetcher.fetch(request('/big-declared', { max_bytes: 10_000 })));
    expect(declared.code).toBe('TOO_LARGE');
    const chunked = failed(await fetcher.fetch(request('/big-chunked', { max_bytes: 10_000 })));
    expect(chunked.code).toBe('TOO_LARGE');
    // The limit is inclusive: a body of exactly max_bytes is returned.
    const exact = ok(await fetcher.fetch(request('/page', { max_bytes: PAGE_BODY.length })));
    expect(Buffer.from(exact.body_base64, 'base64')).toHaveLength(PAGE_BODY.length);
    expect(failed(await fetcher.fetch(request('/page', { max_bytes: PAGE_BODY.length - 1 }))).code).toBe('TOO_LARGE');
  });

  it('answers TIMEOUT when no response or no complete body arrives in time, and keeps working', async () => {
    const fetcher = fetcherFor();
    const started = Date.now();
    expect(failed(await fetcher.fetch(request('/never', { timeout_ms: 1500 }))).code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(failed(await fetcher.fetch(request('/stalled-body', { timeout_ms: 1500 }))).code).toBe('TIMEOUT');
    expect(ok(await fetcher.fetch(request('/page'))).status).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it("passes a site's own refusal through as a response", async () => {
    const fetcher = fetcherFor();
    const denied = ok(await fetcher.fetch(request('/denied')));
    expect(denied.status).toBe(403);
    expect(denied.headers).toEqual({ 'content-type': 'text/html', server: 'AkamaiGHost', 'retry-after': '120' });
    expect(Buffer.from(denied.body_base64, 'base64').equals(DENIED_BODY)).toBe(true);
    const missing = ok(await fetcher.fetch(request('/missing')));
    expect(missing.status).toBe(404);
    expect(Buffer.from(missing.body_base64, 'base64').toString()).toBe('not here');
    expect(fetcher.lastError).toBeUndefined();
  });

  it('answers NETWORK when nothing listens at the address', async () => {
    // Port 1 on loopback: connection refused.
    const result = failed(await fetcherFor().fetch(request('/', { url: 'http://127.0.0.1:1/' })));
    expect(result.code).toBe('NETWORK');
    expect(result.detail).toMatch(/^ERR_/);
  });

  it('answers BROWSER when the browser dies mid-request and starts a fresh one for the next', async () => {
    const fetcher = fetcherFor();
    ok(await fetcher.fetch(request('/page')));
    const pending = fetcher.fetch(request('/never', { timeout_ms: 30_000 }));
    await site.waitFor('/never');
    const cdp = await launches[0]!.newBrowserCDPSession();
    // The browser dies without answering this command, so it is not awaited.
    void cdp.send('Browser.crash').catch(() => undefined);
    const result = failed(await pending);
    expect(result.code).toBe('BROWSER');
    expect(fetcher.browserOpen).toBe(false);
    expect(fetcher.lastError).toMatch(/^BROWSER:/);

    const after = ok(await fetcher.fetch(request('/page')));
    expect(Buffer.from(after.body_base64, 'base64').equals(PAGE_BODY)).toBe(true);
    expect(launches).toHaveLength(2);
    expect(launches[0]!.isConnected()).toBe(false);
  });

  it('answers BROWSER when the browser cannot start, and tries again on the next request', async () => {
    let attempts = 0;
    const fetcher = fetcherFor({
      launch: async (options) => {
        attempts += 1;
        if (attempts === 1) throw new Error('Executable does not exist at /nowhere/chrome\nlong call log');
        const browser = await chromium.launch(options);
        launches.push(browser);
        return browser;
      },
    });
    const first = failed(await fetcher.fetch(request('/page')));
    expect(first.code).toBe('BROWSER');
    expect(first.detail).not.toContain('call log');
    expect(ok(await fetcher.fetch(request('/page'))).status).toBe(200);
    expect(attempts).toBe(2);
  });

  it('closes the browser after the idle time and starts a new one for the next request', async () => {
    const fetcher = fetcherFor({ idleCloseMs: 300 });
    ok(await fetcher.fetch(request('/page')));
    expect(fetcher.browserOpen).toBe(true);
    const until = Date.now() + 10_000;
    while ((fetcher.browserOpen || launches[0]!.isConnected()) && Date.now() < until) await settle(50);
    expect(fetcher.browserOpen).toBe(false);
    expect(launches[0]!.isConnected()).toBe(false);
    ok(await fetcher.fetch(request('/page')));
    expect(launches).toHaveLength(2);
  });

  it('replaces the browser after its navigation budget', async () => {
    const fetcher = fetcherFor({ maxNavigations: 2 });
    ok(await fetcher.fetch(request('/page')));
    expect(fetcher.browserOpen).toBe(true);
    ok(await fetcher.fetch(request('/page')));
    expect(fetcher.browserOpen).toBe(false);
    ok(await fetcher.fetch(request('/page')));
    expect(launches).toHaveLength(2);
  });

  it('answers LOW_MEMORY and starts no browser while the machine is below the floor', async () => {
    let available = 900;
    const fetcher = fetcherFor({ minAvailableMib: 1500, readAvailableMib: () => available });
    const result = failed(await fetcher.fetch(request('/page')));
    expect(result.code).toBe('LOW_MEMORY');
    expect(result.detail).toContain('900');
    expect(launches).toHaveLength(0);
    expect(site.seen).toEqual([]);
    available = 4000;
    expect(ok(await fetcher.fetch(request('/page'))).status).toBe(200);
    // The floor guards the launch only: an open browser keeps serving.
    available = 900;
    expect(ok(await fetcher.fetch(request('/page'))).status).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it('launches headed by default with no flag beyond the window position, and headless only on request', async () => {
    const seen: LaunchOptions[] = [];
    const refuse = async (options: LaunchOptions): Promise<Browser> => {
      seen.push(options);
      throw new Error('not launched in this test');
    };
    const display = { display: ':104', env: { DISPLAY: ':104', XAUTHORITY: '/state/x11/Xauthority' }, alive: () => true, stop: async () => void stops.push('stopped') };
    const stops: string[] = [];
    const headed = new PageFetcher({ allowLoopbackForTests: AGENT_TEST_LOOPBACK, launch: refuse, platform: 'linux', startDisplay: async () => display });
    expect(failed(await headed.fetch(request('/page'))).code).toBe('BROWSER');
    const given = new PageFetcher({ allowLoopbackForTests: AGENT_TEST_LOOPBACK, launch: refuse, platform: 'linux', display: ':7', startDisplay: async () => Promise.reject(new Error('not needed')) });
    expect(failed(await given.fetch(request('/page'))).code).toBe('BROWSER');
    const headless = new PageFetcher({ headless: true, allowLoopbackForTests: AGENT_TEST_LOOPBACK, launch: refuse, platform: 'linux', startDisplay: async () => Promise.reject(new Error('not needed')) });
    expect(failed(await headless.fetch(request('/page'))).code).toBe('BROWSER');

    expect(seen[0]).toMatchObject({ headless: false, args: ['--window-position=0,0'], handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false });
    expect((seen[0]!.env as Record<string, string>)['DISPLAY']).toBe(':104');
    expect((seen[0]!.env as Record<string, string>)['XAUTHORITY']).toBe('/state/x11/Xauthority');
    // The private display is stopped again when the browser does not come up.
    expect(stops).toEqual(['stopped']);
    expect((seen[1]!.env as Record<string, string>)['DISPLAY']).toBe(':7');
    expect(seen[2]!.headless).toBe(true);
    expect(seen[2]!.args).toBeUndefined();
    for (const options of seen) {
      expect(Object.keys(options).sort().filter((k) => !['args', 'env', 'headless', 'handleSIGTERM', 'handleSIGINT', 'handleSIGHUP'].includes(k))).toEqual([]);
    }
  });

  it('matches allowed hosts exactly or as subdomains of a "*." entry', () => {
    expect(hostAllowed('www.dealer.example', ['www.dealer.example'])).toBe(true);
    expect(hostAllowed('dealer.example', ['www.dealer.example'])).toBe(false);
    expect(hostAllowed('pictures.cdn.example', ['*.cdn.example'])).toBe(true);
    expect(hostAllowed('cdn.example', ['*.cdn.example'])).toBe(false);
    expect(hostAllowed('evilcdn.example', ['*.cdn.example'])).toBe(false);
    expect(hostAllowed('cdn.example.evil.test', ['*.cdn.example'])).toBe(false);
  });
});
