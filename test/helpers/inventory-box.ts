import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { chromium } from 'playwright';
import type { BrokerClock } from '../../src/cloud/services/box-fetch.js';
import { vinCheckDigit } from '../../src/cloud/inventory/normalize/index.js';
import { InventoryAgent, type AgentFetcher } from '../../src/inventory-agent/agent.js';
import { AgentCloudClient } from '../../src/inventory-agent/cloud.js';
import { PageFetcher, type PageFetcherOptions } from '../../src/inventory-agent/fetcher.js';
import { AGENT_TEST_LOOPBACK } from '../../src/inventory-agent/for-tests.js';
import { loadOrCreateAgentKey, type AgentKey } from '../../src/inventory-agent/identity.js';
import {
  agentChallengeText,
  AgentChallengeResponseSchema,
  AgentPollResponseSchema,
  AgentTokenResponseSchema,
  INVENTORY_AGENT_CAPABILITY,
  INVENTORY_ROUTES,
  type FetchRequest,
  type FetchResultBody,
} from '../../src/shared/inventory-protocol.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../src/shared/protocol.js';

/*
 * What test/e2e.inventory-box.test.ts stands on: a synthetic Dealer.com-style dealership website and its photo host on
 * loopback, the clocks the test moves by hand, and the wiring of the REAL box inventory agent (src/inventory-agent:
 * key, cloud client, poll loop, browser page fetcher) the way src/inventory-agent/main.ts wires it, with the test-only
 * allowances that entry point never has: loopback addresses, a headless browser where no display exists, and the photo
 * host's made-up name pointed at this machine.
 * Nothing in here stands in for product behaviour: the site is a web server, the agent is the product's own classes.
 */

// ---------------------------------------------------------------------------------------------------------------
// Clocks

/** The sync's and the cloud fetcher's clock: real time plus what the polite delays "slept" and what the test skipped. */
export class SimClock {
  offset = 0;
  now = (): number => Date.now() + this.offset;
  sleep = async (ms: number): Promise<void> => {
    this.offset += ms;
  };
  /** Moves time forward without waiting. */
  jump(ms: number): void {
    this.offset += ms;
  }
}

/**
 * The broker's clock: real time and real timers (the agent's long poll really waits), plus advance(), which moves the
 * broker's time forward and fires every timer that is then due. That is how a test reaches "no poll for 90 seconds"
 * and "taken and not answered within its timeout" without waiting for them.
 */
export class BrokerTestClock implements BrokerClock {
  private offset = 0;
  private seq = 0;
  private readonly timers = new Map<number, { due: number; run: () => void; real: NodeJS.Timeout }>();

  now(): number {
    return Date.now() + this.offset;
  }

  setTimeout(run: () => void, ms: number): unknown {
    const id = ++this.seq;
    const real = setTimeout(() => {
      this.timers.delete(id);
      run();
    }, ms);
    real.unref();
    this.timers.set(id, { due: this.now() + ms, run, real });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const timer = this.timers.get(handle as number);
    if (!timer) return;
    clearTimeout(timer.real);
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    this.offset += ms;
    const now = this.now();
    for (const [id, timer] of [...this.timers]) {
      if (timer.due > now || !this.timers.has(id)) continue;
      clearTimeout(timer.real);
      this.timers.delete(id);
      timer.run();
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The lot: what the dealership has for sale, as the test changes it between runs

export interface LotVehicle {
  vin: string;
  stock: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  condition: 'used' | 'new';
  /** Absent for a new vehicle: the site carries no odometer reading for it. */
  mileage?: number;
  /**
   * Whole dollars: the price the site prints as final ("Net Price", documentary fee included), which is the price the
   * Dealer.com type reads. The asking price the page also shows is this less the fee. Or the site's "call us"
   * placeholder.
   */
  price: number | 'PLEASE_CALL';
  /** How many photos the page lists. */
  photos: number;
  /** Bumped by the test to change the photo set's addresses. */
  photoVersion: number;
  comments: string;
  exterior: string;
  interior: string;
  /** Synthetic status text; the Dealer.com config does not read it (see the sold case in the test). */
  status: string;
}

const MAKES: ReadonlyArray<readonly [make: string, model: string, wmi: string]> = [
  ['Toyota', 'Camry', '4T1'],
  ['Toyota', 'Tundra', '5TF'],
  ['Honda', 'Civic', '2HG'],
  ['Ford', 'F-150', '1FT'],
  ['Subaru', 'Outback', '4S4'],
  ['Mazda', 'CX-5', 'JM3'],
];
const TRIMS = ['SE', 'XLT', 'Limited', 'Sport', 'Touring'];
const COLOURS = ['Summit White', 'Supersonic Red', 'Midnight Black', 'Classic Silver Metallic'];

/** A 17-character VIN with a correct check digit, different for every `n`. */
export function fixtureVin(wmi: string, n: number): string {
  const draft = `${wmi}BA1C20L1${String(100000 + n).slice(-6)}`;
  return draft.slice(0, 8) + vinCheckDigit(draft)! + draft.slice(9);
}

export function makeVehicle(n: number, over: Partial<LotVehicle> = {}): LotVehicle {
  const [make, model, wmi] = MAKES[n % MAKES.length]!;
  const condition = over.condition ?? 'used';
  const base: LotVehicle = {
    vin: fixtureVin(wmi, n),
    stock: `QA${1000 + n}`,
    year: condition === 'new' ? 2026 : 2015 + (n % 10),
    make,
    model,
    trim: TRIMS[n % TRIMS.length]!,
    condition,
    price: 15_995 + n * 137,
    photos: 2,
    photoVersion: 1,
    comments: `Synthetic test vehicle number ${n}. One owner, clean history.`,
    exterior: COLOURS[n % COLOURS.length]!,
    interior: 'Black',
    status: 'Live',
  };
  if (condition === 'used') base.mileage = 20_000 + n * 1_111;
  return { ...base, ...over };
}

/**
 * About 60 vehicles in the page's order: used ones with mileage and price, new ones without an odometer reading (every
 * fifth), one "PLEASE_CALL" price, one used vehicle without an odometer reading, one with more photos than a vehicle
 * may carry, one whose comments hold HTML breaks.
 */
export function makeLot(count = 60): LotVehicle[] {
  const lot: LotVehicle[] = [];
  for (let n = 0; n < count; n++) {
    if (n === 0) lot.push(makeVehicle(n, { photos: 22 }));
    else if (n === 7) lot.push(makeVehicle(n, { price: 'PLEASE_CALL', photos: 1 }));
    else if (n === 11) {
      // A used vehicle whose page gives no odometer reading: not a vehicle until someone supplies the mileage.
      const noReading = makeVehicle(n);
      delete noReading.mileage;
      lot.push(noReading);
    } else if (n === 3) lot.push(makeVehicle(n, { comments: 'COME SEE US!\n<br>\n<br>\n- One Owner\n<br>\n- Leather Seats' }));
    else if (n % 5 === 4) lot.push(makeVehicle(n, { condition: 'new' }));
    else lot.push(makeVehicle(n));
  }
  return lot;
}

const dollars = (n: number): string => `$${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

export const photoPath = (v: LotVehicle, n: number): string => `/p/${v.stock}/v${v.photoVersion}/${n}.jpg`;
/** The bytes the photo host serves for a photo: different for every photo and version. */
export const photoBytes = (pathname: string): Buffer => Buffer.from(`synthetic photo ${pathname}`);
export const vehiclePagePath = (v: LotVehicle): string =>
  `/${v.condition === 'new' ? 'new' : 'used'}/${v.make}/${v.year}-${v.make}-${v.model}-${v.vin.toLowerCase()}.htm`;

/** One vehicle as a Dealer.com listing page carries it (the fields docs/ops/inventory-configs/dealer-com.json reads, and some it does not). */
/** The documentary fee the synthetic site prints on every priced vehicle, in whole dollars. */
export const DOCUMENTARY_FEE = 225;

function itemOf(v: LotVehicle, photoOrigin: string): Record<string, unknown> {
  const tracking: { name: string; value: string }[] = [
    { name: 'transmission', value: 'Automatic' },
    { name: 'exteriorColor', value: v.exterior },
    { name: 'interiorColor', value: v.interior },
  ];
  const attributes: { name: string; label: string; value: string }[] = [
    { name: 'exteriorColor', label: 'Exterior Color', value: v.exterior },
    { name: 'stockNumber', label: 'Stock Number', value: v.stock },
    { name: 'comments', label: 'Comments', value: v.comments },
  ];
  if (v.mileage !== undefined) {
    tracking.push({ name: 'odometer', value: String(v.mileage) });
    attributes.unshift({ name: 'odometer', label: 'Mileage', value: `${dollars(v.mileage).slice(1)} miles` });
  }
  const priced = typeof v.price === 'number';
  // The page's lines: asking price + documentary fee = Net Price (v.price).
  const asking = priced ? (v.price as number) - DOCUMENTARY_FEE : 0;
  return {
    trackingAttributes: tracking,
    trackingPricing: priced
      ? { internetPrice: dollars(v.price as number), salePrice: String(asking + 2000), retailValue: '0', msrp: '0', askingPrice: dollars(asking) }
      : { internetPrice: '0', salePrice: '0', retailValue: '0', msrp: '0', askingPrice: 'PLEASE_CALL' },
    certified: false,
    condition: v.condition === 'new' ? 'New' : 'Pre-Owned',
    year: v.year,
    attributes,
    images: Array.from({ length: v.photos }, (_unused, i) => ({ alt: `${v.year} ${v.make} ${v.model}`, id: String(i), uri: `${photoOrigin}${photoPath(v, i + 1)}` })),
    link: vehiclePagePath(v),
    make: v.make,
    model: v.model,
    pricing: priced
      ? {
          retailPrice: dollars(asking),
          dprice: [
            { label: 'THE RIGHT PRICE', typeClass: 'askingPrice', value: dollars(asking) },
            { label: 'Documentary Fee', typeClass: 'totalFees', value: dollars(DOCUMENTARY_FEE) },
            { label: 'Net Price', typeClass: 'internetPrice', value: dollars(v.price as number) },
          ],
        }
      : { ePriceStatus: 'NON_APPLICABLE' },
    status: v.status,
    stockNumber: v.stock,
    trim: v.trim,
    type: v.condition === 'new' ? 'new' : 'used',
    vin: v.vin,
  };
}

export const PAGE_SIZE = 24;
export const LISTING_PATH = '/all-inventory/index.htm';
export const listingPath = (start: number): string => `${LISTING_PATH}?start=${start}`;

/** A listing page the way the first real site writes it: several widget states, the inventory one among them. */
export function listingHtml(lot: readonly LotVehicle[], start: number, photoOrigin: string): string {
  const data = {
    moreRequestData: { pageAlias: 'INVENTORY_LISTING_DEFAULT_AUTO_ALL' },
    WIS: {
      pageInfo: { totalCount: lot.length, pageSize: PAGE_SIZE, pageStart: start },
      inventory: lot.slice(start, start + PAGE_SIZE).map((v) => itemOf(v, photoOrigin)),
      incentives: {},
    },
    requestData: { deviceType: 'DESKTOP' },
  };
  return [
    '<!DOCTYPE html><html><head><title>All Inventory | QA Motors (synthetic)</title></head><body>',
    '<h1>All Inventory</h1><div id="inventory-results"></div>',
    '<script type="text/javascript">',
    'window.DDC = window.DDC || {}; DDC.WS = DDC.WS || {}; DDC.WS.state = DDC.WS.state || {};',
    "DDC.WS.state['ws-inv-paging'] = DDC.WS.state['ws-inv-paging'] || {};",
    `DDC.WS.state['ws-inv-paging']['inventory-paging1'] = {"requestData":{"widgetName":"ws-inv-paging"},"prefs":{}};`,
    "DDC.WS.state['ws-inv-data'] = DDC.WS.state['ws-inv-data'] || {};",
    `DDC.WS.state['ws-inv-data']['inventory-data-bus2'] = ${JSON.stringify(data)};`,
    "DDC.WS.state['ws-inv-filters'] = DDC.WS.state['ws-inv-filters'] || {};",
    '</script></body></html>',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// The two web servers

export interface SeenRequest {
  /** Path with query. */
  path: string;
  userAgent: string;
  /** What the server did with it. */
  answered: 'ok' | 'not-found' | 'refused-headless' | 'refused-not-a-browser' | 'cut' | 'challenge' | 'denied' | 'truncated' | 'held';
}

export type Fault = 'cut' | 'challenge' | 'denied' | 'truncated';

export interface Hold {
  /** Resolves when a matching request has arrived and is being held. */
  arrived: Promise<void>;
  /** Answers the held request normally and stops holding. */
  release(): void;
  /** Stops holding and cuts the held connection without an answer. */
  drop(): void;
}

export interface FixtureServer {
  origin: string;
  host: string;
  port: number;
  requests: SeenRequest[];
  /** Requests answered with a real page or photo since `from` (an index into requests). */
  served(from?: number): SeenRequest[];
  /** Answers every request whose path matches with a fault until clearFaults(). */
  fault(match: (path: string) => boolean, kind: Fault): void;
  clearFaults(): void;
  /** Holds the first request whose path matches (and, with `after`, only once that many matching requests were served). */
  hold(match: (path: string) => boolean, after?: number): Hold;
  /** Every connection is cut without an answer until up(). */
  down(): void;
  up(): void;
  close(): Promise<void>;
}

export interface FixtureServerOptions {
  /** The host the server is addressed by: 127.0.0.1 for the site, a name of its own for the photo host. It always listens on 127.0.0.1. */
  host: string;
  /** Answer 403 "Access Denied" to a browser that says it is headless, as the first real site does. */
  refuseHeadless: boolean;
  /** The body for a path (with query), or null for 404. */
  route(path: string): { type: string; body: string | Buffer } | null;
}

const CHALLENGE_PAGE = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing the site.</p></body></html>';
const DENIED_PAGE = '<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don\'t have permission to access this page. Reference #18.synthetic</body></html>';

/** Only an ordinary Chrome-family browser is served: the cloud process and plain HTTP clients are not. */
const isBrowser = (userAgent: string): boolean => /^Mozilla\/5\.0 .*Chrome\/\d+/.test(userAgent);

export async function startFixtureServer(options: FixtureServerOptions): Promise<FixtureServer> {
  const requests: SeenRequest[] = [];
  const faults: { match: (path: string) => boolean; kind: Fault }[] = [];
  const holds: { match: (path: string) => boolean; after: number; seen: number; arrive: () => void; held: { req: IncomingMessage; res: ServerResponse; entry: SeenRequest } | null; done: boolean }[] = [];
  const sockets = new Set<Socket>();
  let isDown = false;

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer) => {
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
    res.end(body);
  };

  const answer = (res: ServerResponse, entry: SeenRequest) => {
    const found = options.route(entry.path);
    if (!found) {
      entry.answered = 'not-found';
      return send(res, 404, 'text/html; charset=utf-8', '<!DOCTYPE html><title>Not found</title><h1>Page not found</h1>');
    }
    entry.answered = 'ok';
    send(res, 200, found.type, found.body);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.invalid');
    const entry: SeenRequest = { path: url.pathname + url.search, userAgent: String(req.headers['user-agent'] ?? ''), answered: 'ok' };
    requests.push(entry);
    if (isDown) {
      entry.answered = 'cut';
      return void req.socket.destroy();
    }
    if (!isBrowser(entry.userAgent)) {
      entry.answered = 'refused-not-a-browser';
      return send(res, 403, 'text/html', DENIED_PAGE);
    }
    if (options.refuseHeadless && entry.userAgent.includes('HeadlessChrome')) {
      entry.answered = 'refused-headless';
      return send(res, 403, 'text/html', DENIED_PAGE);
    }
    const fault = faults.find((f) => f.match(entry.path));
    if (fault) {
      entry.answered = fault.kind;
      if (fault.kind === 'cut') return void req.socket.destroy();
      if (fault.kind === 'challenge') return send(res, 403, 'text/html; charset=utf-8', CHALLENGE_PAGE);
      if (fault.kind === 'denied') return send(res, 403, 'text/html', DENIED_PAGE);
      // A complete HTTP response whose page stops in the middle of its embedded data.
      const whole = options.route(entry.path);
      const text = whole ? whole.body.toString() : '';
      return send(res, 200, whole?.type ?? 'text/html; charset=utf-8', text.slice(0, Math.floor(text.length * 0.6)));
    }
    const hold = holds.find((h) => !h.done && h.held === null && h.match(entry.path));
    if (hold) {
      if (hold.seen >= hold.after) {
        entry.answered = 'held';
        hold.held = { req, res, entry };
        hold.arrive();
        return;
      }
      hold.seen += 1;
    }
    answer(res, entry);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (isDown) socket.destroy();
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

  return {
    origin: `http://${options.host}:${port}`,
    host: options.host,
    port,
    requests,
    served: (from = 0) => requests.slice(from).filter((r) => r.answered === 'ok'),
    fault: (match, kind) => void faults.push({ match, kind }),
    clearFaults: () => void faults.splice(0),
    hold(match, after = 0) {
      let arrive!: () => void;
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const hold = { match, after, seen: 0, arrive, held: null as { req: IncomingMessage; res: ServerResponse; entry: SeenRequest } | null, done: false };
      holds.push(hold);
      return {
        arrived,
        release() {
          hold.done = true;
          if (hold.held && !hold.held.res.writableEnded && !hold.held.req.socket.destroyed) answer(hold.held.res, hold.held.entry);
          hold.held = null;
        },
        drop() {
          hold.done = true;
          hold.held?.req.socket.destroy();
          hold.held = null;
        },
      };
    },
    down() {
      isDown = true;
      for (const socket of sockets) socket.destroy();
    },
    up() {
      isDown = false;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const hold of holds) hold.done = true;
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface DealerWeb {
  site: FixtureServer;
  photos: FixtureServer;
  /** The vehicles the site lists now, in page order. The test changes this array between runs. */
  lot: LotVehicle[];
  close(): Promise<void>;
}

/**
 * The photo host's name, standing in for a photo CDN: another host than the site's. The agent's test browser reaches
 * it on loopback through a resolver rule (see BoxAgent); nothing else resolves it.
 */
export const PHOTO_HOST = 'photos.qa-motors.test';

/** The dealership website on 127.0.0.1 and its photo host under a name of its own (another host, as a photo CDN is). */
export async function startDealerWeb(options: { refuseHeadless: boolean; lot?: LotVehicle[] }): Promise<DealerWeb> {
  const lot = options.lot ?? makeLot();
  const photos = await startFixtureServer({
    host: PHOTO_HOST,
    refuseHeadless: options.refuseHeadless,
    route: (path) => (/^\/p\/[A-Za-z0-9]+\/v\d+\/\d+\.jpg$/.test(path) ? { type: 'image/jpeg', body: photoBytes(path) } : null),
  });
  const site = await startFixtureServer({
    host: '127.0.0.1',
    refuseHeadless: options.refuseHeadless,
    route: (path) => {
      if (path === '/robots.txt') return { type: 'text/plain; charset=utf-8', body: 'User-agent: *\nDisallow: /admin/\nDisallow: /checkout/\n' };
      if (path === '/') return { type: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html><head><title>QA Motors (synthetic)</title></head><body><a href="/all-inventory/index.htm">All inventory</a></body></html>' };
      const listing = /^\/all-inventory\/index\.htm\?start=(\d+)$/.exec(path);
      if (listing) return { type: 'text/html; charset=utf-8', body: listingHtml(lot, Number(listing[1]), photos.origin) };
      return null;
    },
  });
  return {
    site,
    photos,
    lot,
    close: async () => {
      await site.close();
      await photos.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The box's inventory agent, the product's own classes

/** True when an ordinary headed Chromium can be started here (a desktop session, or a DISPLAY on Linux). */
export async function canRunHeaded(): Promise<boolean> {
  if (process.env['META_LISTER_INVENTORY_E2E_HEADLESS'] === '1') return false;
  if (process.platform === 'linux' && !process.env['DISPLAY']) return false;
  try {
    const browser = await chromium.launch({ headless: false, args: ['--window-position=0,0'], timeout: 30_000 });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * The PageFetcher options that let the agent's browser read the fixture servers: loopback allowed through the agent's
 * own test token, and the photo host's made-up name pointed at this machine.
 */
export function testPageFetcherOptions(headless: boolean): PageFetcherOptions {
  return {
    headless,
    allowLoopbackForTests: AGENT_TEST_LOOPBACK,
    minAvailableMib: 0,
    // The photo host's name exists nowhere but here: the agent's own address check and its browser are both told it
    // is this machine. (test/setup/network-isolation.ts lets a test browser resolve nothing else but loopback.)
    resolve: async (host) => (host === PHOTO_HOST ? ['127.0.0.1'] : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address)),
    launch: (launchOptions) => chromium.launch({ ...launchOptions, args: [...(launchOptions.args ?? []), `--host-resolver-rules=MAP ${PHOTO_HOST} 127.0.0.1`] }),
  };
}

export interface BoxAgentOptions {
  cloudUrl: string;
  deviceId: string;
  /** Where the agent keeps its key (META_LISTER_INVENTORY_STATE_DIR on the box). The same folder across restarts. */
  stateDir: string;
  headless: boolean;
}

/**
 * One start of the box's inventory agent, wired as src/inventory-agent/main.ts wires it. `served` lists the requests
 * its fetcher was handed (read-only observation: each one is passed straight to the real PageFetcher).
 */
export class BoxAgent {
  readonly key: AgentKey;
  readonly fetcher: PageFetcher;
  readonly agent: InventoryAgent;
  readonly served: FetchRequest[] = [];
  /** What the fetcher answered that was not a response from the site: "<code>: <detail> <url>". */
  readonly failures: string[] = [];
  private stopped = false;

  constructor(readonly options: BoxAgentOptions) {
    this.key = loadOrCreateAgentKey(options.stateDir);
    this.fetcher = new PageFetcher(testPageFetcherOptions(options.headless));
    const real = this.fetcher;
    const served = this.served;
    const failures = this.failures;
    const observed: AgentFetcher = {
      fetch: async (request) => {
        served.push(request);
        const result = await real.fetch(request);
        if (!result.ok) failures.push(`${result.code}: ${result.detail} ${request.url}`);
        return result;
      },
      get browserOpen() {
        return real.browserOpen;
      },
      get fetchesDone() {
        return real.fetchesDone;
      },
      get lastError() {
        return real.lastError;
      },
    };
    this.agent = new InventoryAgent({
      cloud: new AgentCloudClient({ cloudUrl: options.cloudUrl, deviceId: options.deviceId, sign: this.key.sign }),
      fetcher: observed,
      version: 'e2e-inventory-box',
      backoffMinMs: 50,
      backoffMaxMs: 400,
    });
  }

  get instanceId(): string {
    return this.agent.instanceId;
  }

  start(): void {
    this.agent.start();
  }

  /** The agent process going away, at whatever point it is: the loop ends and the browser is closed. No result is sent. */
  async kill(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.agent.stop();
    await this.fetcher.close();
  }

  /** Stops asking the cloud for work but keeps the browser, so the test can drive the same fetcher by hand. */
  async stopPolling(): Promise<void> {
    await this.agent.stop();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The agent's HTTP contract spoken by hand, for the cases the agent itself never produces (a duplicate upload, a late
// upload, a token of the wrong kind)

export interface HttpAnswer {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export async function httpJson(baseUrl: string, method: string, urlPath: string, token: string | null, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<HttpAnswer> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(baseUrl + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

export const DEVICE_API_HEADERS = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
export const resultPath = (id: string): string => INVENTORY_ROUTES.result.replace(':id', encodeURIComponent(id));

/** What the worker does on every start: registers the agent's public key with its own device token. */
export async function registerAgentKey(cloudUrl: string, deviceToken: string, publicKeyPem: string): Promise<HttpAnswer> {
  return httpJson(cloudUrl, 'POST', INVENTORY_ROUTES.agentKey, deviceToken, { public_key_pem: publicKeyPem }, DEVICE_API_HEADERS);
}

/** An agent token through the real challenge and token routes, signed with an agent key. */
export async function agentToken(cloudUrl: string, deviceId: string, sign: (text: string) => string): Promise<string> {
  const challenge = await httpJson(cloudUrl, 'POST', INVENTORY_ROUTES.challenge, null, { device_id: deviceId });
  if (challenge.status !== 200) throw new Error(`challenge answered ${challenge.status} ${JSON.stringify(challenge.body)}`);
  const { nonce } = AgentChallengeResponseSchema.parse(challenge.body);
  const issued = await httpJson(cloudUrl, 'POST', INVENTORY_ROUTES.token, null, { device_id: deviceId, nonce, signature: sign(agentChallengeText(deviceId, nonce)) });
  if (issued.status !== 200) throw new Error(`token answered ${issued.status} ${JSON.stringify(issued.body)}`);
  return AgentTokenResponseSchema.parse(issued.body).token;
}

export const pollBody = (instanceId: string) => ({ instance_id: instanceId, version: 'e2e-by-hand', capabilities: [INVENTORY_AGENT_CAPABILITY] });

/** One poll by hand: the request handed out, or null for 204. Any other status throws. */
export async function pollOnce(cloudUrl: string, token: string, instanceId: string): Promise<FetchRequest | null> {
  const res = await httpJson(cloudUrl, 'POST', INVENTORY_ROUTES.poll, token, pollBody(instanceId));
  if (res.status === 204) return null;
  if (res.status !== 200) throw new Error(`poll answered ${res.status} ${JSON.stringify(res.body)}`);
  return AgentPollResponseSchema.parse(res.body).request;
}

export const postResult = (cloudUrl: string, token: string | null, id: string, result: FetchResultBody): Promise<HttpAnswer> => httpJson(cloudUrl, 'POST', resultPath(id), token, result);

export async function until(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
