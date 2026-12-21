import { createExtensionFacebookAdapter } from './extension_facebook.js';
import { createExtensionTestmarketAdapter } from './extension_testmarket.js';
import { FACEBOOK_SIGN_IN_ORIGINS, facebookAdapter } from './facebook.js';
import { createStoreUiFacebookAdapter, payloadRetireTarget, type StoreUiTiming } from './store_ui_facebook.js';
import { testmarketAdapter } from './testmarket.js';
import type { MarketplaceAdapter } from './types.js';

/**
 * Raised for any platform whose external feasibility/authorization gate has not passed. Today that is every platform
 * except our own testmarket: personal Facebook Marketplace listing (O01) and inbox (O02) are unverified gates, and we do
 * not invent an integration for them.
 */
export class GateNotPassedError extends Error {
  constructor(readonly platform: string) {
    super(`external gate not passed for platform "${platform}"`);
  }
}

/**
 * The adapter for a platform. Facebook is handed out only when the caller says the worker's Facebook sign-in setting
 * is on (task sgn-1), and then only for sign-in and the session check: the job executor never passes the option, so
 * jobs on Facebook still stop at the gate.
 */
export function adapterFor(platform: string, opts: { facebookSignIn?: boolean } = {}): MarketplaceAdapter {
  if (platform === 'testmarket') return testmarketAdapter;
  if (platform === 'facebook_marketplace' && opts.facebookSignIn === true) return facebookAdapter;
  throw new GateNotPassedError(platform);
}

/**
 * What the executor tells an adapter resolver about the claimed job (task wkr-fb-accounts-from-cloud): the signed
 * account id of the envelope and the cloud's facebook_posting flag as claimed. Resolvers that do not need it ignore it;
 * callers without a job (remote sign-in) pass nothing.
 */
export interface AdapterJob {
  account_id: string;
  facebook_posting?: boolean | undefined;
}

export interface AdapterResolverOptions {
  /** How testmarket writes are performed. Default 'direct'. 'extension' is an explicit opt-in. */
  testmarketVia?: 'direct' | 'extension';
  /** How the extension adapter reads the inbox. Only valid with testmarketVia 'extension'. Default 'page'. */
  testmarketInboxVia?: 'page' | 'extension';
  /**
   * Facebook Marketplace for the pilot account only. 'extension': the restricted bridge build (D34). 'store-ui': the
   * original Store build driven through its own graphical interface (D35). Default 'off' (the gate stays closed).
   */
  facebookVia?: 'off' | 'extension' | 'store-ui';
  /** Required with facebookVia 'extension' or 'store-ui': the one account the Facebook adapter may act for. */
  pilotFacebookAccountId?: string;
  /** Required with facebookVia 'store-ui': the pinned Store build's extension id. */
  storeUiExtensionId?: string;
  /** With facebookVia 'store-ui': the dealer sites the operator may open. Default STORE_UI_DEFAULT_DEALER_ORIGINS. */
  storeUiDealerOrigins?: readonly string[];
  /** Tests only: shorter Store-UI waits. */
  storeUiTiming?: Partial<StoreUiTiming>;
  /** With facebookVia 'store-ui': META_LISTER_STORE_BG_SCENE, the one background scene the operator may run with. Default 'off'. */
  storeUiBgScenePin?: string;
}

/**
 * The pilot dealership's site, the one origin the owner's Store grant covers (98's pin condition 3).
 *
 * Since the inventory sprint (2026-12-01) the cloud's heartbeat answer carries the dealership's own origins
 * (dealer_origins) and the worker uses those. This constant is only what a worker falls back to while its cloud is
 * older and does not send the field (and what the stopped-worker preview commands use: they talk to no cloud). It goes
 * away once every cloud sends the field.
 */
export const STORE_UI_DEFAULT_DEALER_ORIGINS: readonly string[] = ['https://www.pilot-toyota.example'];

/**
 * What the Store-UI operator is built with when the cloud's list is empty. The operator needs at least one origin to be
 * built at all (store_ui_facebook.ts), and jobs that open no dealer page (inbox, replies, retiring) must keep running.
 * `.invalid` is reserved (RFC 2606) and never resolves, and the cloud never names it, so with this alone every listing
 * package is refused STORE_SOURCE_NOT_ALLOWED before anything is sent and no dealer page can open.
 */
export const NO_DEALER_ORIGIN = 'https://no-dealer-website.invalid';

const MAX_DEALER_ORIGINS = 50;

/**
 * The heartbeat answer's dealer_origins as the worker uses it. Absent (an older cloud): undefined. Present: the valid
 * entries, each as its normalized origin, without repeats; possibly none. An entry is valid when it is a string that
 * parses as an https address without user name or password, path, query or fragment. `invalid` counts what was left
 * out (the caller warns once); a field that is present but not a list counts as one invalid entry and an empty list, so
 * a malformed answer never widens what may be opened.
 */
export function parseCloudDealerOrigins(raw: unknown): { origins: string[] | undefined; invalid: number } {
  if (raw === undefined) return { origins: undefined, invalid: 0 };
  if (!Array.isArray(raw)) return { origins: [], invalid: 1 };
  const origins: string[] = [];
  let invalid = 0;
  for (const entry of raw) {
    let u: URL | undefined;
    try {
      u = typeof entry === 'string' && entry.length <= 300 ? new URL(entry) : undefined;
    } catch {
      u = undefined;
    }
    // The text after the scheme must be the host alone ("https://host" or "https://host:port", a trailing "/" allowed):
    // no credentials, path, query or fragment, also not an empty "?" or "#" that URL would hide.
    // The host is a plain name (letters, digits, dots, hyphens): a "*" pattern is not an origin and would match nothing.
    const plain =
      u !== undefined &&
      u.protocol === 'https:' &&
      u.username === '' &&
      u.password === '' &&
      /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(u.hostname) &&
      (u.origin === (entry as string).toLowerCase() || `${u.origin}/` === (entry as string).toLowerCase());
    if (!u || !plain || u.origin === NO_DEALER_ORIGIN || origins.length >= MAX_DEALER_ORIGINS) {
      invalid += 1;
      continue;
    }
    if (!origins.includes(u.origin)) origins.push(u.origin);
  }
  return { origins, invalid };
}

/**
 * The origins the Store-UI operator is built with, from what the cloud last said (WorkerRunner.dealerOrigins):
 * undefined (an older cloud) falls back to STORE_UI_DEFAULT_DEALER_ORIGINS for now; a list is authoritative, and an
 * empty one opens no dealer page at all (NO_DEALER_ORIGIN).
 */
export function effectiveDealerOrigins(fromCloud: readonly string[] | undefined): readonly string[] {
  if (fromCloud === undefined) return STORE_UI_DEFAULT_DEALER_ORIGINS;
  return fromCloud.length === 0 ? [NO_DEALER_ORIGIN] : fromCloud;
}

/** Explicit, opt-in adapter selection. Every platform other than testmarket stays gated in both modes. */
export function adapterResolver(opts: AdapterResolverOptions = {}): (platform: string) => MarketplaceAdapter {
  const via = opts.testmarketVia;
  if (via !== undefined && via !== 'direct' && via !== 'extension') throw new Error(`unknown testmarketVia "${String(via)}": expected 'direct' or 'extension'`);
  const inboxVia = opts.testmarketInboxVia;
  if (inboxVia !== undefined && inboxVia !== 'page' && inboxVia !== 'extension') throw new Error(`unknown testmarketInboxVia "${String(inboxVia)}": expected 'page' or 'extension'`);
  const fbVia = opts.facebookVia;
  if (fbVia !== undefined && fbVia !== 'off' && fbVia !== 'extension' && fbVia !== 'store-ui') throw new Error(`unknown facebookVia "${String(fbVia)}": expected 'off', 'extension' or 'store-ui'`);
  if ((fbVia === 'extension' || fbVia === 'store-ui') && !opts.pilotFacebookAccountId) throw new Error(`facebookVia '${fbVia}' requires pilotFacebookAccountId`);
  if (fbVia === 'store-ui' && !opts.storeUiExtensionId) throw new Error("facebookVia 'store-ui' requires storeUiExtensionId");
  if (fbVia !== 'store-ui' && (opts.storeUiExtensionId !== undefined || opts.storeUiDealerOrigins !== undefined || opts.storeUiTiming !== undefined || opts.storeUiBgScenePin !== undefined)) throw new Error("the storeUi* options require facebookVia 'store-ui'");
  const facebook =
    fbVia === 'extension'
      ? createExtensionFacebookAdapter({ pilotAccountId: opts.pilotFacebookAccountId! })
      : fbVia === 'store-ui'
        ? createStoreUiFacebookAdapter({
            pilotAccountId: opts.pilotFacebookAccountId!,
            extensionId: opts.storeUiExtensionId!,
            dealerOrigins: opts.storeUiDealerOrigins ?? STORE_UI_DEFAULT_DEALER_ORIGINS,
            ...(opts.storeUiTiming ? { timing: opts.storeUiTiming } : {}),
            ...(opts.storeUiBgScenePin !== undefined ? { bgScenePin: opts.storeUiBgScenePin } : {}),
            // lst-3: the retire target comes from the job payload; a payload without it refuses before any click.
            retireTarget: payloadRetireTarget,
          })
        : undefined;
  if (via !== 'extension') {
    if (inboxVia !== undefined) throw new Error("testmarketInboxVia requires testmarketVia 'extension'");
    return (platform) => (facebook && platform === 'facebook_marketplace' ? facebook : adapterFor(platform));
  }
  const extension = createExtensionTestmarketAdapter(inboxVia === undefined ? {} : { inboxVia });
  return (platform) => (platform === 'testmarket' ? extension : facebook && platform === 'facebook_marketplace' ? facebook : adapterFor(platform));
}

/**
 * The exact origins a sign-in tab may show at the top level. Testmarket: its own test app only (the origin of its
 * sign-in page, a private address). Facebook: FACEBOOK_SIGN_IN_ORIGINS.
 */
export function signInOriginsFor(platform: string, startUrl: string): readonly string[] {
  if (platform === 'facebook_marketplace') return FACEBOOK_SIGN_IN_ORIGINS;
  return [new URL(startUrl).origin];
}
