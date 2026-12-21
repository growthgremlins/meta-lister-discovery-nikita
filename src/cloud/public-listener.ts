import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { sha256Hex } from '../shared/crypto.js';
import { isLoopbackHost, sendJson } from '../shared/http.js';
import type { Logger } from '../shared/log.js';
import type { Cloud, CloudConfig } from './context.js';
import { DASHBOARD_CSP } from './dashboard/layout.js';
import { isRemoteSignInPath } from './dashboard/remote-sign-in-page.js';
import { isSoldPath } from './dashboard/sold-page.js';
import { clearedSessionCookie, DASHBOARD_COOKIE, endStaffSession, markPublicRequest, readCookie } from './dashboard/session.js';

export { isPublicRequest, markPublicRequest } from './dashboard/session.js';

/*
 * The public dashboard listener (task acc-1, owner decision D45; docs/ops/PUBLIC_DASHBOARD.md).
 *
 * An optional second listener, off unless META_LISTER_PUBLIC_LISTEN=host:port is set. Plain HTTP, bound to loopback
 * only, published by Tailscale Funnel (which terminates TLS) on cloudhost's port 10000. It shares the cloud's routes
 * but lets through ONLY the staff dashboard (/admin and /admin/*, its pages, its script and its viewer socket) and,
 * when remote sign-in is on, /remote-sign-in/*, and when the Sold page is on (sold-2), /sold and /sold/*. Every other path (/v1/device, /v1/admin, /healthz, anything else)
 * answers 404 here, and so does any path with dot segments, encoded dots or slashes, or backslashes, so nothing can
 * reach another route after normalisation. The private listener is not touched.
 *
 * Hardening here only: HSTS, a strict CSP with frame-ancestors 'none' on every answer, nosniff, a referrer policy and
 * X-Frame-Options; Secure cookies (isHttps is true for these requests); the client address from Funnel's
 * X-Forwarded-For (clientAddress, only for requests marked here); and a shorter idle limit for staff sessions.
 *
 * Idle limit: a staff session that was signed in on this listener ends after META_LISTER_PUBLIC_IDLE_MINUTES (default
 * 30) without a request here; its token row is deleted, so it stops working on both listeners. The last-use times live
 * in this process's memory only (staff_tokens has no last-use column): after a cloud restart every public session has
 * to sign in again. A session signed in on the private listener counts as signed out here (it is not ended).
 */

export const PUBLIC_LISTEN_SETTING = 'META_LISTER_PUBLIC_LISTEN';
/**
 * Task pub-2: `yes` when the cloud runs in a container on a bridge network (the pilot cloud on cloudhost). Then the
 * public listener may also bind exactly 0.0.0.0:<port> inside the container, which Docker must publish on host loopback
 * only (-p 127.0.0.1:<port>:<port>), so Funnel on the host reaches it and nothing else does. Never host networking.
 */
export const PUBLIC_LISTEN_CONTAINER_SETTING = 'META_LISTER_PUBLIC_LISTEN_CONTAINER';
export const PUBLIC_IDLE_SETTING = 'META_LISTER_PUBLIC_IDLE_MINUTES';
export const PUBLIC_IDLE_DEFAULT_MINUTES = 30;
export const PUBLIC_IDLE_MAX_MINUTES = 1440;
/** One year, this host only: ts.net names belong to Tailscale, so no includeSubDomains and no preload. */
export const PUBLIC_HSTS = 'max-age=31536000';

/** Why a META_LISTER_PUBLIC_LISTEN_CONTAINER value is not usable (only `yes`, or unset), or null. Never quotes the value. */
export function publicListenContainerProblem(raw: string): string | null {
  return raw === 'yes' ? null : 'must be yes (the cloud runs in a container) or unset';
}

/** Whether a public listener host may be bound: loopback, or exactly 0.0.0.0 inside a container (pub-2). */
export function publicListenHostAllowed(host: string, inContainer: boolean): boolean {
  return isLoopbackHost(host) || (inContainer && host === '0.0.0.0');
}

/**
 * host:port from META_LISTER_PUBLIC_LISTEN, or why it is not usable. The host must be a loopback address; with
 * inContainer (META_LISTER_PUBLIC_LISTEN_CONTAINER=yes) exactly 0.0.0.0 is also accepted, no other address.
 */
export function parsePublicListen(raw: string, opts: { inContainer?: boolean } = {}): { host: string; port: number } | { problem: string } {
  const match = /^(\[::1\]|[A-Za-z0-9.-]+):([0-9]{1,5})$/.exec(raw.trim());
  const port = match ? Number(match[2]) : NaN;
  if (!match || !(port >= 1 && port <= 65535)) return { problem: 'must be host:port with a port from 1 to 65535' };
  const host = match[1] === '[::1]' ? '::1' : match[1]!;
  if (!publicListenHostAllowed(host, opts.inContainer === true)) {
    return opts.inContainer
      ? { problem: `must bind a loopback address (127.0.0.1, [::1] or localhost) or, in a container, 0.0.0.0; Funnel publishes it` }
      : { problem: 'must bind a loopback address (127.0.0.1, [::1] or localhost); Funnel publishes it' };
  }
  return { host, port };
}

/** Why a META_LISTER_PUBLIC_IDLE_MINUTES value is not usable, or null. */
export function publicIdleMinutesProblem(raw: string): string | null {
  return /^[1-9][0-9]{0,3}$/.test(raw) && Number(raw) <= PUBLIC_IDLE_MAX_MINUTES
    ? null
    : `must be a whole number of minutes from 1 to ${PUBLIC_IDLE_MAX_MINUTES}`;
}

/** Why the public listener may not start with this configuration, or null. Messages name settings, never values. Staff 2FA may be optional or required (owner decision 2026-11-21, D45). */
export function publicDashboardProblem(config: CloudConfig): string | null {
  const limitsOn =
    config.staffLoginMaxFailures >= 1 &&
    config.staffLoginWindowSeconds > 0 &&
    config.staffLockoutSeconds > 0 &&
    config.staffLoginAddressBurst >= 1 &&
    config.staffLoginAddressRefillSeconds > 0;
  if (!limitsOn) return `${PUBLIC_LISTEN_SETTING} needs the staff sign-in limits on (META_LISTER_STAFF_LOGIN_MAX_FAILURES, META_LISTER_STAFF_LOCKOUT_MINUTES)`;
  return null;
}

/** The only paths the public listener serves. */
export function isPublicPath(pathname: string, remoteSignInOn: boolean, soldPageOn = false): boolean {
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  if (soldPageOn && isSoldPath(pathname)) return true;
  return remoteSignInOn && isRemoteSignInPath(pathname);
}

/**
 * The path of a request exactly as sent, or null when it could mean another path after normalisation: not starting
 * with a single "/", a backslash, an encoded dot, slash or backslash, or a "." or ".." segment.
 */
function exactPath(rawUrl: string | undefined): string | null {
  const raw = (rawUrl ?? '').split(/[?#]/, 1)[0]!;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /%(2e|2f|5c)/i.test(raw)) return null;
  if (raw.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  return raw;
}

/** On a public answer: frame-ancestors 'none' always, and sockets only over wss (Funnel is HTTPS only). */
function hardenCsp(policy: string): string {
  const withoutPlainSockets = policy.replace(/\s+ws:\/\/[^\s;]+/g, '');
  return /(^|;)\s*frame-ancestors\s/.test(withoutPlainSockets) ? withoutPlainSockets : `${withoutPlainSockets}; frame-ancestors 'none'`;
}

function cookieValue(setCookie: string, name: string): string | undefined {
  if (!setCookie.startsWith(`${name}=`)) return undefined;
  const raw = setCookie.slice(name.length + 1).split(';', 1)[0]!;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The request without one cookie, so every route sees it as absent. */
function dropCookie(req: IncomingMessage, name: string): void {
  const header = req.headers.cookie;
  if (!header) return;
  const kept = header.split(';').filter((part) => part.split('=', 1)[0]!.trim() !== name);
  if (kept.length > 0) req.headers.cookie = kept.join(';');
  else delete req.headers.cookie;
}

function refuse(socket: Duplex, status: number, code: string): void {
  const body = JSON.stringify({ error: code });
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\nConnection: close\r\nStrict-Transport-Security: ${PUBLIC_HSTS}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }
  socket.destroy();
}

/** Last use of each staff session signed in on the public listener, by token hash. Memory only. */
class IdleSessions {
  private readonly lastUse = new Map<string, number>();

  constructor(
    private readonly idleMs: number,
    private readonly now: () => number,
  ) {}

  register(token: string): void {
    const now = this.now();
    for (const [hash, at] of this.lastUse) if (now - at > this.idleMs) this.lastUse.delete(hash);
    this.lastUse.set(sha256Hex(token), now);
  }

  forget(token: string): void {
    this.lastUse.delete(sha256Hex(token));
  }

  /** live (and touched), idle (and forgotten), or unknown (not signed in on this listener). */
  check(token: string): 'live' | 'idle' | 'unknown' {
    const hash = sha256Hex(token);
    const at = this.lastUse.get(hash);
    if (at === undefined) return 'unknown';
    const now = this.now();
    if (now - at > this.idleMs) {
      this.lastUse.delete(hash);
      return 'idle';
    }
    this.lastUse.set(hash, now);
    return 'live';
  }
}

export interface PublicDashboard {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export function createPublicDashboard(opts: {
  cloud: Cloud;
  /** The cloud's shared request handler (the private listener's). */
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** The cloud's shared upgrade handler (the sign-in relay). */
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  remoteSignInOn: boolean;
  /** The Sold page is on (sold-2): /sold and /sold/* pass too. */
  soldPageOn?: boolean;
  idleMinutes?: number;
  now?: () => number;
  logger: Logger;
}): PublicDashboard {
  const idle = new IdleSessions((opts.idleMinutes ?? PUBLIC_IDLE_DEFAULT_MINUTES) * 60_000, opts.now ?? Date.now);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    markPublicRequest(req);
    const requestToken = readCookie(req, DASHBOARD_COOKIE);
    let pendingClear: string | undefined;
    const setHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      const key = name.toLowerCase();
      if (key === 'content-security-policy') return setHeader(name, hardenCsp(String(value)));
      if (key !== 'set-cookie') return setHeader(name, value);
      const cookies = (Array.isArray(value) ? [...(value as readonly string[])] : [String(value)]) as string[];
      let setsSession = false;
      for (const cookie of cookies) {
        const token = cookieValue(cookie, DASHBOARD_COOKIE);
        if (token === undefined) continue;
        setsSession = true;
        if (token) idle.register(token);
        else if (requestToken) idle.forget(requestToken);
      }
      if (pendingClear && !setsSession) cookies.push(pendingClear);
      return setHeader(name, cookies);
    }) as ServerResponse['setHeader'];

    setHeader('strict-transport-security', PUBLIC_HSTS);
    setHeader('content-security-policy', DASHBOARD_CSP);
    setHeader('x-frame-options', 'DENY');
    setHeader('x-content-type-options', 'nosniff');
    setHeader('referrer-policy', 'same-origin');

    const pathname = exactPath(req.url);
    if (!pathname || !isPublicPath(pathname, opts.remoteSignInOn, opts.soldPageOn === true)) return sendJson(res, 404, { error: 'NOT_FOUND' });

    if (requestToken) {
      const state = idle.check(requestToken);
      if (state !== 'live') dropCookie(req, DASHBOARD_COOKIE);
      if (state === 'idle') {
        try {
          await endStaffSession(opts.cloud, requestToken);
        } catch (err) {
          opts.logger.log('error', 'ending an idle public session failed', { error: String(err) });
          return sendJson(res, 500, { error: 'INTERNAL' });
        }
        opts.logger.log('info', 'idle public staff session ended');
        pendingClear = clearedSessionCookie(req);
        setHeader('set-cookie', pendingClear);
      }
    }
    await opts.handler(req, res);
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    markPublicRequest(req);
    socket.on('error', () => socket.destroy());
    const pathname = exactPath(req.url);
    const allowed = pathname !== null && (pathname.startsWith('/admin/') || (opts.remoteSignInOn && pathname === '/remote-sign-in/ws'));
    if (!allowed) return refuse(socket, 404, 'NOT_FOUND');
    const token = readCookie(req, DASHBOARD_COOKIE);
    const state = token ? idle.check(token) : 'unknown';
    if (token && state !== 'live') dropCookie(req, DASHBOARD_COOKIE);
    if (token && state === 'idle') {
      endStaffSession(opts.cloud, token)
        .catch((err) => opts.logger.log('error', 'ending an idle public session failed', { error: String(err) }))
        .finally(() => refuse(socket, 401, 'SIGNED_OUT'));
      return;
    }
    opts.upgrade(req, socket, head);
  };

  return { handle, upgrade };
}
