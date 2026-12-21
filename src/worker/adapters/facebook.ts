import { FACEBOOK_BASE_URL, normalizeFacebookHandle, type SessionState } from '../../shared/protocol.js';
import type { AdapterContext, MarketplaceAdapter } from './types.js';

/*
 * Facebook, sign-in and session check only (task sgn-1, owner instruction 2026-11-15). Listing, inbox and replies are
 * unpassed external gates (O01/O02): those methods throw before they touch the page. The session check opens one page
 * and reads only where it ended up. It never types, clicks or retries, never reads cookies or storage, and never reads
 * the page's content. That /me lands on the signed-in person's profile is an inference until the live run; any page it
 * does not recognise is answered "not signed in", never "signed in" (fail closed).
 */

/**
 * The only origins a Facebook sign-in tab may show at the top level. Exact https origins: no wildcard, no http.
 * Left out on purpose until the live run proves they are needed, each with its reason (exact names in
 * docs/ops/FACEBOOK_SIGN_IN.md; the live address is written only in src/shared/protocol.ts):
 *   the "m." and "web." hosts of the same site  other front ends; the sign-in page we open is www, and a tab sent
 *     elsewhere is the guard's signal that something unexpected happened.
 *   the "accountscenter." host and Meta's own account site  account settings, not sign-in.
 * Adding an origin needs a written reason here and in docs/ops/FACEBOOK_SIGN_IN.md.
 */
export const FACEBOOK_SIGN_IN_ORIGINS: readonly string[] = Object.freeze([FACEBOOK_BASE_URL]);

/** The page the session check opens. Facebook sends a signed-in person on to their own profile. */
export const FACEBOOK_SESSION_CHECK_URL = `${FACEBOOK_BASE_URL}/me`;

/** Called for listing, inbox and reply work on Facebook. Nothing has touched the page when it is thrown. */
export class PlatformNotSupportedError extends Error {
  constructor(
    readonly platform: string,
    readonly operation: string,
  ) {
    super(`${operation} is not supported on ${platform}: sign-in and session check only`);
  }
}

/** The session check landed on a page it does not recognise. The answer is "not signed in" (no state). */
export class UnrecognisedSessionPageError extends Error {
  constructor() {
    super('session check landed on a page it does not recognise');
  }
}

const CHALLENGE_PATHS = ['/checkpoint', '/two_step_verification', '/two_factor', '/auth_platform'];

function underPath(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}.`);
}

/** A sign-in page (LOGGED_OUT) or a security check (CHALLENGED) on the Facebook origin, or null for any other page. */
function signInStepFor(url: URL): 'LOGGED_OUT' | 'CHALLENGED' | null {
  if (url.origin !== FACEBOOK_BASE_URL) return null;
  const path = url.pathname.toLowerCase();
  if (underPath(path, '/login')) return 'LOGGED_OUT';
  if (CHALLENGE_PATHS.some((prefix) => underPath(path, prefix))) return 'CHALLENGED';
  return null;
}

function parsed(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

/** Facebook's password-recovery pages (/recover/initiate, /recover/code, /recover/password): forgotten password. */
const RECOVERY_PATH = '/recover';

/**
 * The show-list of a Facebook sign-in screen (#493, owner choices): may the viewer see a picture of the sign-in tab on
 * this address? Only the sign-in and security-check pages the session check reads as LOGGED_OUT or CHALLENGED, the
 * password-recovery pages, and Chrome's own error page. Every other address, the news feed and the rest of the account
 * included, is hidden. The session check does not read the recovery pages: a check that lands there is "not signed
 * in". Pure, so every case is tested without a browser.
 */
export function facebookScreenShown(address: string): boolean {
  if (address.startsWith('chrome-error://')) return true; // "site can't be reached": shows no page of the account
  const url = parsed(address);
  if (url === null) return false;
  if (signInStepFor(url) !== null) return true;
  return url.origin === FACEBOOK_BASE_URL && underPath(url.pathname.toLowerCase(), RECOVERY_PATH);
}

/**
 * The session state a final address shows, or null when the address is not one we recognise. Pure, so every case is
 * tested without a browser.
 */
export function facebookSessionStateFor(finalUrl: string, expectedHandle: string | null): SessionState | null {
  const url = parsed(finalUrl);
  if (url === null || url.origin !== FACEBOOK_BASE_URL) return null;
  const step = signInStepFor(url);
  if (step !== null) return step;
  const shown = normalizeFacebookHandle(url.toString());
  if (!shown) return null; // /me itself, the home page, any other page: not a profile
  const expected = normalizeFacebookHandle(expectedHandle);
  return expected !== null && expected === shown ? 'LOGGED_IN' : 'WRONG_ACCOUNT';
}

const notSupported = (operation: string) => () => Promise.reject(new PlatformNotSupportedError('facebook_marketplace', operation));

export const facebookAdapter: MarketplaceAdapter = {
  platform: 'facebook_marketplace',
  absenceIsDefinitive: false,

  async checkSession(ctx: AdapterContext): Promise<SessionState> {
    // One page load, no retry. Only the final address is read.
    await ctx.page.goto(FACEBOOK_SESSION_CHECK_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const state = facebookSessionStateFor(ctx.page.url(), ctx.account.expected_handle);
    if (!state) throw new UnrecognisedSessionPageError();
    return state;
  },

  findListing: notSupported('findListing'),
  getListing: notSupported('getListing'),
  createListing: notSupported('createListing'),
  updateListing: notSupported('updateListing'),
  retireListing: notSupported('retireListing'),
  readInbox: notSupported('readInbox'),
  sendReply: notSupported('sendReply'),
  findReply: notSupported('findReply'),
};
