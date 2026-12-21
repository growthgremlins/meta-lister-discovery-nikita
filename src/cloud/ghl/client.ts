// GhlClient: the one HTTP client for GHL (task ghl-1; spec 1.4, 15, 16.4 and 18.1). node:https and node:http only.
//
// - Requests come only from the endpoint table (endpoints.ts). Before any I/O the client refuses an unknown endpoint, a
//   never-called request, a host other than services.leadconnectorhq.com (a loopback simulator base URL is accepted
//   only when it is passed explicitly at construction), a token of the wrong kind, and any locationId in the path,
//   query or body that is not the bound link's and credential's location (X3).
// - Every request carries Authorization: Bearer and Version: v3. Connect timeout 5 s, response timeout 20 s.
// - Each request uses a fresh socket (agent: false), so "connected" is exact: the socket's connect event (http) or
//   secureConnect event (https) fires before Node writes any request byte. An error or timeout before it is NOT_SENT
//   (DNS, refused, connect timeout, TLS); after it, anything short of a parsed answer is AMBIGUOUS.
// - Outcomes (spec 18.1): OK, NOT_SENT, RATE_LIMITED, AUTH (401), FORBIDDEN (403), NOT_FOUND (404), REJECTED (400/422
//   with GHL's messages), AMBIGUOUS (timeout after connect, reset, 5xx, unparseable 2xx, 409, anything undocumented).
// - Reads retry (spec 16.4): up to 4 retries, full-jitter exponential from 500 ms, capped at 8 s, 20 s in total, on
//   NOT_SENT, 5xx, timeouts, resets and 429 (after the wait the headers give). Writes are sent once, never retried
//   here: a write whose outcome may have happened is UNKNOWN and only a read resolves it (G2).
// - The client never runs inside a database transaction (G1); the limiter hook runs its own short transactions.
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction, Socket } from 'node:net';
import { isLoopbackHost } from '../../shared/http.js';
import type { AccessToken } from './crypto.js';
import {
  buildRequest,
  GHL_BASE_URL,
  GHL_HOST,
  GHL_VERSION,
  GhlRefusedError,
  locationIdsIn,
  neverCalledReason,
  type EndpointId,
  type GhlTokenKind,
  type RequestInput,
} from './endpoints.js';

/** The rate-limit headers of one answer (spec 15.1); a field is absent when the header was missing or not a number. */
export interface RateHeaders {
  dailyLimit?: number;
  dailyRemaining?: number;
  dailyResetMs?: number;
  burstMax?: number;
  burstRemaining?: number;
  intervalMs?: number;
}

export type Priority = 0 | 1 | 2 | 3;

/** Who a request counts against in the shared limiter (one row set per location and link, keyed by credential). */
export interface RateScope {
  tenantId: string;
  dealershipId: string;
  linkId: string;
  locationId: string;
  credentialId: string;
}

export interface LimiterHook {
  acquire(scope: RateScope, priority: Priority): Promise<{ ok: true } | { ok: false; waitMs: number }>;
  /** After every attempt: the headers (if any answer came) and whether GHL counted the request. */
  observe(scope: RateScope, headers: RateHeaders | null, counted: boolean, status: number | null): Promise<void>;
}

export interface CallContext {
  /** The link's location; every locationId the request names must be this one. */
  locationId: string;
  token: AccessToken;
  /** The location the credential belongs to (it must equal locationId). */
  tokenLocationId: string;
  tokenKind: GhlTokenKind;
  rate?: RateScope;
  priority?: Priority;
}

interface Base {
  endpoint: EndpointId;
  attempts: number;
}
export type CallOutcome =
  | (Base & { kind: 'OK'; status: number; body: unknown; rate: RateHeaders | null })
  | (Base & { kind: 'NOT_SENT'; code: string })
  | (Base & { kind: 'RATE_LIMITED'; waitMs: number; source: 'local' | 'remote'; status: number | null })
  | (Base & { kind: 'AUTH'; status: 401; messages: string[] })
  | (Base & { kind: 'FORBIDDEN'; status: 403; messages: string[] })
  | (Base & { kind: 'NOT_FOUND'; status: 404; messages: string[] })
  | (Base & { kind: 'REJECTED'; status: number; messages: string[]; versionRejected: boolean; duplicateOf?: string; code?: string })
  | (Base & { kind: 'AMBIGUOUS'; status: number | null; code: string });

export type OutcomeKind = CallOutcome['kind'];

export interface CallOptions {
  /** Checks a 2xx body; false (or a string reason) makes the answer AMBIGUOUS: GHL answered, but not what we expect. */
  expect?: (body: unknown) => boolean;
  /**
   * Runs after the limiter slot is granted and right before the request is written (ghl-2: the ledger's PREPARED -> SENT
   * claim, spec 16.2). Returning false sends nothing: the outcome is NOT_SENT with code BEFORE_SEND_REFUSED and the
   * slot is given back.
   */
  beforeSend?: () => Promise<boolean>;
}

export interface GhlClientOptions {
  /** A loopback http(s) base URL of a simulator or fake server. Absent: https://services.leadconnectorhq.com. */
  simulatorBaseUrl?: string;
  connectTimeoutMs?: number;
  responseTimeoutMs?: number;
  /** DNS for the request (tests inject failures); defaults to the system resolver. */
  lookup?: LookupFunction;
  limiter?: LimiterHook;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  readRetry?: { maxRetries: number; baseMs: number; capMs: number; totalMs: number };
  maxBodyBytes?: number;
}

const DEFAULT_RETRY = { maxRetries: 4, baseMs: 500, capMs: 8000, totalMs: 20_000 };
const MAX_MESSAGES = 10;
const MAX_MESSAGE_LENGTH = 300;

/** The base URL this client may use: the GHL host over HTTPS, or an explicit loopback simulator. Throws otherwise. */
export function resolveBaseUrl(simulatorBaseUrl?: string): URL {
  if (simulatorBaseUrl === undefined) return new URL(GHL_BASE_URL);
  let url: URL;
  try {
    url = new URL(simulatorBaseUrl);
  } catch {
    throw new GhlRefusedError('HOST_NOT_ALLOWED', 'the GHL simulator base URL is not a URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const plain = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  if (!['http:', 'https:'].includes(url.protocol) || !isLoopbackHost(host) || !plain) {
    throw new GhlRefusedError('HOST_NOT_ALLOWED', `GHL requests go only to ${GHL_HOST} or an explicit loopback simulator`);
  }
  return url;
}

/** Whether a base URL is the real GHL host (results are LIVE GHL) or a simulator (results are SIMULATED). */
export function isLiveBase(url: URL): boolean {
  return url.protocol === 'https:' && url.hostname === GHL_HOST && url.port === '';
}

function num(headers: IncomingHttpHeaders, name: string): number | undefined {
  const raw = headers[name];
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (text === undefined || !/^\d{1,12}$/.test(text.trim())) return undefined;
  return Number(text.trim());
}

export function parseRateHeaders(headers: IncomingHttpHeaders): RateHeaders | null {
  const out: RateHeaders = {};
  const set = (key: keyof RateHeaders, name: string) => {
    const v = num(headers, name);
    if (v !== undefined) out[key] = v;
  };
  set('dailyLimit', 'x-ratelimit-limit-daily');
  set('dailyRemaining', 'x-ratelimit-daily-remaining');
  set('dailyResetMs', 'x-ratelimit-daily-reset');
  set('burstMax', 'x-ratelimit-max');
  set('burstRemaining', 'x-ratelimit-remaining');
  set('intervalMs', 'x-ratelimit-interval-milliseconds');
  return Object.keys(out).length > 0 ? out : null;
}

/** How long to wait after a 429 or a header saying nothing is left (spec 15.1: there is no Retry-After). */
export function waitFromHeaders(rate: RateHeaders | null): number {
  if (rate?.dailyRemaining === 0 && rate.dailyResetMs !== undefined) return rate.dailyResetMs;
  return rate?.intervalMs ?? 10_000;
}

/** GHL's error messages, as short plain strings (400 has a string, 422 an array). */
function messagesOf(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const raw = (body as Record<string, unknown>)['message'];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list
    .filter((m): m is string | number => typeof m === 'string' || typeof m === 'number')
    .slice(0, MAX_MESSAGES)
    .map((m) => String(m).slice(0, MAX_MESSAGE_LENGTH));
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

type Raw =
  | { kind: 'response'; status: number; headers: IncomingHttpHeaders; body: Buffer }
  | { kind: 'error'; connected: boolean; code: string };

export class GhlClient {
  readonly base: URL;
  readonly live: boolean;
  private readonly connectTimeoutMs: number;
  private readonly responseTimeoutMs: number;
  private readonly retry: typeof DEFAULT_RETRY;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly maxBodyBytes: number;

  constructor(private readonly options: GhlClientOptions = {}) {
    this.base = resolveBaseUrl(options.simulatorBaseUrl);
    this.live = isLiveBase(this.base);
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.responseTimeoutMs = options.responseTimeoutMs ?? 20_000;
    this.retry = options.readRetry ?? DEFAULT_RETRY;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.maxBodyBytes = options.maxBodyBytes ?? 5_000_000;
  }

  /**
   * One call. Every rule is checked before any I/O and a breach throws GhlRefusedError; everything after that is an
   * outcome. Reads may make several attempts (spec 16.4); a write makes exactly one.
   */
  async call(id: EndpointId, input: RequestInput, ctx: CallContext, options: CallOptions = {}): Promise<CallOutcome> {
    const built = buildRequest(id, input);
    if (ctx.tokenKind !== built.spec.token) {
      throw new GhlRefusedError('TOKEN_KIND', `${id} needs a ${built.spec.token} token, not a ${ctx.tokenKind} token`);
    }
    if (!SAFE_ID.test(ctx.locationId) || ctx.tokenLocationId !== ctx.locationId) {
      throw new GhlRefusedError('LOCATION_MISMATCH', `${id}: the credential does not belong to the link's location`);
    }
    if (locationIdsIn(input).some((named) => named !== ctx.locationId)) {
      throw new GhlRefusedError('LOCATION_MISMATCH', `${id}: the request names a location other than the link's`);
    }
    const url = new URL(built.pathAndQuery, this.base);
    if (url.origin !== this.base.origin || neverCalledReason(built.method, url.pathname)) {
      throw new GhlRefusedError('HOST_NOT_ALLOWED', `${id}: the request would leave the allowed host`);
    }

    const read = built.spec.effect === 'read';
    const started = this.now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const outcome = await this.attempt(id, url, built.method, built.body, ctx, attempts, options);
      if (!read || attempts > this.retry.maxRetries || !retryable(outcome)) return outcome;
      const backoff = Math.floor(this.random() * Math.min(this.retry.capMs, this.retry.baseMs * 2 ** (attempts - 1)));
      const wait = outcome.kind === 'RATE_LIMITED' ? Math.max(outcome.waitMs, backoff) : backoff;
      if (this.now() - started + wait > this.retry.totalMs) return outcome;
      await this.sleep(wait);
    }
  }

  private async attempt(
    id: EndpointId,
    url: URL,
    method: string,
    body: string | undefined,
    ctx: CallContext,
    attempts: number,
    options: CallOptions,
  ): Promise<CallOutcome> {
    const limiter = this.options.limiter;
    if (limiter && ctx.rate) {
      const slot = await limiter.acquire(ctx.rate, ctx.priority ?? 1);
      if (!slot.ok) return { kind: 'RATE_LIMITED', endpoint: id, attempts, waitMs: slot.waitMs, source: 'local', status: null };
    }
    if (options.beforeSend && !(await options.beforeSend())) {
      if (limiter && ctx.rate) await limiter.observe(ctx.rate, null, false, null);
      return { kind: 'NOT_SENT', endpoint: id, attempts, code: 'BEFORE_SEND_REFUSED' };
    }
    const raw = await this.send(url, method, body, ctx.token);
    const rate = raw.kind === 'response' ? parseRateHeaders(raw.headers) : null;
    if (limiter && ctx.rate) {
      // GHL does not count a 429, and a request that never left was not counted either.
      const counted = raw.kind === 'response' ? raw.status !== 429 : raw.connected;
      await limiter.observe(ctx.rate, rate, counted, raw.kind === 'response' ? raw.status : null);
    }
    return classify(id, attempts, raw, rate, options);
  }

  private send(url: URL, method: string, body: string | undefined, token: AccessToken): Promise<Raw> {
    const https = url.protocol === 'https:';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token.reveal()}`,
      Version: GHL_VERSION,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    return new Promise<Raw>((resolve) => {
      let connected = false;
      let settled = false;
      let responseTimer: NodeJS.Timeout | undefined;
      const finish = (result: Raw) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(responseTimer);
        resolve(result);
      };
      const fail = (code: string) => {
        finish({ kind: 'error', connected, code });
        req.destroy();
      };
      const req = (https ? httpsRequest : httpRequest)({
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (https ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
        ...(this.options.lookup ? { lookup: this.options.lookup } : {}),
      });
      const connectTimer = setTimeout(() => fail('CONNECT_TIMEOUT'), this.connectTimeoutMs);
      req.on('socket', (socket: Socket) => {
        socket.once(https ? 'secureConnect' : 'connect', () => {
          connected = true;
          clearTimeout(connectTimer);
          responseTimer = setTimeout(() => fail('RESPONSE_TIMEOUT'), this.responseTimeoutMs);
        });
      });
      req.on('error', (err: NodeJS.ErrnoException) => finish({ kind: 'error', connected, code: err.code ?? 'REQUEST_ERROR' }));
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > this.maxBodyBytes) {
            fail('BODY_TOO_LARGE');
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish({ kind: 'response', status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('aborted', () => fail('ECONNRESET'));
        res.on('error', (err: NodeJS.ErrnoException) => finish({ kind: 'error', connected: true, code: err.code ?? 'RESPONSE_ERROR' }));
      });
      req.end(body);
    });
  }
}

function retryable(outcome: CallOutcome): boolean {
  if (outcome.kind === 'NOT_SENT' || outcome.kind === 'RATE_LIMITED') return true;
  if (outcome.kind !== 'AMBIGUOUS') return false;
  // A read that GHL answered in a shape we did not expect, or with 409, is not retried: it would answer the same.
  return outcome.status === null || outcome.status >= 500;
}

function classify(id: EndpointId, attempts: number, raw: Raw, rate: RateHeaders | null, options: CallOptions): CallOutcome {
  const base = { endpoint: id, attempts };
  if (raw.kind === 'error') {
    if (!raw.connected) return { ...base, kind: 'NOT_SENT', code: raw.code };
    return { ...base, kind: 'AMBIGUOUS', status: null, code: raw.code };
  }
  let body: unknown;
  let parsed = true;
  try {
    body = raw.body.length === 0 ? undefined : JSON.parse(raw.body.toString('utf8'));
  } catch {
    parsed = false;
  }
  const status = raw.status;
  if (status >= 200 && status < 300) {
    if (!parsed || body === undefined || typeof body !== 'object' || body === null) {
      return { ...base, kind: 'AMBIGUOUS', status, code: 'UNPARSEABLE' };
    }
    if (options.expect && !options.expect(body)) return { ...base, kind: 'AMBIGUOUS', status, code: 'UNEXPECTED_SHAPE' };
    return { ...base, kind: 'OK', status, body, rate };
  }
  const messages = parsed ? messagesOf(body) : [];
  if (status === 429) return { ...base, kind: 'RATE_LIMITED', waitMs: waitFromHeaders(rate), source: 'remote', status };
  if (status === 401) return { ...base, kind: 'AUTH', status, messages };
  if (status === 403) return { ...base, kind: 'FORBIDDEN', status, messages };
  if (status === 404) return { ...base, kind: 'NOT_FOUND', status, messages };
  if ((status === 400 || status === 422) && parsed && body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const versionRejected = messages.some((m) => /version/i.test(m));
    const out: CallOutcome = { ...base, kind: 'REJECTED', status, messages, versionRejected };
    const code = typeof b['code'] === 'string' && /^[A-Z0-9_]{1,60}$/.test(b['code']) ? b['code'] : undefined;
    const duplicate = code === 'OPPORTUNITY_NO_DUPLICATE' || messages.some((m) => m.includes('OPPORTUNITY_NO_DUPLICATE'));
    if (code) out.code = code;
    if (id === 'E-17' && duplicate) {
      const meta = b['meta'];
      const existing = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['existingId'] : undefined;
      out.code = 'OPPORTUNITY_NO_DUPLICATE';
      if (typeof existing === 'string' && SAFE_ID.test(existing)) out.duplicateOf = existing;
    }
    // E-09: a location that refuses duplicate contacts answers 400 with meta.contactId and meta.matchingField (ghl-2).
    if (id === 'E-09' && status === 400) {
      const meta = b['meta'] && typeof b['meta'] === 'object' ? (b['meta'] as Record<string, unknown>) : undefined;
      const contactId = meta?.['contactId'];
      if (typeof contactId === 'string' && SAFE_ID.test(contactId)) {
        const field = meta?.['matchingField'];
        out.duplicateOf = contactId;
        out.code = field === 'email' ? 'CONTACT_DUPLICATE_EMAIL' : field === 'phone' ? 'CONTACT_DUPLICATE_PHONE' : 'CONTACT_DUPLICATE';
      }
    }
    return out;
  }
  // 5xx, 409 and anything undocumented: the request may have been applied.
  return { ...base, kind: 'AMBIGUOUS', status, code: status >= 500 ? 'SERVER_ERROR' : `HTTP_${status}` };
}
