import { FetchError, systemClock, type Clock, type FetchErrorCode, type PageKind, type SafeFetcher } from '../fetch/index.js';
import type { ExtractionError, ExtractionErrorCode, ExtractionResult, FetchedPage, InventoryRunContext, InventorySource, SourceKind } from '../model.js';
import { cutText, wellFormed } from '../normalize/index.js';

/*
 * The extraction engine: runs one adapter over one source. It checks the stored config, opens one fetch run on the
 * safe fetcher (the only way inventory code reaches the network) and hands the adapter an InventoryRunContext whose
 * fetchPage goes through that run, with the source's polite delay between requests. The adapter returns an
 * ExtractionResult; the engine never writes to the database.
 */

export interface RunOptions {
  fetcher: SafeFetcher;
  /** Time and sleeping, for the delay between requests and observedAt. Default: the system clock. */
  clock?: Clock;
  source: {
    sourceId: string;
    tenantId: string;
    dealershipId: string;
    kind: SourceKind;
    /** The source's base address; its host is the one host the fetch run may contact. */
    baseUrl: string;
    /** Further hosts the source may use (an image CDN, for example), as the fetcher accepts them. */
    extraHosts?: readonly string[];
    /** Set for a source collected through its dealership's box: every request of the run goes to that device. */
    via?: { deviceId: string };
  };
  /** The stored config, unchecked: the adapter's validateConfig checks it first. */
  config: unknown;
  runId: string;
  signal?: AbortSignal;
  heartbeat?: () => Promise<void>;
}

const ERROR_CODES: Partial<Record<FetchErrorCode, ExtractionErrorCode>> = {
  ROBOTS_DISALLOWED: 'NOT_ALLOWED_BY_ROBOTS',
  BLOCKED_BY_SITE: 'CHALLENGE_PAGE',
  ACCESS_DENIED: 'AUTH_REQUIRED',
  HTTP_ERROR: 'HTTP_STATUS',
  PAGE_BUDGET_EXCEEDED: 'PAGE_LIMIT',
};

/**
 * The site asked this crawler to back off: a 429, or a 503 with Retry-After, still failing after the fetcher's own
 * waits (or asking for a wait longer than it accepts). A plain 5xx is a failing page, not a request to back off.
 */
export function isRateLimited(cause: unknown): boolean {
  return (
    cause instanceof FetchError &&
    cause.code === 'HTTP_ERROR' &&
    (cause.status === 429 || (cause.status === 503 && cause.evidence?.headers?.['retry-after'] !== undefined))
  );
}

/**
 * Fetch failures that are about how the website is reached, not about one page: the dealership's box is not answering
 * or did not answer in time, or this cloud has no way of its own to fetch. Asking for the next page would only fail
 * (and wait) the same way, so each of them stops the run at once and becomes the run's own error code. They are
 * matched as strings, so this file does not depend on the order in which the fetcher learns them.
 */
export const COLLECTOR_STOP_CODES = ['BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED'] as const;
export type CollectorStopCode = (typeof COLLECTOR_STOP_CODES)[number];

/** What staff read in the run's detail for each of them. */
export const COLLECTOR_STOP_DETAIL: Readonly<Record<CollectorStopCode, string>> = {
  BOX_UNAVAILABLE: "the dealership's box is not answering, so its website could not be read; inventory is unchanged",
  BOX_TIMEOUT: "the dealership's box did not answer in time, so its website could not be read completely; nothing was marked missing",
  CLOUD_FETCH_NOT_CONFIGURED: 'this server is not set up to read websites itself, and the source is not collected through a box; inventory is unchanged',
};

/** The collector stop code of a fetch failure, or null for any other error. */
export function collectorStopCodeOf(cause: unknown): CollectorStopCode | null {
  if (!(cause instanceof FetchError)) return null;
  const code = cause.code as string;
  return COLLECTOR_STOP_CODES.find((c) => c === code) ?? null;
}

const COLLECTOR_STOP_IN_DETAIL = new RegExp(`\\b(${COLLECTOR_STOP_CODES.join('|')})\\b`);

/**
 * The collector stop code an extraction error carries, or null. toExtractionError starts the detail with the fetcher's
 * code; a robots.txt that could not be read through the box names the code further in, so the whole detail is searched.
 */
export function collectorStopCodeIn(error: ExtractionError): CollectorStopCode | null {
  if (error.code !== 'FETCH_FAILED' && error.code !== 'NOT_ALLOWED_BY_ROBOTS') return null;
  const found = COLLECTOR_STOP_IN_DETAIL.exec(error.detail ?? '');
  return found ? (found[1] as CollectorStopCode) : null;
}

/** A fetch failure as a per-address extraction error. The detail starts with the fetcher's code, for staff. */
export function toExtractionError(error: unknown, url: string): ExtractionError {
  if (error instanceof FetchError) {
    const collector = collectorStopCodeOf(error);
    if (collector) return { code: 'FETCH_FAILED', url, detail: `${collector}: ${COLLECTOR_STOP_DETAIL[collector]}; the run stops here` };
    // A RATE_LIMITED code needs the model's error codes to change; until then the detail says it.
    const backOff = isRateLimited(error) ? '; the site asked this crawler to back off, so the run stops here' : '';
    return { code: ERROR_CODES[error.code] ?? 'FETCH_FAILED', url, detail: `${error.code}: ${error.detail}${backOff}` };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: 'FETCH_FAILED', url, detail: `unexpected error: ${cutText(wellFormed(message), 200)}` };
}

/**
 * True for a fetch failure after which the rest of the source must not be requested this run: a bot challenge, a
 * refusal, the page limit, the site asking us to back off (`cause` is the fetch error behind `error`), or the box (or
 * the cloud's own fetching) not being available at all.
 */
export function stopsTheRun(error: ExtractionError, cause?: unknown): boolean {
  return (
    error.code === 'CHALLENGE_PAGE' ||
    error.code === 'AUTH_REQUIRED' ||
    error.code === 'PAGE_LIMIT' ||
    isRateLimited(cause) ||
    collectorStopCodeOf(cause) !== null ||
    collectorStopCodeIn(error) !== null
  );
}

function pageKindFor(accept: string | undefined): PageKind {
  const a = (accept ?? '').toLowerCase();
  if (a.includes('json')) return 'json';
  if (a.includes('xml') || a.includes('text/plain')) return 'sitemap';
  return 'html';
}

export async function runInventorySource<C>(adapter: InventorySource<C>, options: RunOptions): Promise<ExtractionResult> {
  const check = adapter.validateConfig(options.config);
  if (!check.ok) {
    return { vehicles: [], errors: [], pagesFetched: 0, complete: false, unsupportedReason: `INVALID_CONFIG: ${check.problem}` };
  }
  const config = check.config;
  const clock = options.clock ?? systemClock;
  const base = new URL(options.source.baseUrl);
  const delay = (config as { minDelayMs?: unknown }).minDelayMs;
  const minDelayMs = typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : 0;
  const maxPages = (config as { maxPages?: unknown }).maxPages;
  const fetchRun = options.fetcher.startRun({
    siteHost: base.hostname,
    ...(options.source.extraHosts ? { extraHosts: options.source.extraHosts } : {}),
    ...(options.source.via ? { via: options.source.via } : {}),
    // The adapter stops at maxPages itself; the fetcher's budget is the backstop.
    ...(typeof maxPages === 'number' && Number.isInteger(maxPages) && maxPages > 0 ? { pageBudget: maxPages } : {}),
  });
  const signal = options.signal ?? new AbortController().signal;
  let lastRequestAt: number | null = null;

  const ctx: InventoryRunContext<C> = {
    source: {
      sourceId: options.source.sourceId,
      tenantId: options.source.tenantId,
      dealershipId: options.source.dealershipId,
      kind: options.source.kind,
      baseUrl: options.source.baseUrl,
    },
    runId: options.runId,
    config,
    async fetchPage(url, init): Promise<FetchedPage> {
      if (signal.aborted) throw new Error('run cancelled');
      if (lastRequestAt !== null && minDelayMs > 0) {
        const wait = lastRequestAt + minDelayMs - clock.now();
        if (wait > 0) await clock.sleep(wait);
      }
      lastRequestAt = clock.now();
      try {
        const result = await fetchRun.fetch(new URL(url, base).href, pageKindFor(init?.accept));
        return {
          url: result.evidence.finalUrl,
          status: result.evidence.status,
          contentType: result.contentType === '' ? null : result.contentType,
          body: result.body.toString('utf8'),
          sha256: result.evidence.sha256,
        };
      } finally {
        lastRequestAt = clock.now();
      }
    },
    latestDelivery: async () => null,
    async pause(ms): Promise<void> {
      if (signal.aborted) return;
      let stop = () => {};
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
        signal.addEventListener('abort', stop, { once: true });
      });
      try {
        await Promise.race([clock.sleep(ms), stopped]);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    },
    signal,
    now: () => new Date(clock.now()),
    heartbeat: options.heartbeat ?? (async () => {}),
  };
  return adapter.run(ctx);
}
