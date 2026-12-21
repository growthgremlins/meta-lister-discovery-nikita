import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { sha256Hex } from '../../shared/crypto.js';
import { HttpError, parseCookies, serializeCookie } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { authenticateStaff, staffSessionState, type StaffSessionStage } from '../services/tenancy.js';

/** Holds the staff token that staffLogin issues (the same kind of token the JSON admin API takes as a bearer token). */
export const DASHBOARD_COOKIE = 'ml_staff';
/** Short-lived random value that protects the sign-in form itself against posts from other sites. */
export const LOGIN_COOKIE = 'ml_login';
export const LOGIN_COOKIE_SECONDS = 900;

/*
 * CSRF value = HMAC-SHA256 over "<purpose>:<value>", keyed with 32 bytes derived by HKDF-SHA256 from the cloud's
 * Ed25519 private key PEM (salt "meta-lister-dashboard", info "csrf-v1"). Chosen over a stored token or a new setting:
 *  - no table, migration or CloudConfig field, nothing to store or clean up;
 *  - bound to one session: a value from another session never fits, and it dies with the token row at sign-out;
 *  - survives cloud restarts because the signing key file persists (CLOUD_SIGNING_KEY_FILE);
 *  - HKDF with its own label keeps it apart from lease signing, and the key never leaves the server;
 *  - tests compute the same value from the same Cloud.
 */
function mac(cloud: Cloud, purpose: 'session' | 'login' | 'sold', value: string): string {
  const key = Buffer.from(hkdfSync('sha256', cloud.config.signingKey.privateKeyPem, 'meta-lister-dashboard', 'csrf-v1', 32));
  return createHmac('sha256', key).update(`${purpose}:${value}`).digest('base64url');
}

function matches(expected: string, submitted: unknown): boolean {
  if (typeof submitted !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(submitted);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function csrfToken(cloud: Cloud, sessionToken: string): string {
  return mac(cloud, 'session', sessionToken);
}

export function assertCsrf(cloud: Cloud, sessionToken: string, submitted: unknown): void {
  if (!matches(csrfToken(cloud, sessionToken), submitted)) throw new HttpError(403, 'CSRF');
}

/**
 * The Sold page's CSRF value (task sold-2-rep-sold-page): the same HMAC with its own purpose, over the remembered
 * device's secret, so it fits that one device only and dies when staff forget the device or turn the page off.
 */
export function soldCsrfToken(cloud: Cloud, deviceSecret: string): string {
  return mac(cloud, 'sold', deviceSecret);
}

export function assertSoldCsrf(cloud: Cloud, deviceSecret: string, submitted: unknown): void {
  if (!matches(soldCsrfToken(cloud, deviceSecret), submitted)) throw new HttpError(403, 'CSRF');
}

export function loginCsrfToken(cloud: Cloud, loginNonce: string): string {
  return mac(cloud, 'login', loginNonce);
}

export function assertLoginCsrf(cloud: Cloud, loginNonce: string | undefined, submitted: unknown): void {
  if (!loginNonce || !matches(loginCsrfToken(cloud, loginNonce), submitted)) throw new HttpError(403, 'CSRF');
}

/** A cookie value, or undefined when it is missing or badly encoded. */
export function readCookie(req: IncomingMessage, name: string): string | undefined {
  try {
    return parseCookies(req.headers.cookie)[name] || undefined;
  } catch {
    return undefined;
  }
}

export async function staffSessionFromRequest(
  cloud: Cloud,
  req: IncomingMessage,
): Promise<{ staff: StaffPrincipal; sessionToken: string } | null> {
  const sessionToken = readCookie(req, DASHBOARD_COOKIE);
  if (!sessionToken) return null;
  const staff = await authenticateStaff(cloud, sessionToken);
  return staff ? { staff, sessionToken } : null;
}

export interface AnyStaffSession {
  staff: StaffPrincipal;
  sessionToken: string;
  mustChangePassword: boolean;
  email: string;
  stage: StaffSessionStage;
  twoFactorOn: boolean;
}

/**
 * Any signed-in session at any stage: one that must still change a one-time password (task dsh-1a), give its 2FA code
 * or enrol in 2FA (task dsh-1b). Only the sign-in, password, 2FA pages and sign-out use it, each checking the stage;
 * every other page goes through staffSessionFromRequest, which takes only a FULL session.
 */
export async function passwordSessionFromRequest(cloud: Cloud, req: IncomingMessage): Promise<AnyStaffSession | null> {
  const sessionToken = readCookie(req, DASHBOARD_COOKIE);
  if (!sessionToken) return null;
  const state = await staffSessionState(cloud, sessionToken);
  return state
    ? { staff: state.principal, sessionToken, mustChangePassword: state.mustChangePassword, email: state.email, stage: state.stage, twoFactorOn: state.twoFactorOn }
    : null;
}

/** The one-time password page (dsh-1a). */
export const PASSWORD_PATH = '/admin/password';
/** The 2FA page: enrolment, or its status once on (dsh-1b). */
export const TWO_FACTOR_PATH = '/admin/2fa';
/** The code step after the password (dsh-1b). */
export const TWO_FACTOR_CODE_PATH = '/admin/2fa/code';

/**
 * Where a session at this stage belongs: the code page (carrying where to go after it), the password page, the
 * enrolment page, or next for a FULL session.
 */
export function stagePath(stage: StaffSessionStage, next = '/admin/jobs'): string {
  if (stage === 'CODE') return next === '/admin/jobs' ? TWO_FACTOR_CODE_PATH : `${TWO_FACTOR_CODE_PATH}?next=${encodeURIComponent(next)}`;
  if (stage === 'PASSWORD') return PASSWORD_PATH;
  if (stage === 'ENROL') return TWO_FACTOR_PATH;
  return next;
}

function plainAddress(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const unmapped = trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed;
  return isIP(unmapped) ? unmapped : null;
}

/*
 * Requests that came in on the public listener (task acc-1, src/cloud/public-listener.ts): plain HTTP on loopback behind
 * Tailscale Funnel, which terminates TLS and writes the client's address as the last X-Forwarded-For entry. Only that
 * listener marks requests; the private listener never does, so its behaviour stays exactly as before.
 */
const publicRequests = new WeakSet<IncomingMessage>();

/** Marks a request as one that arrived on the public listener. */
export function markPublicRequest(req: IncomingMessage): void {
  publicRequests.add(req);
}

export function isPublicRequest(req: IncomingMessage): boolean {
  return publicRequests.has(req);
}

/**
 * The client address for the sign-in limits. trustProxy off (the default): the socket's peer address, and any
 * X-Forwarded-For header is ignored because a client can type anything there. trustProxy on (META_LISTER_TRUST_PROXY=1,
 * only behind a reverse proxy such as Caddy that appends the real peer): the last X-Forwarded-For entry, which the
 * proxy itself wrote. A missing or malformed header falls back to the socket address.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string | null {
  const socketAddress = plainAddress(req.socket?.remoteAddress);
  // The public listener sits behind Funnel only (loopback bind), so its forwarded header is always Funnel's own.
  if (!trustProxy && !isPublicRequest(req)) return socketAddress;
  const header = req.headers['x-forwarded-for'];
  const joined = Array.isArray(header) ? header.join(',') : header;
  const last = joined?.split(',').pop();
  return plainAddress(last) ?? socketAddress;
}

/** Sign-out deletes the token row, so the token stops working everywhere at once. */
export async function endStaffSession(cloud: Cloud, sessionToken: string): Promise<void> {
  await cloud.db.query('DELETE FROM staff_tokens WHERE token_hash = $1', [sha256Hex(sessionToken)]);
}

/**
 * HTTPS directly (TLS socket), on the public listener (always HTTPS at Funnel), or through a proxy that sends "X-Forwarded-Proto: https" (Caddy does by default; nginx
 * needs proxy_set_header X-Forwarded-Proto $scheme). It can only ever add the Secure flag, never remove protection.
 */
export function isHttps(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket).encrypted) return true;
  if (isPublicRequest(req)) return true; // Funnel serves only HTTPS to the browser
  const header = req.headers['x-forwarded-proto'];
  const first = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

function cookie(req: IncomingMessage, name: string, value: string, maxAgeSeconds: number): string {
  return serializeCookie(name, value, { maxAgeSeconds, httpOnly: true, sameSite: 'Strict', secure: isHttps(req) });
}

export function sessionCookie(req: IncomingMessage, sessionToken: string, maxAgeSeconds: number): string {
  return cookie(req, DASHBOARD_COOKIE, sessionToken, maxAgeSeconds);
}

export function clearedSessionCookie(req: IncomingMessage): string {
  return cookie(req, DASHBOARD_COOKIE, '', 0);
}

export function loginCookie(req: IncomingMessage, nonce: string): string {
  return cookie(req, LOGIN_COOKIE, nonce, LOGIN_COOKIE_SECONDS);
}

export function clearedLoginCookie(req: IncomingMessage): string {
  return cookie(req, LOGIN_COOKIE, '', 0);
}

/** The remembered-device cookie of the Sold page (task sold-2-rep-sold-page): 400 days. */
export const SOLD_COOKIE_SECONDS = 400 * 24 * 60 * 60;

/**
 * The Sold page cookie, scoped to /sold so the browser never sends it to /admin or the API, HttpOnly, SameSite=Strict
 * and Secure behind HTTPS. Built here because serializeCookie always writes Path=/. The value is a base64url secret.
 */
export function soldCookie(req: IncomingMessage, name: string, deviceSecret: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(deviceSecret)) throw new Error('a Sold page cookie value must be base64url');
  const maxAge = deviceSecret === '' ? 0 : SOLD_COOKIE_SECONDS;
  return `${name}=${deviceSecret}; Path=/sold; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;
}
