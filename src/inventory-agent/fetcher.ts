import { lookup } from 'node:dns/promises';
import { chromium, type Browser, type BrowserContext, type CDPSession, type LaunchOptions, type Page } from 'playwright';
import { hostNameProblem, ipAddressProblem, isIpLiteral, normalizeHostName, type AddressPolicy } from '../cloud/inventory/fetch/address.js';
import type { FetchRequest, FetchResultBody } from '../shared/inventory-protocol.js';
import { silentLogger, type Logger } from '../shared/log.js';
import { readMachineAvailableMib, type MemoryReader } from './memory.js';
import { AGENT_TEST_LOOPBACK } from './for-tests.js';
import type { PrivateDisplay } from './xvfb.js';

/*
 * The box's page fetcher: one ordinary headed Chromium (Playwright's bundled build), one context without a profile,
 * one page. For each request it navigates the page to the address and hands back the raw main response.
 *
 * No stealth settings, no user-agent override, no launch flag beyond the window position the worker's headed
 * launches use. A site's own answer (403, 404, a challenge page) is a result, not a failure: the cloud decides.
 *
 * How the response is taken. The browser's own request-pause protocol (CDP Fetch) stops every request twice: before
 * it is sent and when its response headers are in.
 * - Before sending: only a navigation of the main frame goes on, and only after its address passed the rules (http
 *   or https, the request's allowed hosts, public addresses only by the cloud fetcher's own address.ts). Every
 *   redirect is a new stop, so each hop is judged before it leaves the machine. (Playwright's page.route is not used:
 *   it does not see redirects.) Scripts, styles, images, XHR and frames are refused.
 * - Headers in: the body is read from the network as a stream, counted against max_bytes, and the navigation is then
 *   dropped. The page never receives the document, so none of the site's code runs and nothing else is loaded. The
 *   bytes are the ones the server sent (after content decoding such as gzip), not a re-encoded text. Reading the
 *   response through Playwright's response.body() would re-encode a non-UTF-8 page, so it is not used.
 */

type FailureCode = Extract<FetchResultBody, { ok: false }>['code'];
type Failure = { ok: false; code: FailureCode; detail: string };

/** The response headers the contract lets through (lower-case names). */
export const RETURNED_HEADERS = ['content-type', 'retry-after', 'cf-mitigated', 'server', 'x-robots-tag', 'last-modified', 'etag'] as const;

/** What the worker's own launches use: it alone shuts browsers down, so Playwright's signal handlers are off. */
const AGENT_OWNS_SHUTDOWN = { handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false } as const;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_CHUNK_BYTES = 256 * 1024;
/** The browser's own classification of where a response came from; these are never a public address. */
const NON_PUBLIC_SPACES = new Set(['Loopback', 'Local', 'Private']);

export interface PageFetcherOptions {
  /** Tests only (no display on Windows or CI). Production is always headed. */
  headless?: boolean;
  /** An X display given by the unit. Without it, on Linux, `startDisplay` provides a private one. */
  display?: string;
  /** Starts the private display (xvfb.ts). Called only when headed, on Linux, without `display`. */
  startDisplay?: () => Promise<PrivateDisplay>;
  /** The browser is not started while the machine has less available memory than this. */
  minAvailableMib?: number;
  /** MemAvailable in MiB, null when unknown (then the floor is not applied). */
  readAvailableMib?: MemoryReader;
  /** The browser is closed after this long without a request. */
  idleCloseMs?: number;
  /** The browser is replaced after this many navigations. */
  maxNavigations?: number;
  /** All addresses of a host name. Default: the system resolver. */
  resolve?: (host: string) => Promise<string[]>;
  /** Only the symbol from for-tests.ts is accepted; anything else throws. */
  allowLoopbackForTests?: typeof AGENT_TEST_LOOPBACK;
  /** How the browser is started. Default: Playwright's bundled Chromium. Tests wrap it to reach the browser. */
  launch?: (options: LaunchOptions) => Promise<Browser>;
  platform?: NodeJS.Platform;
  logger?: Logger;
}

interface Session {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  mainFrameId: string;
  display: PrivateDisplay | undefined;
  navigations: number;
  dead: boolean;
  /** Network request id -> the browser's address-space label of the latest response on it. */
  spaces: Map<string, string>;
}

/** The request being served. Hops are judged against it; `done` refuses whatever arrives afterwards. */
interface Current {
  started: number;
  allowed: string[];
  maxBytes: number;
  verdicts: Map<string, Failure | null>;
  result: FetchResultBody | undefined;
  settle: (result: FetchResultBody) => void;
  done: boolean;
}

interface RequestPausedEvent {
  requestId: string;
  request: { url: string };
  frameId: string;
  resourceType: string;
  networkId?: string;
  responseErrorReason?: string;
  responseStatusCode?: number;
  responseHeaders?: { name: string; value: string }[];
}

const fail = (code: FailureCode, detail: string): Failure => ({ ok: false, code, detail: detail.slice(0, 500) });

/** Allowed-host entries in their compared form: lower-case ASCII names, "*.x.com" kept for subdomains. */
function normalizeAllowed(entries: readonly string[]): string[] {
  return entries.map((entry) => normalizeHostName(entry.trim()) ?? entry.trim().toLowerCase());
}

/** Exact match, or a subdomain of x.com for the entry "*.x.com" (which does not cover x.com itself). */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  return allowed.some((entry) => (entry.startsWith('*.') ? host.length > entry.length - 1 && host.endsWith(entry.slice(1)) : host === entry));
}

async function systemResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

export class PageFetcher {
  private session: Session | undefined;
  private current: Current | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private closing = false;
  private fetches = 0;
  private lastErrorText: string | undefined;

  private readonly headless: boolean;
  private readonly policy: AddressPolicy;
  private readonly idleCloseMs: number;
  private readonly maxNavigations: number;
  private readonly minAvailableMib: number;
  private readonly readAvailableMib: MemoryReader;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly launch: (options: LaunchOptions) => Promise<Browser>;
  private readonly platform: NodeJS.Platform;
  private readonly logger: Logger;

  constructor(private readonly opts: PageFetcherOptions = {}) {
    if (opts.allowLoopbackForTests !== undefined && opts.allowLoopbackForTests !== AGENT_TEST_LOOPBACK) {
      throw new Error('allowLoopbackForTests accepts only the for-tests symbol');
    }
    this.policy = { allowLoopback: opts.allowLoopbackForTests === AGENT_TEST_LOOPBACK };
    this.headless = opts.headless === true;
    this.idleCloseMs = opts.idleCloseMs ?? 60_000;
    this.maxNavigations = opts.maxNavigations ?? 300;
    this.minAvailableMib = opts.minAvailableMib ?? 0;
    this.readAvailableMib = opts.readAvailableMib ?? readMachineAvailableMib;
    this.resolve = opts.resolve ?? systemResolve;
    // Looked up at call time, not bound here: the test setup wraps chromium.launch to keep test browsers off the network.
    this.launch = opts.launch ?? ((options) => chromium.launch(options));
    this.platform = opts.platform ?? process.platform;
    this.logger = opts.logger ?? silentLogger;
  }

  get browserOpen(): boolean {
    return this.session !== undefined && !this.session.dead;
  }

  get fetchesDone(): number {
    return this.fetches;
  }

  /** The last failure this fetcher produced itself (never page content), for the health report. */
  get lastError(): string | undefined {
    return this.lastErrorText;
  }

  /** One request at a time: a second call waits for the first. Never rejects; every outcome is a result body. */
  fetch(request: FetchRequest): Promise<FetchResultBody> {
    const run = this.queue.then(() => this.serve(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Closes the browser and the private display. The fetcher can be used again afterwards (it launches lazily). */
  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.teardown();
    } finally {
      this.closing = false;
    }
  }

  // ---- one request ----

  private async serve(request: FetchRequest): Promise<FetchResultBody> {
    const started = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;

    let result: FetchResultBody;
    try {
      result = await this.attempt(request, started);
    } catch (err) {
      // attempt() turns everything it expects into a result; this is the unexpected rest.
      result = fail('BROWSER', this.safeDetail(err));
      await this.teardown();
    }
    this.fetches += 1;
    if (!result.ok) {
      this.lastErrorText = `${result.code}: ${result.detail}`.slice(0, 500);
      this.logger.log('warn', 'inventory fetch failed', { request_id: request.id, kind: request.kind, code: result.code, detail: result.detail, elapsed_ms: Date.now() - started });
    } else {
      this.logger.log('info', 'inventory fetch done', { request_id: request.id, kind: request.kind, status: result.status, bytes: Buffer.byteLength(result.body_base64, 'base64'), elapsed_ms: result.elapsed_ms });
    }
    if (this.session) {
      this.idleTimer = setTimeout(() => {
        this.queue = this.queue.then(async () => {
          if (!this.session) return;
          this.logger.log('info', 'inventory browser closed after idle time', { idle_ms: this.idleCloseMs });
          await this.teardown();
        });
      }, this.idleCloseMs);
      this.idleTimer.unref();
    }
    return result;
  }

  private async attempt(request: FetchRequest, started: number): Promise<FetchResultBody> {
    const deadline = started + request.timeout_ms;
    let settle!: (result: FetchResultBody) => void;
    const settled = new Promise<FetchResultBody>((resolve) => (settle = resolve));
    const current: Current = {
      started,
      allowed: normalizeAllowed(request.allowed_hosts),
      maxBytes: request.max_bytes,
      verdicts: new Map(),
      result: undefined,
      settle: (result) => {
        current.result ??= result;
        settle(current.result);
      },
      done: false,
    };

    // The first address is judged before a browser exists: a refused request never costs a launch.
    const refused = await this.judge(request.url, current);
    if (refused) return refused;

    if (!this.session || this.session.dead) {
      await this.teardown();
      const available = this.readAvailableMib();
      if (available !== null && available < this.minAvailableMib) {
        return fail('LOW_MEMORY', `the machine has ${available} MiB available, below the floor of ${this.minAvailableMib} MiB; the browser was not started`);
      }
      try {
        this.session = await this.start();
      } catch (err) {
        await this.teardown();
        return fail('BROWSER', `the browser could not start: ${this.safeDetail(err)}`);
      }
    }
    const session = this.session;
    // The launch counts against the request's time: the cloud stops waiting at the same moment.
    if (Date.now() >= deadline) return fail('TIMEOUT', 'the time allowed ran out before the navigation started');

    this.current = current;
    session.navigations += 1;
    session.spaces.clear();
    try {
      // The navigation never completes on purpose: once the response is taken it is dropped, and goto rejects.
      const navigation = session.page.goto(request.url, { waitUntil: 'commit', timeout: Math.max(1, deadline - Date.now()) }).then(
        () => ({ error: undefined as unknown }),
        (error: unknown) => ({ error: error ?? new Error('navigation failed') }),
      );
      const first = await Promise.race([settled, navigation]);
      if (current.result) return current.result;
      const ended = first as { error: unknown };
      if (ended.error === undefined) return fail('NETWORK', 'the navigation finished without a response to take');
      return this.classify(ended.error, session);
    } finally {
      current.done = true;
      this.current = undefined;
      await this.afterRequest(session);
    }
  }

  /** Leaves the page blank, forgets cached responses, and retires a browser that is worn or broken. */
  private async afterRequest(session: Session): Promise<void> {
    if (this.session !== session) return;
    if (!session.dead) {
      // The dropped navigation can still be ending when the blank page is asked for, and then that try is interrupted
      // ("interrupted by another navigation", seen on Linux after a refused redirect, 2026-12-02). A short pause lets
      // it end; three tries before the browser is given up.
      for (let attempt = 1; ; attempt++) {
        try {
          await session.page.goto('about:blank', { timeout: 10_000 });
          // Without this a second request for the same address could be answered from the browser's cache, not the site.
          await session.cdp.send('Network.clearBrowserCache');
          break;
        } catch (err) {
          if (attempt < 3 && !session.dead) {
            await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
            continue;
          }
          this.logger.log('warn', 'inventory browser could not be reset after a request; it will be restarted', { detail: this.safeDetail(err) });
          session.dead = true;
          break;
        }
      }
    }
    if (session.dead) {
      await this.teardown();
    } else if (session.navigations >= this.maxNavigations) {
      this.logger.log('info', 'inventory browser replaced after its navigation budget', { navigations: session.navigations });
      await this.teardown();
    }
  }

  // ---- the rules for one navigation hop ----

  /** null: this address may be requested. Verdicts are remembered per host for the length of the request. */
  private async judge(address: string, current: Current): Promise<Failure | null> {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return fail('HOST_NOT_ALLOWED', 'the navigation went to something that is not a web address');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return fail('HOST_NOT_ALLOWED', `the scheme ${url.protocol.slice(0, 20)} is not http or https`);
    let host = url.hostname.toLowerCase();
    if (host.endsWith('.')) host = host.slice(0, -1);
    const known = current.verdicts.get(host);
    if (known !== undefined) return known;
    const verdict = await this.judgeHost(host, current.allowed);
    current.verdicts.set(host, verdict);
    return verdict;
  }

  private async judgeHost(host: string, allowed: readonly string[]): Promise<Failure | null> {
    const shown = host.slice(0, 255);
    if (!hostAllowed(host, allowed)) return fail('HOST_NOT_ALLOWED', `${shown} is not among the request's allowed hosts`);
    if (isIpLiteral(host)) {
      const problem = ipAddressProblem(host, this.policy);
      return problem ? fail('ADDRESS_NOT_ALLOWED', `${shown}: ${problem}`) : null;
    }
    const local = host === 'localhost' || host.endsWith('.localhost');
    const nameProblem = hostNameProblem(host);
    if (nameProblem && !(local && this.policy.allowLoopback)) return fail('ADDRESS_NOT_ALLOWED', `${shown}: ${nameProblem}`);
    let addresses: string[];
    try {
      addresses = await this.resolve(host);
    } catch {
      return fail('NETWORK', `${shown}: the host name does not resolve`);
    }
    if (addresses.length === 0) return fail('NETWORK', `${shown}: the host name has no address`);
    for (const address of addresses) {
      const problem = ipAddressProblem(address, this.policy);
      if (problem) return fail('ADDRESS_NOT_ALLOWED', `${shown} resolves to a ${problem}`);
    }
    return null;
  }

  private async onRequestPaused(session: Session, event: RequestPausedEvent): Promise<void> {
    const { cdp } = session;
    const drop = (errorReason: 'BlockedByClient' | 'Aborted' = 'BlockedByClient') => cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason }).catch(() => undefined);
    const goOn = () => cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
    const current = this.current;
    // Scripts, styles, images, XHR, frames, and anything that arrives once the request is over: never loaded.
    if (!current || current.done || event.resourceType !== 'Document' || event.frameId !== session.mainFrameId) return void (await drop());

    // A network error on the way (DNS, connection, TLS): let the navigation report it.
    if (event.responseErrorReason !== undefined) return void (await goOn());

    if (event.responseStatusCode === undefined) {
      // Before sending: the first address or a redirect target.
      const problem = await this.judge(event.request.url, current);
      if (problem) {
        current.settle(problem);
        return void (await drop());
      }
      return void (await (current.done ? drop() : goOn()));
    }

    // Response headers are in.
    try {
      // The browser resolves names itself. If it connected somewhere our own lookup did not show, refuse the answer.
      const space = event.networkId !== undefined ? session.spaces.get(event.networkId) : undefined;
      if (space !== undefined && NON_PUBLIC_SPACES.has(space) && !(this.policy.allowLoopback && space === 'Loopback')) {
        current.settle(fail('ADDRESS_NOT_ALLOWED', `the browser reached a ${space.toLowerCase()} network address`));
        return;
      }
      const headers = new Map<string, string>();
      for (const { name, value } of event.responseHeaders ?? []) {
        const key = name.toLowerCase();
        headers.set(key, headers.has(key) ? `${headers.get(key)}, ${value}` : value);
      }
      if (REDIRECT_STATUSES.has(event.responseStatusCode) && headers.has('location')) {
        // The target comes back here as a new request, to be judged before it is sent.
        await goOn();
        return;
      }
      if (event.request.url.length > 2048) {
        current.settle(fail('NETWORK', 'the final address is longer than 2048 characters'));
        return;
      }
      const declared = Number(headers.get('content-length'));
      if (headers.has('content-length') && Number.isFinite(declared) && declared > current.maxBytes) {
        current.settle(fail('TOO_LARGE', `the response declares ${declared} bytes, above the limit of ${current.maxBytes}`));
        return;
      }
      const body = await this.readBody(cdp, event.requestId, current);
      if (body === 'too-large') {
        current.settle(fail('TOO_LARGE', `the response body is above the limit of ${current.maxBytes} bytes`));
        return;
      }
      if (body === 'abandoned') return;
      const returned: Record<string, string> = {};
      for (const name of RETURNED_HEADERS) {
        const value = headers.get(name);
        if (value !== undefined) returned[name] = value.slice(0, 2000);
      }
      current.settle({ ok: true, status: event.responseStatusCode, final_url: event.request.url, headers: returned, body_base64: body.toString('base64'), elapsed_ms: Date.now() - current.started });
    } catch {
      // The browser went away under us: nothing is settled here, the navigation fails and is classified.
    } finally {
      // Whatever happened, the page never receives this document.
      await drop('Aborted');
    }
  }

  /** The response body as the network delivered it, read in pieces so an oversized one is stopped, not swallowed. */
  private async readBody(cdp: CDPSession, requestId: string, current: Current): Promise<Buffer | 'too-large' | 'abandoned'> {
    const { stream } = (await cdp.send('Fetch.takeResponseBodyAsStream', { requestId })) as { stream: string };
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        if (current.done) return 'abandoned'; // timed out meanwhile
        const piece = (await cdp.send('IO.read', { handle: stream, size: BODY_CHUNK_BYTES })) as { base64Encoded?: boolean; data: string; eof: boolean };
        if (piece.data.length > 0) {
          const bytes = Buffer.from(piece.data, piece.base64Encoded ? 'base64' : 'utf8');
          size += bytes.length;
          if (size > current.maxBytes) return 'too-large';
          chunks.push(bytes);
        }
        if (piece.eof) return Buffer.concat(chunks);
      }
    } finally {
      await cdp.send('IO.close', { handle: stream }).catch(() => undefined);
    }
  }

  // ---- the browser ----

  private async start(): Promise<Session> {
    let display: PrivateDisplay | undefined;
    let browser: Browser | undefined;
    try {
      const env: Record<string, string> = {};
      if (!this.headless) {
        if (this.opts.display) env['DISPLAY'] = this.opts.display;
        else if (this.platform === 'linux' && this.opts.startDisplay) {
          display = await this.opts.startDisplay();
          Object.assign(env, display.env);
        }
      }
      const inherited = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
      browser = await this.launch({
        ...AGENT_OWNS_SHUTDOWN,
        headless: this.headless,
        ...(this.headless ? {} : { args: ['--window-position=0,0'] }),
        ...(Object.keys(env).length > 0 ? { env: { ...inherited, ...env } } : {}),
      });
      const context = await browser.newContext({
        acceptDownloads: false,
        permissions: [],
        serviceWorkers: 'block',
        // No document ever reaches the page, so there is nothing to run; this only makes that certain.
        javaScriptEnabled: false,
        // Headed: an ordinary window with its own size, no emulated viewport.
        ...(this.headless ? {} : { viewport: null }),
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
      const session: Session = { browser, context, page, cdp, mainFrameId: tree.frameTree.frame.id, display, navigations: 0, dead: false, spaces: new Map() };

      cdp.on('Fetch.requestPaused', (event) => void this.onRequestPaused(session, event as RequestPausedEvent));
      cdp.on('Network.responseReceivedExtraInfo', (event: { requestId: string; resourceIPAddressSpace?: string }) => {
        if (typeof event.resourceIPAddressSpace === 'string') session.spaces.set(event.requestId, event.resourceIPAddressSpace);
      });
      await cdp.send('Network.enable');
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: '*', requestStage: 'Request' },
          { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
        ],
      });

      const lost = (what: string) => () => {
        if (session.dead) return;
        session.dead = true;
        if (!this.closing && this.session === session) this.logger.log('warn', 'inventory browser lost', { what });
      };
      browser.on('disconnected', lost('the browser exited'));
      page.on('crash', lost('the page crashed'));
      page.on('close', lost('the page closed'));
      this.logger.log('info', 'inventory browser started', { headed: !this.headless, display: env['DISPLAY'] ?? null, private_display: display !== undefined });
      return session;
    } catch (err) {
      await browser?.close().catch(() => undefined);
      await display?.stop().catch(() => undefined);
      throw err;
    }
  }

  private async teardown(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    session.dead = true;
    // A browser that hangs on close must not hold up the agent's shutdown.
    let closeTimer: NodeJS.Timeout | undefined;
    await Promise.race([session.browser.close().catch(() => undefined), new Promise<void>((resolve) => (closeTimer = setTimeout(resolve, 5000)))]);
    clearTimeout(closeTimer);
    await session.display?.stop().catch(() => undefined);
  }

  // ---- errors ----

  private classify(err: unknown, session: Session): Failure {
    const message = err instanceof Error ? err.message : String(err);
    if (session.dead || !session.browser.isConnected() || /has been closed|browser closed|target closed|crash/i.test(message)) {
      session.dead = true;
      return fail('BROWSER', 'the browser exited or crashed during the request');
    }
    if (err instanceof Error && err.name === 'TimeoutError') return fail('TIMEOUT', 'no complete response within the time allowed');
    const net = /net::(ERR_[A-Z0-9_]+)/.exec(message)?.[1];
    if (net === 'ERR_TIMED_OUT') return fail('TIMEOUT', 'the browser reported a timeout');
    if (net) return fail('NETWORK', net);
    // Something this code does not know: start the next request on a fresh browser.
    session.dead = true;
    return fail('BROWSER', this.safeDetail(err));
  }

  /** The first line of an error, cut short. Playwright's messages hold call logs and addresses, never page bodies. */
  private safeDetail(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return (message.split('\n')[0] ?? '').replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 300) || 'unknown error';
  }
}
