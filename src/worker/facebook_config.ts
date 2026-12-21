import { isSafeId } from '../shared/ids.js';
import { createExtensionFacebookAdapter, FACEBOOK_NOT_PILOT_MESSAGE, MAX_PILOT_LIST } from './adapters/extension_facebook.js';
import { adapterResolver, effectiveDealerOrigins, STORE_UI_DEFAULT_DEALER_ORIGINS, type AdapterJob } from './adapters/registry.js';
import { createStoreUiFacebookAdapter, payloadRetireTarget, type StoreUiTiming } from './adapters/store_ui_facebook.js';
import { PreconditionError, type MarketplaceAdapter } from './adapters/types.js';

/**
 * Pure parsing of the worker's Facebook settings (main.ts reads the variables and passes the raw values here, so
 * the unit test needs no process environment). Errors name the setting only, never its value.
 */
export class FacebookConfigError extends Error {
  constructor(readonly setting: string, why: string) {
    super(`${setting} ${why}`);
    this.name = 'FacebookConfigError';
  }
}

/**
 * 'extension': the restricted bridge build (D34) answers worker commands. 'store-ui': the ORIGINAL Store build is driven
 * through its own graphical interface (D35); the bridge is not started.
 */
export type FacebookVia = 'off' | 'extension' | 'store-ui';

/**
 * D49 Phase 1: a worker that runs Facebook (either mode) has the SAVE_LISTING and JOIN_GROUP steps and reports
 * PHASE1_CAPABILITY; with Facebook off it does not, so the cloud never sends it those kinds.
 */
export const phase1Capable = (via: FacebookVia): boolean => via !== 'off';

/**
 * The Store's background scenes the operator may be pinned to (the Store build's own scene ids), plus 'off'. The pin is
 * the worker's half of a three-way check: the sealed package's bg_scene, the Store panel's setting and this pin must
 * all agree, or the job ends NOT_SENT before beginSend.
 */
export const STORE_BG_SCENES = ['off', 'curb', 'driveway', 'parkinglot', 'lot', 'blur'] as const;
export type StoreBgScene = (typeof STORE_BG_SCENES)[number];
export const isStoreBgScene = (v: string): v is StoreBgScene => (STORE_BG_SCENES as readonly string[]).includes(v);

export interface FacebookConfig {
  via: FacebookVia;
  /** Set when a valid pilot account was given (inert while via is 'off'). */
  pilotAccountId: string | undefined;
  /**
   * Present only when META_LISTER_PILOT_FACEBOOK_ACCOUNTS is set (task pil-4b): its 1 to 3 different accounts, in the
   * given order. Then pilotAccountId is undefined. Absent, the result is exactly the single-setting one.
   */
  pilotAccountIds?: string[];
  /**
   * Present (true) only when META_LISTER_FACEBOOK_ACCOUNTS=from-cloud (task wkr-fb-accounts-from-cloud, D47): the box
   * keeps no account list of its own; a Facebook job runs only when its claimed envelope carries facebook_posting true
   * (the cloud's per-account switch). Then pilotAccountId is undefined and pilotAccountIds absent. Absent, every other
   * result is exactly as before.
   */
  accountsFromCloud?: true;
  /** META_LISTER_STORE_BG_SCENE: the one background scene the Store-UI operator may run with. Default 'off'. */
  storeBgScene: StoreBgScene;
}

const PILOT_ACCOUNT = 'META_LISTER_PILOT_FACEBOOK_ACCOUNT';
const PILOT_ACCOUNTS = 'META_LISTER_PILOT_FACEBOOK_ACCOUNTS';
const FACEBOOK_ACCOUNTS = 'META_LISTER_FACEBOOK_ACCOUNTS';
/** The one value META_LISTER_FACEBOOK_ACCOUNTS takes (D47: the cloud's per-account switch decides). */
export const FACEBOOK_ACCOUNTS_FROM_CLOUD = 'from-cloud';
const isAccountId = (id: string) => isSafeId(id) && id.startsWith('acc_');

/**
 * META_LISTER_PILOT_FACEBOOK_ACCOUNTS, read as the cloud reads it (pil-4a, src/cloud/services/pilot-gate.ts): trimmed,
 * split on commas, each part trimmed; 1 to 3 different account ids. Absent or blank: undefined. The worker cannot import
 * cloud code, so the rule is repeated here; each id is checked with the worker's own account id rule, as the single
 * setting is. The two lists must name the same accounts: ops/release `pilot-accounts-check` compares them.
 */
function parsePilotAccounts(raw: string | undefined): string[] | undefined {
  const value = raw?.trim() ?? '';
  if (value === '') return undefined;
  const ids = value.split(',').map((part) => part.trim());
  if (ids.length > MAX_PILOT_LIST || !ids.every(isAccountId) || new Set(ids).size !== ids.length) {
    throw new FacebookConfigError(PILOT_ACCOUNTS, `must be 1 to ${MAX_PILOT_LIST} different account ids separated by commas (acc_...)`);
  }
  return ids;
}

export function parseFacebookConfig(
  raw: { via: string | undefined; pilotAccount: string | undefined; pilotAccounts?: string | undefined; accounts?: string | undefined; bgScene?: string | undefined },
  extensionConfigured: boolean,
): FacebookConfig {
  const viaRaw = raw.via ?? '';
  let via: FacebookVia;
  if (viaRaw === '' || viaRaw === 'off') via = 'off';
  else if (viaRaw === 'extension' || viaRaw === 'store-ui') via = viaRaw;
  else throw new FacebookConfigError('META_LISTER_FACEBOOK_VIA', "is not valid: expected 'off', 'extension' or 'store-ui'");

  const pilotRaw = raw.pilotAccount ?? '';
  let pilotAccountId: string | undefined;
  if (pilotRaw !== '') {
    if (!isAccountId(pilotRaw)) throw new FacebookConfigError(PILOT_ACCOUNT, 'must be one account id (acc_...)');
    pilotAccountId = pilotRaw;
  }
  const pilotAccountIds = parsePilotAccounts(raw.pilotAccounts);
  // Both set: refuse to start rather than guess which one is meant (the cloud refuses the same way).
  if (pilotAccountId !== undefined && pilotAccountIds !== undefined) throw new FacebookConfigError(`${PILOT_ACCOUNT} and ${PILOT_ACCOUNTS}`, 'are both set: set one, not both');
  // D47: the cloud's per-account switch instead of a box list. The exact value only; never together with the old
  // settings (they stay for rollback), and only with a Facebook mode: from-cloud with via off would be a box that
  // silently posts nothing, a mistake to report at start rather than at the first job.
  const accountsRaw = raw.accounts?.trim() ?? '';
  let accountsFromCloud = false;
  if (accountsRaw !== '') {
    if (accountsRaw !== FACEBOOK_ACCOUNTS_FROM_CLOUD) throw new FacebookConfigError(FACEBOOK_ACCOUNTS, `is not valid: expected '${FACEBOOK_ACCOUNTS_FROM_CLOUD}' or unset`);
    if (pilotAccountId !== undefined || pilotAccountIds !== undefined) {
      throw new FacebookConfigError(`${FACEBOOK_ACCOUNTS} and ${pilotAccountIds !== undefined ? PILOT_ACCOUNTS : PILOT_ACCOUNT}`, 'are both set: set one, not both');
    }
    if (via === 'off') throw new FacebookConfigError(FACEBOOK_ACCOUNTS, "needs META_LISTER_FACEBOOK_VIA 'store-ui' or 'extension'");
    accountsFromCloud = true;
  }

  if (via !== 'off') {
    if (pilotAccountId === undefined && pilotAccountIds === undefined && !accountsFromCloud) {
      throw new FacebookConfigError(PILOT_ACCOUNT, `(or ${FACEBOOK_ACCOUNTS}=${FACEBOOK_ACCOUNTS_FROM_CLOUD}) is required when META_LISTER_FACEBOOK_VIA is '${via}'`);
    }
    if (!extensionConfigured) throw new FacebookConfigError('META_LISTER_EXTENSION_*', `settings are required when META_LISTER_FACEBOOK_VIA is '${via}'`);
  }
  const sceneRaw = raw.bgScene ?? '';
  const storeBgScene: StoreBgScene = sceneRaw === '' ? 'off' : isStoreBgScene(sceneRaw) ? sceneRaw : (() => {
    throw new FacebookConfigError('META_LISTER_STORE_BG_SCENE', `is not valid: expected one of ${STORE_BG_SCENES.join(', ')}`);
  })();
  if (storeBgScene !== 'off' && via !== 'store-ui') throw new FacebookConfigError('META_LISTER_STORE_BG_SCENE', "may only be set with META_LISTER_FACEBOOK_VIA 'store-ui'");
  if (accountsFromCloud) return { via, pilotAccountId: undefined, accountsFromCloud: true, storeBgScene };
  return pilotAccountIds === undefined ? { via, pilotAccountId, storeBgScene } : { via, pilotAccountId, pilotAccountIds, storeBgScene };
}

/** The accounts the Facebook adapter may act for: the list, the one account, or none (also with from-cloud: no box list). */
export function facebookPilotAccounts(config: FacebookConfig): string[] {
  if (config.pilotAccountIds !== undefined) return [...config.pilotAccountIds];
  return config.pilotAccountId === undefined ? [] : [config.pilotAccountId];
}

/**
 * The adapter selection for the pilot list (task pil-4b): Facebook Marketplace goes to the extension or Store-UI adapter
 * built for exactly these accounts; every other platform is resolved as adapterResolver() resolves it (testmarket as
 * before, the rest stay at their gate). main.ts uses it only when META_LISTER_PILOT_FACEBOOK_ACCOUNTS is set; with the
 * single setting it keeps calling adapterResolver as before. Which account's browser, profile and display a job uses is
 * still decided by the job's own account (BrowserSupervisor), never by this list.
 */
export function pilotListAdapterResolver(opts: {
  via: 'extension' | 'store-ui';
  pilotAccountIds: readonly string[];
  storeUiExtensionId?: string;
  storeUiBgScenePin?: string;
  /** With via 'store-ui': the dealer sites the operator may open. Default STORE_UI_DEFAULT_DEALER_ORIGINS. */
  storeUiDealerOrigins?: readonly string[];
}): (platform: string) => MarketplaceAdapter {
  let facebook: MarketplaceAdapter;
  if (opts.via === 'extension') {
    facebook = createExtensionFacebookAdapter({ pilotAccountIds: opts.pilotAccountIds });
  } else if (opts.via === 'store-ui') {
    if (!opts.storeUiExtensionId) throw new Error("facebookVia 'store-ui' requires storeUiExtensionId");
    facebook = createStoreUiFacebookAdapter({ pilotAccountIds: opts.pilotAccountIds, extensionId: opts.storeUiExtensionId, dealerOrigins: opts.storeUiDealerOrigins ?? STORE_UI_DEFAULT_DEALER_ORIGINS, retireTarget: payloadRetireTarget, ...(opts.storeUiBgScenePin !== undefined ? { bgScenePin: opts.storeUiBgScenePin } : {}) });
  } else {
    throw new Error("pilotListAdapterResolver needs via 'extension' or 'store-ui'");
  }
  const others = adapterResolver();
  return (platform) => (platform === 'facebook_marketplace' ? facebook : others(platform));
}

/**
 * The adapter selection for META_LISTER_FACEBOOK_ACCOUNTS=from-cloud (task wkr-fb-accounts-from-cloud, owner decision
 * D47). The box keeps no account list: for a facebook_marketplace job it uses the extension or Store-UI adapter built
 * for exactly that job's account, and only when the claimed envelope carries facebook_posting true (the cloud's
 * per-account switch). A Facebook job whose envelope lacks the flag, or carries it false, gets the same final refusal an
 * account outside the pilot list gets (PreconditionError FACEBOOK_NOT_PILOT_MESSAGE: FAILED_NOT_SENT
 * PRECONDITION_FAILED), and the executor gives it before any browser page is opened.
 *
 * Each account's adapter is built once and kept, so its own per-account state (the Store-UI identity hold) lasts across
 * that account's jobs and session checks, as with the list. Each adapter accepts only its one account, so a payload
 * naming another account is still refused inside the adapter. Which profile, browser and display a job uses is still
 * decided by the job's own account (BrowserSupervisor).
 *
 * Called without a job (remote sign-in's session check, enrollment.ts), Facebook answers a session-only view: its
 * checkSession is the account's own adapter's checkSession (open to every account, as with the list: signing in is how
 * a new salesperson is added), and every other method refuses before it touches the page. Every other platform
 * resolves as adapterResolver() resolves it (testmarket as before, the rest stay at their gate).
 */
export function cloudFlagAdapterResolver(opts: {
  via: 'extension' | 'store-ui';
  storeUiExtensionId?: string;
  storeUiBgScenePin?: string;
  /** With via 'store-ui': the dealer sites the operator may open. Default STORE_UI_DEFAULT_DEALER_ORIGINS. */
  storeUiDealerOrigins?: readonly string[];
  /** Tests only: shorter Store-UI waits. */
  storeUiTiming?: Partial<StoreUiTiming>;
}): (platform: string, job?: AdapterJob) => MarketplaceAdapter {
  if (opts.via !== 'extension' && opts.via !== 'store-ui') throw new Error("cloudFlagAdapterResolver needs via 'extension' or 'store-ui'");
  if (opts.via === 'store-ui' && !opts.storeUiExtensionId) throw new Error("facebookVia 'store-ui' requires storeUiExtensionId");
  const build = (accountId: string): MarketplaceAdapter =>
    opts.via === 'extension'
      ? createExtensionFacebookAdapter({ pilotAccountIds: [accountId] })
      : createStoreUiFacebookAdapter({
          pilotAccountIds: [accountId],
          extensionId: opts.storeUiExtensionId!,
          dealerOrigins: opts.storeUiDealerOrigins ?? STORE_UI_DEFAULT_DEALER_ORIGINS,
          retireTarget: payloadRetireTarget,
          ...(opts.storeUiBgScenePin !== undefined ? { bgScenePin: opts.storeUiBgScenePin } : {}),
          ...(opts.storeUiTiming ? { timing: opts.storeUiTiming } : {}),
        });
  const built = new Map<string, MarketplaceAdapter>();
  const forAccount = (accountId: string): MarketplaceAdapter => {
    let adapter = built.get(accountId);
    if (adapter === undefined) {
      adapter = build(accountId);
      built.set(accountId, adapter);
    }
    return adapter;
  };
  const refuse = async (): Promise<never> => {
    throw new PreconditionError(FACEBOOK_NOT_PILOT_MESSAGE);
  };
  // The session-only view carries the same platform facts as a real adapter (read from one that is never used), so
  // the sign-in flow sees the same adapter shape it sees with the list.
  const facts = build('acc_session_view_facts');
  const sessionOnly: MarketplaceAdapter = {
    platform: facts.platform,
    absenceIsDefinitive: facts.absenceIsDefinitive,
    ...(facts.requiresExtension ? { requiresExtension: true as const } : {}),
    ...(facts.readsInboxViaExtension ? { readsInboxViaExtension: true as const } : {}),
    ...(facts.readsListingsViaExtension ? { readsListingsViaExtension: true as const } : {}),
    ...(facts.requiresScreenInput ? { requiresScreenInput: true as const } : {}),
    checkSession: (ctx) => forAccount(ctx.account.account_id).checkSession(ctx),
    findListing: refuse,
    getListing: refuse,
    createListing: refuse,
    updateListing: refuse,
    retireListing: refuse,
    readInbox: refuse,
    sendReply: refuse,
    findReply: refuse,
  };
  const others = adapterResolver();
  return (platform, job) => {
    if (platform !== 'facebook_marketplace') return others(platform);
    if (job === undefined) return sessionOnly;
    if (job.facebook_posting !== true) throw new PreconditionError(FACEBOOK_NOT_PILOT_MESSAGE);
    return forAccount(job.account_id);
  };
}

/**
 * A Store-UI adapter selection that follows the cloud's dealer website origins (the heartbeat answer's dealer_origins,
 * WorkerRunner.dealerOrigins). `build` makes the selection for one list of origins (adapterResolver,
 * pilotListAdapterResolver or cloudFlagAdapterResolver with their storeUiDealerOrigins option); `current` answers what
 * the cloud last said, and is asked each time an adapter is resolved, which for a job is when it starts. So a job runs
 * with the list current at its start, and a list changed by a later heartbeat applies from the next job on.
 *
 * The Store-UI operator copies its origins when it is built, so a changed list means a new selection: `build` runs
 * again, only then, and the selection is kept until the list changes again. What the old operators remembered in
 * memory (the Store-UI identity hold of an account) starts empty, exactly as after a worker restart; the cloud's own
 * pause of that account is what lasts.
 *
 * The first selection is built here, at once, with what `current` answers now, so a wrong setting still stops the
 * worker at its start and not at its first job. What an absent or an empty list means: effectiveDealerOrigins.
 */
export function dealerOriginsResolver(
  build: (dealerOrigins: readonly string[]) => (platform: string, job?: AdapterJob) => MarketplaceAdapter,
  current: () => readonly string[] | undefined,
): (platform: string, job?: AdapterJob) => MarketplaceAdapter {
  const select = (origins: readonly string[]) => ({ key: origins.join('\n'), resolve: build([...origins]) });
  let built = select(effectiveDealerOrigins(current()));
  return (platform, job) => {
    const origins = effectiveDealerOrigins(current());
    if (origins.join('\n') !== built.key) built = select(origins);
    return built.resolve(platform, job);
  };
}
