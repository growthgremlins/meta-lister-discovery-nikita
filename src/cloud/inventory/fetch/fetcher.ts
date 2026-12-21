import { createHash } from 'node:crypto';
import { promises as dnsPromises, type LookupAddress, type LookupOptions } from 'node:dns';
import http, { type ClientRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { LookupFunction, Socket } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { MAX_FETCH_BODY_BYTES, type FetchRequest, type FetchResultBody } from '../../../shared/inventory-protocol.js';
import { hostNameProblem, ipAddressProblem, isIpLiteral, normalizeHostName, type AddressPolicy } from './address.js';
import { readBody, type Body, type ReadOptions } from './body.js';
import {
  ACCEPT,
  challengeHeader,
  challengeMarker,
  CHALLENGE_SNIFF_BYTES,
  encodingOf,
  isGzipFile,
  isHtmlType,
  keptHeaders,
  MAX_BYTES,
  mediaTypeOf,
  retryAfterMs,
  ROBOTS_MAX_BYTES,
  typeAllowed,
  type Kind,
  type PageKind,
} from './content.js';
import { FetchError, type FetchErrorCode, type FetchEvidence, type RedirectHop } from './errors.js';
import { HostGate, Semaphore, systemClock, type Clock } from './rate.js';
import { ALLOW_ALL, parseRobots, robotsAllows, type Robots } from './robots.js';
import { DEFAULT_IMAGE_CAP, DEFAULT_PAGE_BUDGET, MAX_EXTRA_HOST_INTERVAL_MS, MIN_EXTRA_HOST_INTERVAL_MS, type FetchSource } from './source.js';
import { LOOPBACK_FOR_TESTS } from './test-only.js';

/*
 * The only way cloud inventory code fetches public dealership web content. Per hop, in this order: URL shape and
 * address literal, the source's allowed hosts, whether the site already challenged us this run, robots.txt, then (one
 * request per host at a time, spaced out) DNS with every answer checked, and a connection pinned to the checked address
 * so a second DNS answer can never be used. Responses are classified before their body is read in full.
 *
 * A run whose source names a dealership box (`via`) follows every rule above except the last step: the single request
 * is made by that box's browser (boxTransport) instead of a socket opened here. The cloud cannot see the box's DNS, so
 * the box checks that the address is public; the cloud still checks the URL, the allowed hosts and where the browser
 * ended up, and classifies the answer exactly as it classifies its own.
 */

export const PRODUCT_TOKEN = 'MetaListerInventoryBot';
export const BOT_VERSION = '0.1';

/** Host name to addresses. The default asks the operating system resolver for every A and AAAA record. */
export type Resolver = (hostname: string) => Promise<readonly string[]>;

/** Hands one request to a dealership box's inventory agent. Rejects with `code` BOX_UNAVAILABLE or BOX_TIMEOUT. */
export type BoxTransport = (deviceId: string, request: Omit<FetchRequest, 'id'>) => Promise<FetchResultBody>;

export interface SafeFetcherOptions {
  /**
   * Where a site owner reads who we are and how to reach us. Sent in the User-Agent. Without it this fetcher opens no
   * connection of its own: a run that is not collected through a box fails each fetch with CLOUD_FETCH_NOT_CONFIGURED.
   */
  contactUrl?: string;
  /** How a run with `via` reaches its box. Without it such a run fails each fetch with BOX_UNAVAILABLE. */
  boxTransport?: BoxTransport;
  resolver?: Resolver;
  clock?: Clock;
  /**
   * Minimum gap between requests to one host. Default 2000, at least 1000. Crawl-delay raises it per site. A run may
   * name a shorter gap for its extra (photo) hosts only (FetchSource.extraHostIntervalMs), never for the site host.
   */
  minHostIntervalMs?: number;
  /** Requests in flight across all hosts. Default 4. */
  globalConcurrency?: number;
  /** TCP (and TLS) set-up. Default 10 000. */
  connectTimeoutMs?: number;
  /** One request from start to the last body byte. Default 30 000. */
  totalTimeoutMs?: number;
  /** Longest Retry-After we wait for; a longer one fails the fetch at once. Default 60 000. */
  maxRetryAfterMs?: number;
  /** How long a robots.txt answer is reused across runs. Default 24 hours. */
  robotsTtlMs?: number;
  /** Tests only. Accepts nothing but the symbol exported by test-only.ts; see there. */
  allowLoopbackForTests?: typeof LOOPBACK_FOR_TESTS;
}

export interface FetchResult {
  body: Buffer;
  /** Media type of the response, lower case, without parameters. */
  contentType: string;
  evidence: FetchEvidence;
}

/** One crawl of one source: its allowed hosts, budgets, and what the sites told us during this run. */
export interface FetchRun {
  fetch(url: string, kind: PageKind): Promise<FetchResult>;
  /** A vehicle photo. Counts against the image cap of `vehicleKey`, not against the page budget. */
  fetchImage(url: string, vehicleKey: string): Promise<FetchResult>;
}

export interface SafeFetcher {
  startRun(source: FetchSource): FetchRun;
}

const MAX_REDIRECTS = 5;
const MAX_RETRIES = 2;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface RunState {
  siteHost: string;
  extraHosts: readonly string[];
  /** The gap between requests to an extra host that is not the site host, or null for the fetcher's own interval. */
  extraHostIntervalMs: number | null;
  pageBudget: number;
  imageCap: number;
  pagesUsed: number;
  imagesUsed: Map<string, number>;
  /** Hosts that answered with a bot challenge: not contacted again this run. */
  blocked: Set<string>;
  /** Origins whose robots.txt could not be read this run: everything there is disallowed until the run ends. */
  robotsFailed: Map<string, FetchError>;
  /** The device whose inventory agent makes this run's requests, or null when the cloud makes them. */
  via: string | null;
  /** Set once the box was unavailable: the rest of the run fails at once instead of waiting for it again and again. */
  boxDown: FetchError | null;
}

/** A response as classify() needs it: from a socket opened here, or from a box's browser. */
interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  read(options: ReadOptions): Promise<Body>;
}

/** A failed attempt worth repeating, possibly not before a time the server asked for. */
class Retry {
  constructor(
    readonly error: FetchError,
    readonly notBefore?: number,
  ) {}
}

type Exchange =
  | { type: 'redirect'; status: number; location: string }
  | { type: 'ok'; status: number; mediaType: string | null; headers: Record<string, string>; body: Buffer; fetchedAt: number; address: string; finalUrl?: URL };

type RobotsOutcome = { robots: Robots } | { error: FetchError; fatal: boolean };

const systemResolver: Resolver = async (hostname) => (await dnsPromises.lookup(hostname, { all: true })).map((a) => a.address);

function positive(name: string, value: number | undefined, fallback: number, min = 1): number {
  const n = value ?? fallback;
  if (!Number.isFinite(n) || n < min) throw new Error(`createSafeFetcher: ${name} must be a number of at least ${min}`);
  return n;
}

function userAgentFor(contactUrl: unknown): string {
  if (typeof contactUrl !== 'string' || /[\s()\x00-\x1f\x7f]/.test(contactUrl) || contactUrl === '') {
    throw new Error('createSafeFetcher: contactUrl must be an http(s) URL without spaces, brackets or control characters');
  }
  let url: URL;
  try {
    url = new URL(contactUrl);
  } catch {
    throw new Error('createSafeFetcher: contactUrl is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('createSafeFetcher: contactUrl must be http(s)');
  return `${PRODUCT_TOKEN}/${BOT_VERSION} (+${contactUrl})`;
}

/**
 * Answers every lookup with the address that was already checked, whatever Node asks for.
 *
 * The answer always comes on a later turn of the event loop, as a real DNS lookup's does. The request creates its socket
 * synchronously and attaches its own error listener on the next tick; an answer given synchronously would let a connect
 * that fails at once (ENOBUFS, EADDRNOTAVAIL) destroy the socket before anyone listens, and the socket's 'error' would
 * become an uncaught exception instead of a failed fetch.
 */
function pinnedLookup(address: string): LookupFunction {
  const family = address.includes(':') ? 6 : 4;
  const pinned = (
    _hostname: string,
    options: LookupOptions,
    callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void => {
    setImmediate(() => {
      if (options?.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    });
  };
  return pinned as LookupFunction;
}

export function createSafeFetcher(options: SafeFetcherOptions): SafeFetcher {
  const token: unknown = (options as { allowLoopbackForTests?: unknown }).allowLoopbackForTests;
  if (token !== undefined && token !== LOOPBACK_FOR_TESTS) {
    throw new Error('createSafeFetcher: allowLoopbackForTests accepts only the test-only token, never a stored value');
  }
  return new Fetcher(options, { allowLoopback: token === LOOPBACK_FOR_TESTS });
}

class Fetcher implements SafeFetcher {
  /** null: no contact page was configured, so this fetcher makes no request of its own. */
  private readonly userAgent: string | null;
  private readonly boxTransport: BoxTransport | undefined;
  private readonly resolver: Resolver;
  private readonly clock: Clock;
  private readonly minIntervalMs: number;
  private readonly connectTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly robotsTtlMs: number;
  private readonly gate: HostGate;
  private readonly robotsCache = new Map<string, { robots: Robots; at: number }>();
  private readonly robotsInFlight = new Map<string, Promise<RobotsOutcome>>();

  constructor(
    options: SafeFetcherOptions,
    private readonly policy: AddressPolicy,
  ) {
    this.userAgent = options.contactUrl === undefined ? null : userAgentFor(options.contactUrl);
    if (options.boxTransport !== undefined && typeof options.boxTransport !== 'function') throw new Error('createSafeFetcher: boxTransport must be a function');
    this.boxTransport = options.boxTransport;
    this.resolver = options.resolver ?? systemResolver;
    this.clock = options.clock ?? systemClock;
    this.minIntervalMs = positive('minHostIntervalMs', options.minHostIntervalMs, 2000, 1000);
    this.connectTimeoutMs = positive('connectTimeoutMs', options.connectTimeoutMs, 10_000);
    this.totalTimeoutMs = positive('totalTimeoutMs', options.totalTimeoutMs, 30_000);
    this.maxRetryAfterMs = positive('maxRetryAfterMs', options.maxRetryAfterMs, 60_000, 0);
    this.robotsTtlMs = positive('robotsTtlMs', options.robotsTtlMs, 24 * 3600_000);
    const concurrency = Math.floor(positive('globalConcurrency', options.globalConcurrency, 4));
    this.gate = new HostGate(this.clock, new Semaphore(concurrency));
  }

  startRun(source: FetchSource): FetchRun {
    // Only the known fields are read, so a stored object carrying anything else cannot change behaviour here.
    const siteHost = normalizeHostName(String(source.siteHost));
    if (siteHost === null || siteHost.startsWith('*.')) throw new Error(`startRun: invalid siteHost ${JSON.stringify(source.siteHost)}`);
    const extraHosts = (source.extraHosts ?? []).map((h) => {
      const n = normalizeHostName(String(h));
      if (n === null) throw new Error(`startRun: invalid extra host ${JSON.stringify(h)}`);
      return n;
    });
    const budget = (value: number | undefined, fallback: number, name: string) => {
      const n = value ?? fallback;
      if (!Number.isInteger(n) || n < 1) throw new Error(`startRun: ${name} must be a positive integer`);
      return n;
    };
    let via: string | null = null;
    if (source.via !== undefined && source.via !== null) {
      const deviceId: unknown = (source.via as { deviceId?: unknown }).deviceId;
      if (typeof deviceId !== 'string' || deviceId === '') throw new Error('startRun: via needs a device id');
      via = deviceId;
    }
    let extraHostIntervalMs: number | null = null;
    if (source.extraHostIntervalMs !== undefined && source.extraHostIntervalMs !== null) {
      const ms: unknown = source.extraHostIntervalMs;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN_EXTRA_HOST_INTERVAL_MS || ms > MAX_EXTRA_HOST_INTERVAL_MS) {
        throw new Error(`startRun: extraHostIntervalMs must be a number from ${MIN_EXTRA_HOST_INTERVAL_MS} to ${MAX_EXTRA_HOST_INTERVAL_MS}`);
      }
      extraHostIntervalMs = ms;
    }
    const run: RunState = {
      via,
      boxDown: null,
      siteHost,
      extraHosts,
      extraHostIntervalMs,
      pageBudget: budget(source.pageBudget, DEFAULT_PAGE_BUDGET, 'pageBudget'),
      imageCap: budget(source.imageCapPerVehicle, DEFAULT_IMAGE_CAP, 'imageCapPerVehicle'),
      pagesUsed: 0,
      imagesUsed: new Map(),
      blocked: new Set(),
      robotsFailed: new Map(),
    };
    return {
      fetch: (url, kind) => {
        if (run.pagesUsed >= run.pageBudget) {
          return Promise.reject(new FetchError('PAGE_BUDGET_EXCEEDED', String(url), `page budget of ${run.pageBudget} used up`));
        }
        run.pagesUsed++;
        return this.get(run, url, kind);
      },
      fetchImage: (url, vehicleKey) => {
        const used = run.imagesUsed.get(vehicleKey) ?? 0;
        if (used >= run.imageCap) {
          return Promise.reject(new FetchError('PAGE_BUDGET_EXCEEDED', String(url), `image cap of ${run.imageCap} reached for this vehicle`));
        }
        run.imagesUsed.set(vehicleKey, used + 1);
        return this.get(run, url, 'image');
      },
    };
  }

  /** Parses and checks a URL that is about to be requested (the first one or a redirect target). */
  private checkUrl(input: string, base?: URL): URL {
    let url: URL;
    try {
      url = new URL(input, base);
    } catch {
      throw new FetchError('SSRF_BLOCKED', String(input), 'not a valid absolute URL');
    }
    const refuse = (detail: string) => new FetchError('SSRF_BLOCKED', url.href, detail);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refuse(`scheme ${url.protocol} is not allowed`);
    if (url.username !== '' || url.password !== '') throw refuse('user names and passwords in URLs are not allowed');
    if (url.hostname.endsWith('.')) url.hostname = url.hostname.slice(0, -1);
    const host = url.hostname;
    if (host === '') throw refuse('no host');
    const problem = isIpLiteral(host) ? ipAddressProblem(host, this.policy) : hostNameProblem(host);
    if (problem) throw refuse(problem);
    url.hash = '';
    return url;
  }

  private hostAllowed(run: RunState, host: string): boolean {
    if (host === run.siteHost) return true;
    return run.extraHosts.some((entry) => (entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry));
  }

  /** Checks every hop must pass before it is requested, robots.txt aside. */
  private checkHop(run: RunState, url: URL): void {
    if (!this.hostAllowed(run, url.hostname)) {
      throw new FetchError('HOST_NOT_ALLOWED', url.href, `${url.hostname} is not one of this source's hosts`);
    }
    if (run.blocked.has(url.hostname)) {
      throw new FetchError('BLOCKED_BY_SITE', url.href, `${url.hostname} answered with a bot challenge earlier in this run`);
    }
  }

  private async get(run: RunState, input: string, kind: Exclude<Kind, 'robots'>): Promise<FetchResult> {
    try {
      const requested = this.checkUrl(input);
      this.checkConfigured(run, requested.href);
      const redirectChain: RedirectHop[] = [];
      let current = requested;
      for (;;) {
        this.checkHop(run, current);
        const robots = await this.robotsFor(run, current);
        if (!robotsAllows(robots, current.pathname + current.search)) {
          throw new FetchError('ROBOTS_DISALLOWED', current.href, 'robots.txt disallows this path for our crawler');
        }
        const interval = Math.max(this.baseInterval(run, current.hostname), robots.crawlDelayMs ?? 0);
        const result = await this.attempts(run, current, kind, interval);
        if (result.type === 'redirect') {
          const next = this.checkUrl(result.location, current);
          if (redirectChain.length >= MAX_REDIRECTS) {
            throw new FetchError('TOO_MANY_REDIRECTS', current.href, `more than ${MAX_REDIRECTS} redirects`, {
              status: result.status,
              evidence: { requestedUrl: requested.href, redirectChain },
            });
          }
          redirectChain.push({ url: current.href, status: result.status, location: next.href });
          current = next;
          continue;
        }
        // A box's browser follows redirects itself. Where it ended is held to the same rules as a hop we would have
        // requested: an allowed host (checked in boxExchange), not challenged this run, and allowed by robots.txt.
        const final = result.finalUrl ?? current;
        if (final.href !== current.href) {
          this.checkHop(run, final);
          if (!robotsAllows(await this.robotsFor(run, final), final.pathname + final.search)) {
            throw new FetchError('ROBOTS_DISALLOWED', final.href, 'the site redirected to a path robots.txt disallows for our crawler; the response was discarded');
          }
        }
        return {
          body: result.body,
          contentType: result.mediaType ?? '',
          evidence: {
            requestedUrl: requested.href,
            finalUrl: final.href,
            redirectChain,
            status: result.status,
            headers: result.headers,
            fetchedAt: new Date(result.fetchedAt).toISOString(),
            byteLength: result.body.length,
            sha256: createHash('sha256').update(result.body).digest('hex'),
            remoteAddress: result.address,
          },
        };
      }
    } catch (error) {
      if (error instanceof FetchError && error.code === 'BLOCKED_BY_SITE') {
        const host = hostOf(error.url);
        if (host) run.blocked.add(host);
      }
      throw error;
    }
  }

  /** A run can only work when its side is wired: a contact page for the cloud's own requests, a transport for a box's. */
  private checkConfigured(run: RunState, href: string): void {
    if (run.via === null && this.userAgent === null) {
      throw new FetchError('CLOUD_FETCH_NOT_CONFIGURED', href, 'this cloud reads no website itself (no contact page is configured); only sources collected through a dealership box can be read');
    }
    if (run.via !== null && this.boxTransport === undefined) {
      throw new FetchError('BOX_UNAVAILABLE', href, 'this source is collected through a dealership box and no box connection is set up in this cloud process');
    }
  }

  /**
   * robots.txt answers are kept apart for the cloud's requests and a box's: the two are different visitors to the site
   * (another address, another user agent), and a site may answer them differently.
   */
  private robotsKey(run: RunState, origin: string): string {
    return run.via === null ? origin : `box ${origin}`;
  }

  /**
   * The gap between two requests to this host before anything the host itself asked for. The site host always gets
   * the fetcher's own interval. Another allowed host (an extra host: a photo CDN) gets the run's extraHostIntervalMs
   * when the run names one. The host gate keeps the times per host name, so the two never mix.
   */
  private baseInterval(run: RunState, host: string): number {
    if (host === run.siteHost || run.extraHostIntervalMs === null) return this.minIntervalMs;
    return run.extraHostIntervalMs;
  }

  private intervalFor(run: RunState, host: string, key: string): number {
    return Math.max(this.baseInterval(run, host), this.robotsCache.get(key)?.robots.crawlDelayMs ?? 0);
  }

  /** The robots.txt rules for this URL's origin, or a ROBOTS_DISALLOWED error when they could not be read this run. */
  private async robotsFor(run: RunState, url: URL): Promise<Robots> {
    const origin = url.origin;
    const key = this.robotsKey(run, origin);
    const failed = run.robotsFailed.get(origin);
    if (failed) throw disallowAll(url, failed);
    const cached = this.robotsCache.get(key);
    if (cached && this.clock.now() - cached.at < this.robotsTtlMs) return cached.robots;
    // A box run shares a robots.txt read only with runs through the same box: another box being down is not its failure.
    const flight = run.via === null ? key : `${key} ${run.via}`;
    let pending = this.robotsInFlight.get(flight);
    if (!pending) {
      pending = this.loadRobots(run, origin).finally(() => this.robotsInFlight.delete(flight));
      this.robotsInFlight.set(flight, pending);
    }
    const outcome = await pending;
    if ('robots' in outcome) return outcome.robots;
    if (outcome.fatal) throw outcome.error;
    run.robotsFailed.set(origin, outcome.error);
    throw disallowAll(url, outcome.error);
  }

  /*
   * RFC 9309 section 2.3.1: a 4xx answer means there are no rules (allow-all); a 5xx answer or no answer means
   * disallow-all. 429 is read as "unavailable", not "missing": a site that is rate-limiting us gets no requests.
   * Failures are remembered for this run only; a successful answer is cached for robotsTtlMs.
   */
  private async loadRobots(run: RunState, origin: string): Promise<RobotsOutcome> {
    let current = new URL('/robots.txt', origin);
    const key = this.robotsKey(run, origin);
    try {
      for (let redirects = 0; ; redirects++) {
        this.checkHop(run, current);
        const result = await this.attempts(run, current, 'robots', this.intervalFor(run, current.hostname, key));
        if (result.type === 'redirect') {
          if (redirects >= MAX_REDIRECTS) {
            throw new FetchError('TOO_MANY_REDIRECTS', current.href, `more than ${MAX_REDIRECTS} redirects`);
          }
          current = this.checkUrl(result.location, current);
          continue;
        }
        const robots = parseRobots(result.body.toString('utf8'), PRODUCT_TOKEN);
        this.robotsCache.set(key, { robots, at: this.clock.now() });
        return { robots };
      }
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      const status = error.status ?? 0;
      const missing =
        error.code === 'ACCESS_DENIED' ||
        error.code === 'TOO_MANY_REDIRECTS' ||
        (error.code === 'HTTP_ERROR' && status >= 400 && status < 500 && status !== 429);
      if (missing) {
        this.robotsCache.set(key, { robots: ALLOW_ALL, at: this.clock.now() });
        return { robots: ALLOW_ALL };
      }
      // A box that is not answering says nothing about the site's rules: it is reported as itself, not as a refusal.
      return { error, fatal: error.code === 'SSRF_BLOCKED' || error.code === 'BLOCKED_BY_SITE' || NOT_THE_SITE.has(error.code) };
    }
  }

  /** One hop, with up to two retries for network errors, 5xx and a short enough Retry-After. */
  private async attempts(run: RunState, url: URL, kind: Kind, intervalMs: number): Promise<Exchange> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.gate.run(url.hostname, intervalMs, () => this.exchange(run, url, kind));
      } catch (error) {
        if (!(error instanceof Retry)) throw error;
        if (attempt >= MAX_RETRIES) throw error.error;
        if (error.notBefore !== undefined) this.gate.deferUntil(url.hostname, error.notBefore);
      }
    }
  }

  private async resolve(url: URL): Promise<string> {
    const host = url.hostname;
    if (isIpLiteral(host)) return host.replace(/^\[|\]$/g, ''); // already checked by checkUrl
    let answers: readonly string[];
    try {
      answers = await this.resolver(host);
    } catch (error) {
      throw new Retry(new FetchError('NETWORK_ERROR', url.href, `DNS lookup for ${host} failed`, { cause: error }));
    }
    if (answers.length === 0) throw new Retry(new FetchError('NETWORK_ERROR', url.href, `DNS lookup for ${host} returned no address`));
    for (const address of answers) {
      const problem = ipAddressProblem(address, this.policy);
      if (problem) throw new FetchError('SSRF_BLOCKED', url.href, `${host} resolves to ${address}: ${problem}`);
    }
    return answers[0]!;
  }

  /** A single request and its classification. Runs inside the host gate. */
  private async exchange(run: RunState, url: URL, kind: Kind): Promise<Exchange> {
    const href = url.href;
    if (run.blocked.has(url.hostname)) {
      throw new FetchError('BLOCKED_BY_SITE', href, `${url.hostname} answered with a bot challenge earlier in this run`);
    }
    if (run.via !== null) return this.boxExchange(run, run.via, url, kind);
    const userAgent = this.userAgent;
    if (userAgent === null) throw new FetchError('CLOUD_FETCH_NOT_CONFIGURED', href, 'this cloud reads no website itself (no contact page is configured)');
    const address = await this.resolve(url);
    const secure = url.protocol === 'https:';

    let aborted: FetchError | null = null;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    const abort = (error: FetchError) => {
      if (aborted) return;
      aborted = error;
      req?.destroy(error);
      res?.destroy(error);
    };
    const totalTimer = setTimeout(
      () => abort(new FetchError('TIMEOUT', href, `no complete response within ${this.totalTimeoutMs} ms (total timeout)`)),
      this.totalTimeoutMs,
    );

    try {
      res = await new Promise<IncomingMessage>((resolve, reject) => {
        const lib = secure ? https : http;
        req = lib.request({
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
          path: url.pathname + url.search,
          method: 'GET',
          agent: false,
          lookup: pinnedLookup(address),
          headers: {
            host: url.host,
            'user-agent': userAgent,
            accept: ACCEPT[kind],
            'accept-encoding': 'gzip, deflate, br',
          },
        });
        req.on('response', resolve);
        req.on('error', reject);
        req.on('socket', (socket: Socket) => {
          // The request reports socket errors itself while it owns the socket. This listener only keeps an error that
          // arrives after the request has let go of the socket (late in the exchange, after a timeout or an abort) from
          // becoming an uncaught exception; the exchange has settled by then.
          socket.on('error', () => {});
          connectTimer = setTimeout(
            () => abort(new FetchError('TIMEOUT', href, `no connection within ${this.connectTimeoutMs} ms (connect timeout)`)),
            this.connectTimeoutMs,
          );
          socket.once(secure ? 'secureConnect' : 'connect', () => {
            clearTimeout(connectTimer);
            // Belt and braces: the socket must have reached an address the rules allow.
            const remote = socket.remoteAddress;
            const problem = remote === undefined ? 'no remote address' : ipAddressProblem(remote, this.policy);
            if (problem) abort(new FetchError('SSRF_BLOCKED', href, `connected to ${remote}: ${problem}`));
          });
        });
        req.end();
      });
      const message = res;
      return await this.classify(run, url, kind, { status: message.statusCode ?? 0, headers: message.headers, read: (o) => readBody(message, o) }, address);
    } catch (error) {
      if (aborted) throw aborted;
      if (error instanceof FetchError || error instanceof Retry) throw error;
      const code = (error as { code?: unknown }).code;
      throw new Retry(new FetchError('NETWORK_ERROR', href, `request failed${typeof code === 'string' ? ` (${code})` : ''}`, { cause: error }));
    } finally {
      clearTimeout(totalTimer);
      clearTimeout(connectTimer);
      res?.destroy();
      req?.destroy();
    }
  }

  /**
   * One request made by the run's box. The box's browser follows redirects itself, so its answer is final: where it
   * ended must be one of the run's hosts. Nothing is resolved or pinned here (the box sees the site's DNS, the cloud
   * does not; the agent refuses addresses that are not public). The answer is then classified like any other.
   */
  private async boxExchange(run: RunState, deviceId: string, url: URL, kind: Kind): Promise<Exchange> {
    const href = url.href;
    if (run.boxDown) {
      throw new FetchError('BOX_UNAVAILABLE', href, `the dealership box was unavailable earlier in this run (${run.boxDown.detail}); not asking it again this run`);
    }
    const down = (detail: string, cause?: unknown): FetchError => {
      run.boxDown = new FetchError('BOX_UNAVAILABLE', href, detail, cause === undefined ? {} : { cause });
      return run.boxDown;
    };
    const transport = this.boxTransport;
    if (transport === undefined) throw down('no box connection is set up in this cloud process');
    // robots.txt is cut at its limit here, as for our own requests; the box is asked for up to a page's worth.
    const max = Math.min(kind === 'robots' ? MAX_BYTES.html : MAX_BYTES[kind], MAX_FETCH_BODY_BYTES);
    let answer: FetchResultBody;
    try {
      answer = await transport(deviceId, {
        url: href,
        kind: kind === 'image' ? 'image' : 'document',
        allowed_hosts: [run.siteHost, ...run.extraHosts],
        timeout_ms: Math.min(120_000, Math.max(1000, Math.round(this.totalTimeoutMs))),
        max_bytes: max,
      });
    } catch (error) {
      const text = brief(error instanceof Error ? error.message : String(error));
      if ((error as { code?: unknown } | null)?.code === 'BOX_TIMEOUT') throw new FetchError('BOX_TIMEOUT', href, text, { cause: error });
      throw down(text, error);
    }
    if (!answer.ok) {
      const said = `${answer.code}${answer.detail ? `: ${brief(answer.detail)}` : ''}`;
      switch (answer.code) {
        case 'HOST_NOT_ALLOWED':
          throw new FetchError('HOST_NOT_ALLOWED', href, `the site sent the box's browser to a host that is not one of this source's hosts (${said})`);
        case 'ADDRESS_NOT_ALLOWED':
          throw new FetchError('SSRF_BLOCKED', href, `the box refused the address (${said})`);
        case 'TOO_LARGE':
          throw new FetchError('TOO_LARGE', href, `response body is larger than ${max} bytes (${said})`);
        case 'LOW_MEMORY':
          throw down(`the dealership box is short of memory and did not open its browser (${said})`);
        default:
          // NETWORK, TIMEOUT, BROWSER: the page could not be loaded this time; worth the same retries as our own.
          throw new Retry(new FetchError('NETWORK_ERROR', href, `the box could not load the page (${said})`));
      }
    }
    const final = this.checkUrl(answer.final_url);
    if (!this.hostAllowed(run, final.hostname)) {
      throw new FetchError('HOST_NOT_ALLOWED', final.href, `${final.hostname} is not one of this source's hosts (the site redirected the box's browser there)`);
    }
    const headers: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(answer.headers)) headers[name.toLowerCase()] = value;
    // The browser has already undone any content coding and followed any redirect: these bytes are the body.
    delete headers['content-encoding'];
    delete headers['content-length'];
    delete headers['location'];
    const body = Buffer.from(answer.body_base64, 'base64');
    const result = await this.classify(run, url, kind, { status: answer.status, headers, read: (o) => readBuffer(body, o) }, `box:${deviceId}`);
    return result.type === 'ok' ? { ...result, finalUrl: final } : result;
  }

  private async classify(run: RunState, url: URL, kind: Kind, res: Answer, address: string): Promise<Exchange> {
    const href = url.href;
    const status = res.status;
    const fetchedAt = this.clock.now();
    const mediaType = mediaTypeOf(res.headers);
    const encoding = encodingOf(res.headers);
    const headers = keptHeaders(res.headers);
    const evidence = { status, headers, remoteAddress: address };
    const fail = (code: ConstructorParameters<typeof FetchError>[0], detail: string, withStatus = true) =>
      new FetchError(code, href, detail, withStatus ? { status, evidence } : { evidence });
    const blocked = (why: string) => {
      run.blocked.add(url.hostname);
      return fail('BLOCKED_BY_SITE', `the site answered with a bot challenge (${why}); not fetching this host again this run`);
    };
    const read = (max: number, truncate: boolean): Promise<Body> =>
      res.read({ href, max, truncate, encoding: encoding ?? 'identity', gunzipFile: kind === 'sitemap' && isGzipFile(mediaType) });
    const sniff = async (): Promise<string | null> =>
      encoding === null ? null : challengeMarker((await read(CHALLENGE_SNIFF_BYTES, true)).body);

    const header = challengeHeader(res.headers);
    if (header) throw blocked(header);

    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers.location;
      if (location) return { type: 'redirect', status, location };
      throw fail('HTTP_ERROR', `redirect status ${status} without a Location header`);
    }

    if (status < 200 || status >= 300) {
      if (mediaType === null || isHtmlType(mediaType)) {
        const marker = await sniff();
        if (marker) throw blocked(marker);
      }
      if (status === 401 || status === 403) throw fail('ACCESS_DENIED', `the site refused access (${status}); not trying to get around it`);
      const error = fail('HTTP_ERROR', `HTTP ${status}`);
      if (status === 429 || status === 503) {
        const wait = retryAfterMs(res.headers['retry-after'], fetchedAt);
        if (wait !== null) {
          if (wait > this.maxRetryAfterMs) throw error;
          throw new Retry(error, fetchedAt + wait);
        }
        if (status === 429) throw error;
      }
      if (status >= 500) throw new Retry(error);
      throw error;
    }

    if (encoding === null) throw fail('BAD_CONTENT_TYPE', `content encoding ${String(res.headers['content-encoding'])} is not supported`);

    if (kind === 'robots') {
      const { body } = await read(ROBOTS_MAX_BYTES, true);
      if (isHtmlType(mediaType)) {
        const marker = challengeMarker(body);
        if (marker) throw blocked(marker);
      }
      return { type: 'ok', status, mediaType, headers, body, fetchedAt, address };
    }

    if (!typeAllowed(kind, mediaType)) {
      if (isHtmlType(mediaType)) {
        const marker = await sniff();
        if (marker) throw blocked(marker);
      }
      throw fail('BAD_CONTENT_TYPE', `content type ${mediaType ?? '(none)'} is not accepted for ${kind}`);
    }

    const max = MAX_BYTES[kind];
    const declared = Number(res.headers['content-length']);
    if (encoding === 'identity' && !isGzipFile(mediaType) && Number.isFinite(declared) && declared > max) {
      throw fail('TOO_LARGE', `declared length ${declared} is over the ${max}-byte limit for ${kind}`);
    }
    const { body } = await read(max, false);
    if (isHtmlType(mediaType)) {
      const marker = challengeMarker(body);
      if (marker) throw blocked(marker);
    }
    return { type: 'ok', status, mediaType, headers, body, fetchedAt, address };
  }
}

/** Failures that are ours or the box's, not the site's answer: they never stand in for what robots.txt says. */
const NOT_THE_SITE: ReadonlySet<FetchErrorCode> = new Set<FetchErrorCode>(['BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED']);

function brief(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
}

/** readBody for a body that is already here in full (a box's answer): the same limits and the same errors. */
async function readBuffer(body: Buffer, o: ReadOptions): Promise<Body> {
  const tooLarge = () => new FetchError('TOO_LARGE', o.href, `response body is larger than ${o.max} bytes`);
  let bytes = body;
  // A .xml.gz sitemap arrives as the gzip file itself (it is the document, not a content coding).
  if (o.gunzipFile && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: o.max + 1 });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' && !o.truncate) throw tooLarge();
      throw new FetchError('NETWORK_ERROR', o.href, 'response body could not be decoded (gzip file)', { cause: error });
    }
  }
  if (bytes.length <= o.max) return { body: bytes, truncated: false };
  if (!o.truncate) throw tooLarge();
  return { body: bytes.subarray(0, o.max), truncated: true };
}

/**
 * The same fetcher with every run sent through one dealership box. For callers that hand a fetcher to code which
 * starts the run itself (the website test and the probe).
 */
export function fetcherVia(fetcher: SafeFetcher, deviceId: string): SafeFetcher {
  return { startRun: (source) => fetcher.startRun({ ...source, via: { deviceId } }) };
}

function hostOf(href: string): string | null {
  try {
    return new URL(href).hostname;
  } catch {
    return null;
  }
}

function disallowAll(url: URL, cause: FetchError): FetchError {
  return new FetchError('ROBOTS_DISALLOWED', url.href, `robots.txt for ${url.origin} could not be read (${cause.code}); treating the site as disallow-all for this run`, {
    cause,
  });
}
