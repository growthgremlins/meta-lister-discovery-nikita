import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../shared/crypto.js';
import type { Logger } from '../shared/log.js';
import {
  INBOX_LAYOUT_NOT_SENT_REASON,
  SIDE_EFFECT_KINDS,
  inboxLayoutCode,
  isInboxLayoutReadReason,
  isPhase1Kind,
  parseFacebookGroupUrl,
  sanitizeInboxLayout,
} from '../shared/protocol.js';
import type {
  AccountTarget,
  CreateListingPayload,
  JobEnvelope,
  JoinGroupPayload,
  ListingPackage,
  RetireListingPayload,
  SaveListingPayload,
  SendReplyPayload,
  SessionState,
  UpdateListingPayload,
  VerifyOperationPayload,
} from '../shared/protocol.js';
import { adapterFor as defaultAdapterFor, GateNotPassedError, type AdapterJob } from './adapters/registry.js';
import {
  AddressNotApprovedError,
  AmbiguousListingError,
  listingIdentified,
  listingMatches,
  PreconditionError,
  SessionLostError,
  unattendedWithoutHash,
  type AccountScreen,
  type AdapterContext,
  type FoundListing,
  type MarketplaceAdapter,
} from './adapters/types.js';
import { ActionDefiniteFailureError, type ExtensionBridge } from './extension/bridge.js';
import { InboxUnavailableError } from './adapters/facebook_inbox_read.js';
import { createAttemptScope } from './operator/scopes.js';
import { roleForJob, type BrowserSupervisor } from './browser.js';
import { CloudError, type CloudClient } from './cloud-client.js';
import type { DeviceIdentity } from './identity.js';
import type { FinalOutcome, Journal } from './journal.js';
import { leaseDeadline, leaseStillValid, verifyEnvelope, verifyLeaseFor } from './lease.js';
import type { PhotoCache } from './photos.js';
import { ExtensionNotReadyError } from './extension/provider.js';
import { ProfileOwnershipError } from './profile_guard.js';

export interface ExecutorDeps {
  identity: DeviceIdentity;
  journal: Journal;
  client: CloudClient;
  browsers: BrowserSupervisor;
  photos: PhotoCache;
  logger: Logger;
  evidenceDir: string;
  /** Safety margin: do not start an external action this close to lease expiry. */
  leaseMarginMs: number;
  /**
   * Picks the adapter. The second argument is the claimed job (its signed account id and the cloud's facebook_posting
   * flag, task wkr-fb-accounts-from-cloud); resolvers that do not need it ignore it. A PreconditionError from here ends
   * the job FAILED_NOT_SENT PRECONDITION_FAILED before any page is opened.
   */
  adapterFor?: (platform: string, job?: AdapterJob) => MarketplaceAdapter;
  /**
   * Supplies the extension bridge for adapters that set requiresExtension (production: createExtensionBridgeProvider, which
   * checks the pinned version and the license key on every call). Absent means such adapters cannot run. A final
   * ExtensionNotReadyError (revoked or missing key, wrong version) stops the job as not sent before any send.
   */
  extensionBridgeFor?: (accountId: string) => Promise<ExtensionBridge>;
}

const describe = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const notSent = (reason: string, extra: Partial<FinalOutcome> = {}): FinalOutcome => ({ outcome: 'FAILED_NOT_SENT', reason, ...extra });

/**
 * Which ACCOUNT_NOT_READY path answered (local diagnostics only: never journaled or reported). The worker log then says
 * whether the session check, a lost session mid-job or a missing profile paused the account, with the session state it
 * saw and nothing else (no cookies, tokens, addresses or profile contents).
 */
type NotReadyPath = 'session_check' | 'session_lost' | 'profile_not_provisioned';
const notReadyPaths = new WeakMap<FinalOutcome, NotReadyPath>();
const notReady = (path: NotReadyPath, extra: Partial<FinalOutcome>): FinalOutcome => {
  const final = notSent('ACCOUNT_NOT_READY', extra);
  notReadyPaths.set(final, path);
  return final;
};

/** A fixed precondition code (STORE_DESCRIPTION_SHA_MISSING), never page text or a sentence. */
const PRECONDITION_CODE = /^[A-Z][A-Z0-9_:]{0,120}$/;

/**
 * A failure before any external action is always safe to describe as "not sent". A precondition whose message is a
 * fixed code also reports it as `code` (fix-unattended-store-description-sha): the cloud keeps it on the job and the
 * dashboard says it in words.
 */
function beforeSend(err: unknown): FinalOutcome {
  if (err instanceof SessionLostError) return notReady('session_lost', { session_state: err.state });
  if (err instanceof PreconditionError || err instanceof AmbiguousListingError) {
    const code = PRECONDITION_CODE.test(err.message) ? { code: err.message } : {};
    return notSent('PRECONDITION_FAILED', { result: { error: describe(err), ...code } });
  }
  return notSent('NETWORK_BEFORE_SEND', { result: { error: describe(err) } });
}

/**
 * An inbox read that stopped for the page's layout (fix-inbox-layout-unsupported) is INBOX_LAYOUT_UNSUPPORTED, not a
 * network failure: a final reason, so the cloud tries once per scheduled round. The result keeps the fixed code
 * (FACEBOOK_INBOX_<reason>) and the structural record, sanitised again here so no free text leaves the worker. Any
 * other error keeps its usual outcome.
 */
function inboxReadStopped(err: unknown): FinalOutcome {
  if (!(err instanceof InboxUnavailableError) || !isInboxLayoutReadReason(err.reason)) return beforeSend(err);
  const layout = err.layout === undefined ? null : sanitizeInboxLayout({ ...err.layout, read_reason: err.reason });
  return notSent(INBOX_LAYOUT_NOT_SENT_REASON, {
    result: { error: describe(err), code: inboxLayoutCode(err.reason), ...(layout ? { inbox_layout: layout } : {}) },
  });
}

/**
 * Executes one claimed job and records the outcome in the local journal. It does not report to the cloud; the runner
 * does that (and keeps retrying until the cloud acknowledges).
 */
export async function runJob(deps: ExecutorDeps, envelope: JobEnvelope, receivedAtMono: number): Promise<FinalOutcome> {
  const check = verifyEnvelope(envelope, deps.identity.cloud_signing_public_key_pem, deps.identity.device_id);
  deps.journal.prepare(envelope);
  const recorded = deps.journal.get(envelope.job_id, envelope.attempt_no)!;
  if (recorded.state === 'FINAL') {
    return { outcome: recorded.outcome!, reason: recorded.reason ?? undefined, result: recorded.result ? JSON.parse(recorded.result) : undefined };
  }
  let final: FinalOutcome;
  if (!check.ok) {
    final = notSent('INVALID_PAYLOAD', { result: { check: check.reason } });
  } else {
    try {
      final = await execute(deps, envelope, receivedAtMono);
    } catch (err) {
      const state = deps.journal.get(envelope.job_id, envelope.attempt_no)?.state;
      final =
        state === 'MAYBE_SENT'
          ? { outcome: 'UNKNOWN', reason: 'WORKER_ERROR_AFTER_POSSIBLE_SEND', result: { error: describe(err) } }
          : notSent('WORKER_ERROR_BEFORE_SEND', { result: { error: describe(err) } });
    }
  }
  deps.journal.finalize(envelope.job_id, envelope.attempt_no, final);
  const notReadyPath = notReadyPaths.get(final);
  deps.logger.log('info', 'job finished', {
    job_id: envelope.job_id,
    attempt_no: envelope.attempt_no,
    kind: envelope.kind,
    outcome: final.outcome,
    reason: final.reason,
    ...(notReadyPath ? { not_ready_path: notReadyPath, session_state: final.session_state } : {}),
  });
  return final;
}

async function execute(deps: ExecutorDeps, envelope: JobEnvelope, receivedAtMono: number): Promise<FinalOutcome> {
  const account = (envelope.payload as { account: AccountTarget }).account;
  let adapter: MarketplaceAdapter;
  try {
    adapter = deps.adapterFor ? deps.adapterFor(account.platform, { account_id: envelope.account_id, facebook_posting: envelope.facebook_posting }) : defaultAdapterFor(account.platform);
  } catch (err) {
    if (err instanceof GateNotPassedError) return notSent('EXTERNAL_GATE_NOT_PASSED', { result: { platform: account.platform } });
    // A resolver's refusal (from-cloud: a Facebook job without the cloud's flag) is final and comes before any page.
    if (err instanceof PreconditionError) return beforeSend(err);
    throw err;
  }
  // D49 Phase 1 (task wkr-phase1-saves-groups-operator): SAVE_LISTING and JOIN_GROUP, and their reconciliation, run
  // only for a Facebook account on an adapter that has the Phase 1 steps. Anything else (testmarket) is a final refusal
  // before any page.
  const phase1Target = envelope.kind === 'VERIFY_OPERATION' && isPhase1Kind((envelope.payload as { target_kind?: unknown }).target_kind);
  if ((isPhase1Kind(envelope.kind) || phase1Target) && (account.platform !== 'facebook_marketplace' || !hasPhase1(adapter))) {
    return notSent('UNSUPPORTED_JOB', { result: { error: 'PHASE1_FACEBOOK_ONLY' } });
  }
  if (!leaseStillValid(leaseDeadline(envelope.lease, receivedAtMono), deps.leaseMarginMs)) return notSent('LEASE_EXPIRED_BEFORE_SEND');
  // Only side-effect kinds need the extension: reading and reconciliation must keep working on a misconfigured device.
  // The one read that does is an inbox read an adapter explicitly routes through it (readsInboxViaExtension);
  // VERIFY_OPERATION never needs one up front: it reads the page, and only when the page says "absent" does it
  // optionally ask the extension (read-only) whether the target's attempts are settled; a bridge problem there only
  // downgrades absence_definitive and never fails the job.
  const needsExtension =
    Boolean(adapter.requiresExtension) &&
    (SIDE_EFFECT_KINDS.has(envelope.kind) || (envelope.kind === 'SYNC_INBOX' && adapter.readsInboxViaExtension === true));
  if (needsExtension && !deps.extensionBridgeFor) return notSent('PRECONDITION_FAILED', { result: { error: 'EXTENSION_NOT_CONFIGURED' } });

  let ctx: AdapterContext;
  try {
    ctx = { page: await deps.browsers.page(envelope.account_id, roleForJob(envelope.kind, envelope.payload)), account, photoBytes: (ref) => deps.photos.get(ref) };
  } catch (err) {
    // No profile on this device yet means nobody ever signed in here: the same answer a fresh browser's session check gave.
    if (err instanceof ProfileOwnershipError && err.reason === 'PROFILE_NOT_PROVISIONED') {
      return notReady('profile_not_provisioned', { session_state: 'LOGGED_OUT', result: { error: describe(err) } });
    }
    return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: describe(err) } });
  }
  let bridge: ExtensionBridge | undefined;
  if (needsExtension) {
    try {
      bridge = await deps.extensionBridgeFor!(envelope.account_id);
    } catch (err) {
      if (err instanceof ExtensionNotReadyError && err.final) return notSent('PRECONDITION_FAILED', { result: { error: err.code } });
      return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: describe(err) } });
    }
    // A provider that resolves to nothing is a misconfiguration found before any send, not an unknown outcome.
    if (!bridge) return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: 'EXTENSION_BRIDGE_UNAVAILABLE' } });
  }
  const run = new Run(deps, envelope, ctx, adapter, bridge);

  // Preflight (blueprint E06 + M10): the right account must be signed in. Anything else pauses the account.
  let session: SessionState;
  try {
    session = await adapter.checkSession(ctx);
  } catch (err) {
    // A web address outside our own test app is the same kind of refusal as an unpassed gate: final, never retried.
    if (err instanceof AddressNotApprovedError) return notSent('EXTERNAL_GATE_NOT_PASSED', { result: { platform: account.platform, error: describe(err) } });
    return notSent('NETWORK_BEFORE_SEND', { result: { error: describe(err) } });
  }
  if (session !== 'LOGGED_IN') return notReady('session_check', { session_state: session });
  await run.emit('PREFLIGHT_OK');

  switch (envelope.kind) {
    case 'CREATE_LISTING':
      return run.createListing(envelope.payload as CreateListingPayload);
    case 'UPDATE_LISTING':
      return run.updateListing(envelope.payload as UpdateListingPayload);
    case 'RETIRE_LISTING':
      return run.retireListing(envelope.payload as RetireListingPayload);
    case 'SEND_REPLY':
      return run.sendReply(envelope.payload as SendReplyPayload);
    case 'SYNC_INBOX':
      return run.syncInbox();
    case 'VERIFY_OPERATION':
      return run.verifyOperation(envelope.payload as VerifyOperationPayload);
    case 'SAVE_LISTING':
      return run.saveListing(envelope.payload as SaveListingPayload);
    case 'JOIN_GROUP':
      return run.joinGroup(envelope.payload as JoinGroupPayload);
    default:
      return notSent('UNSUPPORTED_JOB');
  }
}

type Phase1Adapter = MarketplaceAdapter & Required<Pick<MarketplaceAdapter, 'chooseSaveListing' | 'listingSaveState' | 'saveListing' | 'readGroupJoin' | 'joinGroup'>>;

const hasPhase1 = (a: MarketplaceAdapter): a is Phase1Adapter =>
  typeof a.chooseSaveListing === 'function' &&
  typeof a.listingSaveState === 'function' &&
  typeof a.saveListing === 'function' &&
  typeof a.readGroupJoin === 'function' &&
  typeof a.joinGroup === 'function';

/** At most this many of the cloud's known dealership listing ids are honoured as exclusions. */
const MAX_EXCLUDED_LISTINGS = 200;
const LISTING_ID = /^[0-9]{1,30}$/;

interface SideEffectSteps {
  /** Read-only: has an earlier attempt already done this? Throw PreconditionError if the world is not as expected. */
  precheck(): Promise<Record<string, unknown> | null>;
  /** Receives the per-attempt context: the base context, plus the extension bridge and a fresh AttemptScope when the adapter needs one. */
  act(ctx: AdapterContext): Promise<void>;
  /** Read-only, separate from the action's own response (blueprint E08). */
  verify(): Promise<{ ok: boolean; result: Record<string, unknown> }>;
  /** What the action itself reported (the published listing id), kept on every UNKNOWN result for the operator and reconciliation. */
  reported?(): Record<string, unknown>;
  /**
   * D49 Phase 1: this kind's act throws ActionDefiniteFailureError only before its external effect (the press), like an
   * adapter's definiteFailureBeforeEffectIsNotSent but for this kind alone.
   */
  definiteFailureIsNotSent?: boolean;
}

class Run {
  private seq = 0;

  constructor(
    private readonly deps: ExecutorDeps,
    private readonly env: JobEnvelope,
    private readonly ctx: AdapterContext,
    private readonly adapter: MarketplaceAdapter,
    private readonly bridge?: ExtensionBridge,
  ) {}

  /** Best-effort progress event (also keeps the cloud lease alive). The local journal is the source of truth. */
  async emit(type: string, data: Record<string, unknown> = {}): Promise<void> {
    try {
      await this.deps.client.events(this.env.job_id, { attempt_no: this.env.attempt_no, events: [{ seq: ++this.seq, type, at: new Date().toISOString(), data }] });
    } catch (err) {
      this.deps.logger.log('warn', 'event not delivered', { job_id: this.env.job_id, type, error: describe(err) });
    }
  }

  private async capture(label: string): Promise<{ screenshot: string; sha256: string } | { screenshot_error: string }> {
    try {
      mkdirSync(this.deps.evidenceDir, { recursive: true });
      const file = path.join(this.deps.evidenceDir, `${this.env.job_id}-a${this.env.attempt_no}-${label}.png`);
      const bytes = await this.ctx.page.screenshot({ path: file });
      return { screenshot: file, sha256: sha256Hex(bytes) };
    } catch (err) {
      return { screenshot_error: describe(err) };
    }
  }

  /** The fencing protocol around every external effect. */
  private async sideEffect(steps: SideEffectSteps): Promise<FinalOutcome> {
    let done: Record<string, unknown> | null;
    try {
      done = await steps.precheck();
    } catch (err) {
      return beforeSend(err);
    }
    if (done) return { outcome: 'VERIFIED', result: { ...done, already_done: true } };

    // Refuse before beginSend and before the durable MAYBE_SENT: an extension adapter without a bridge must never reach the cloud SENDING transition or the action.
    const bridge = this.bridge;
    if (this.adapter.requiresExtension && !bridge) return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: 'EXTENSION_BRIDGE_UNAVAILABLE' } });
    // The same for a screen-input adapter (D35): THIS account's own display, resolved from its open browser, or no send.
    let screen: AccountScreen | undefined;
    if (this.adapter.requiresScreenInput) {
      if (this.adapter.requiresExtension) return notSent('PRECONDITION_FAILED', { result: { error: 'ADAPTER_MISCONFIGURED' } });
      try {
        screen = this.deps.browsers.screenFor(this.env.account_id);
      } catch (err) {
        return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: 'SCREEN_UNAVAILABLE', detail: describe(err) } });
      }
    }

    let lease;
    try {
      lease = (await this.deps.client.beginSend(this.env.job_id, this.env.attempt_no)).lease;
    } catch (err) {
      // No acknowledgement means no action. If the cloud did record SENDING, our journal still proves nothing was sent.
      return notSent(err instanceof CloudError ? 'BEGIN_SEND_REFUSED' : 'BEGIN_SEND_UNACKED', { result: { error: describe(err) } });
    }
    const leaseCheck = verifyLeaseFor(lease, this.env, this.deps.identity.cloud_signing_public_key_pem);
    if (!leaseCheck.ok) return notSent('INVALID_PAYLOAD', { result: { lease: leaseCheck.reason } });
    if (!leaseStillValid(leaseDeadline(lease, performance.now()), this.deps.leaseMarginMs)) return notSent('LEASE_EXPIRED_BEFORE_SEND');
    // Last check before the external effect: this worker must still own the account's browser profile.
    try {
      this.deps.browsers.assertOwnership(this.env.account_id);
    } catch (err) {
      return notSent('BROWSER_ERROR_BEFORE_SEND', { result: { error: describe(err) } });
    }

    this.deps.journal.markMaybeSent(this.env.job_id, this.env.attempt_no); // durable BEFORE the action
    await this.emit('MAYBE_SENT');
    // The scope exists only from here on: every path that returns before MAYBE_SENT never minted one.
    const actCtx: AdapterContext = this.adapter.requiresExtension
      ? { ...this.ctx, extension: { bridge: bridge!, scope: createAttemptScope(this.env.job_id, this.env.attempt_no) } }
      : screen
        ? { ...this.ctx, screen: { screen, scope: createAttemptScope(this.env.job_id, this.env.attempt_no) } }
        : this.ctx;
    let actionError: string | undefined;
    try {
      await steps.act(actCtx);
      await this.emit('ACTION_CONFIRMED');
    } catch (err) {
      actionError = describe(err);
      await this.emit('ACTION_NOT_CONFIRMED', { error: actionError });
      // Only for an adapter that raises ActionDefiniteFailureError strictly before its external effect (the Store-UI
      // operator: before it clicks Publish). Anything else after MAYBE_SENT stays UNKNOWN: no blind retry.
      if ((this.adapter.definiteFailureBeforeEffectIsNotSent || steps.definiteFailureIsNotSent) && err instanceof ActionDefiniteFailureError) {
        return notSent('PRECONDITION_FAILED', { result: { code: err.reason, ...(err.detail ? { detail: err.detail } : {}), after_maybe_sent: true } });
      }
    }
    try {
      const verified = await steps.verify();
      if (verified.ok) return { outcome: 'VERIFIED', result: { ...verified.result, ...(actionError ? { action_error: actionError } : {}) } };
      return {
        outcome: 'UNKNOWN',
        reason: actionError ? 'NO_CONFIRMATION_AFTER_SEND' : 'NOT_VERIFIED_AFTER_SEND',
        result: { ...verified.result, ...steps.reported?.(), action_error: actionError },
      };
    } catch (err) {
      return { outcome: 'UNKNOWN', reason: 'VERIFICATION_FAILED_AFTER_SEND', result: { ...steps.reported?.(), action_error: actionError, verify_error: describe(err) } };
    }
  }

  /**
   * The context for every read-only step (precheck, verify, reconciliation). An adapter that reads through the extension
   * gets the bridge as a read handle (no AttemptScope, so it can never act); any other adapter gets the base context.
   */
  private get readCtx(): AdapterContext {
    return this.adapter.requiresExtension && this.adapter.readsListingsViaExtension && this.bridge ? { ...this.ctx, extensionRead: { bridge: this.bridge } } : this.ctx;
  }

  private listingResult(found: FoundListing): Record<string, unknown> {
    return {
      external_listing_id: found.external_listing_id,
      external_url: found.external_url,
      observed_status: found.status,
      observed_version: found.version,
      observed: found.fields,
      ...(found.observed_fields ? { observed_fields: [...found.observed_fields] } : {}),
    };
  }

  /**
   * identity: 'id' requires the found listing to be the one the action reported; 'fields' requires listingIdentified
   * (a search by year, make, model and price alone may find a look-alike); 'none' is for lookups by the listing's own id.
   */
  private async verifyListing(found: FoundListing | null, pkg: ListingPackage, label: string, identity: { id: string } | 'fields' | 'none' = 'none') {
    if (!found) return { ok: false, result: { found: false } };
    const match = listingMatches(found, pkg);
    if (!match.matches) return { ok: false, result: { found: true, diffs: match.diffs, external_listing_id: found.external_listing_id } };
    if (typeof identity === 'object' && found.external_listing_id !== identity.id) {
      return { ok: false, result: { found: true, diffs: ['listing_id_mismatch'], external_listing_id: found.external_listing_id, published_listing_id: identity.id } };
    }
    if (identity === 'fields' && !listingIdentified(found, pkg)) {
      return { ok: false, result: { found: true, diffs: ['not_identified'], external_listing_id: found.external_listing_id } };
    }
    return { ok: true, result: { ...this.listingResult(found), evidence: await this.capture(label) } };
  }

  createListing(payload: CreateListingPayload): Promise<FinalOutcome> {
    const pkg = payload.listing;
    let published: string | undefined; // the id the action itself reported, when the adapter reports one
    let attention: string[] | undefined; // fixed codes the action reported for the operator; never page text
    // D47 unattended create without an approved hash: the sha256 of the description the operator typed. The listing is
    // verified against it and the cloud stores it on the listing. An approved hash, when present, is what is checked.
    let typedSha: string | undefined;
    const typed = () => (typedSha ? { description_sha256: typedSha } : {});
    return this.sideEffect({
      precheck: async () => {
        // A package this adapter can never publish fails here, with nothing sent.
        this.adapter.preflightCreate?.(pkg);
        const found = await this.adapter.findListing(this.readCtx, pkg);
        if (!found) {
          // Read-only checks of the account's own UI (D35 Store-UI): a job that cannot go ahead ends NOT_SENT here, before beginSend.
          await this.adapter.preflightCreateUi?.(this.readCtx, pkg);
          return null;
        }
        const match = listingMatches(found, pkg);
        if (!match.matches) throw new PreconditionError(`an active listing for this vehicle already exists with different ${match.diffs.join(', ')}`);
        // Never "already done" on a look-alike: the same year, make, model and price may be another vehicle's listing.
        if (!listingIdentified(found, pkg)) throw new PreconditionError('an active listing with the same year, make, model and price exists and nothing observed shows it is this vehicle');
        return this.listingResult(found);
      },
      act: async (ctx) => {
        const created = await this.adapter.createListing(ctx, pkg);
        if (created) {
          published = created.external_listing_id;
          attention = created.attention?.length ? [...created.attention] : undefined;
          if (typeof created.description_sha256 === 'string' && /^[0-9a-f]{64}$/.test(created.description_sha256)) typedSha = created.description_sha256;
        }
      },
      verify: async () => {
        const checkPkg = typedSha && unattendedWithoutHash(pkg) ? { ...pkg, expected_description_sha256: typedSha } : pkg;
        const v = await this.verifyListing(await this.adapter.findListing(this.readCtx, pkg), checkPkg, 'create', published === undefined ? 'fields' : { id: published });
        return v.ok ? { ...v, result: { ...v.result, ...(attention ? { attention } : {}), ...typed() } } : v;
      },
      reported: () => ({ ...(published === undefined ? {} : { published_listing_id: published }), ...(attention ? { attention } : {}), ...typed() }),
    });
  }

  updateListing(payload: UpdateListingPayload): Promise<FinalOutcome> {
    const pkg = payload.listing;
    return this.sideEffect({
      precheck: async () => {
        const found = await this.adapter.getListing(this.readCtx, payload.external_listing_id);
        if (!found) throw new PreconditionError('listing no longer exists on the platform');
        if (found.status !== 'ACTIVE') throw new PreconditionError(`listing is ${found.status}`);
        return listingMatches(found, pkg).matches ? this.listingResult(found) : null;
      },
      act: (ctx) => this.adapter.updateListing(ctx, payload.external_listing_id, pkg),
      verify: async () => this.verifyListing(await this.adapter.getListing(this.readCtx, payload.external_listing_id), pkg, 'update'),
    });
  }

  retireListing(payload: RetireListingPayload): Promise<FinalOutcome> {
    const retired = (found: FoundListing | null) => !found || found.status === 'SOLD';
    return this.sideEffect({
      precheck: async () => {
        const found = await this.adapter.getListing(this.readCtx, payload.external_listing_id);
        return retired(found) ? { external_listing_id: payload.external_listing_id, observed_status: found?.status ?? 'GONE' } : null;
      },
      act: (ctx) => this.adapter.retireListing(ctx, payload.external_listing_id, payload),
      verify: async () => {
        const found = await this.adapter.getListing(this.readCtx, payload.external_listing_id);
        if (!retired(found)) return { ok: false, result: { observed_status: found?.status } };
        return { ok: true, result: { external_listing_id: payload.external_listing_id, observed_status: found?.status ?? 'GONE', evidence: await this.capture('retire') } };
      },
    });
  }

  sendReply(payload: SendReplyPayload): Promise<FinalOutcome> {
    const find = () => this.adapter.findReply(this.readCtx, payload.external_thread_id, payload.in_reply_to_external_message_id, payload.text);
    return this.sideEffect({
      precheck: async () => {
        const existing = await find();
        return existing ? { ...existing } : null;
      },
      act: (ctx) => this.adapter.sendReply(ctx, payload.external_thread_id, payload.text),
      verify: async () => {
        const reply = await find();
        return reply ? { ok: true, result: { ...reply, evidence: await this.capture('reply') } } : { ok: false, result: { found: false } };
      },
    });
  }

  /** Read-only, so a failure is simply "not sent" (an inbox layout stop is INBOX_LAYOUT_UNSUPPORTED, final for this job). */
  async syncInbox(): Promise<FinalOutcome> {
    try {
      // Read-only: the bridge (when the adapter reads through the extension) is a read handle, never an attempt scope.
      const readCtx: AdapterContext = this.adapter.readsInboxViaExtension === true && this.bridge ? { ...this.ctx, extensionRead: { bridge: this.bridge } } : this.ctx;
      const threads = await this.adapter.readInbox(readCtx);
      const ingested = await this.deps.client.inbox({ account_id: this.env.account_id, threads });
      return { outcome: 'VERIFIED', result: { threads: threads.length, ...ingested } };
    } catch (err) {
      return inboxReadStopped(err);
    }
  }

  /**
   * May the cloud treat "absent on the page" as proof the target never happens? Evaluated only after the page says
   * absent. An extension run can still be in flight, so for extension adapters every attempt that may have reached
   * the extension must be proven settled with no effect; any doubt is false. Never throws, never acts.
   */
  private async absenceDefinitive(payload: VerifyOperationPayload): Promise<boolean> {
    if (!this.adapter.absenceIsDefinitive) return false;
    if (!this.adapter.requiresExtension) return true;
    try {
      const rows = this.deps.journal.attemptsFor(payload.target_job_id);
      if (rows.length === 0 || rows.some((r) => r.account_id !== this.env.account_id)) return false;
      const acted = rows.filter((r) => r.maybe_sent_at !== null);
      if (acted.length === 0) return true; // markMaybeSent precedes every act, so the extension was never asked
      const settled = this.adapter.extensionAttemptsSettledWithoutEffect;
      if (!settled || !this.deps.extensionBridgeFor) return false;
      const bridge = await this.deps.extensionBridgeFor(this.env.account_id);
      if (!bridge) return false;
      return await settled.call(this.adapter, { ...this.ctx, extensionRead: { bridge } }, acted.map((r) => ({ job_id: r.job_id, attempt_no: r.attempt_no })));
    } catch {
      return false;
    }
  }

  /**
   * Read context for reconciliation. Extension adapters read through a bridge from the provider; if none can be had the
   * context has no bridge, the adapter reads nothing (null) and absence stays non-definitive. Never acts, never throws.
   */
  private async verifyReadCtx(): Promise<AdapterContext> {
    if (!this.adapter.requiresExtension || !this.adapter.readsListingsViaExtension) return this.ctx;
    try {
      const bridge = this.bridge ?? (this.deps.extensionBridgeFor ? await this.deps.extensionBridgeFor(this.env.account_id) : undefined);
      return bridge ? { ...this.ctx, extensionRead: { bridge } } : this.ctx;
    } catch {
      return this.ctx;
    }
  }

  private phase1Adapter(): Phase1Adapter {
    if (!hasPhase1(this.adapter)) throw new PreconditionError('PHASE1_FACEBOOK_ONLY'); // execute() refused it already
    return this.adapter;
  }

  /**
   * The listing an earlier attempt of `jobId` on this account chose or saved (its journaled result), the latest first,
   * or null. Only digit ids, only this account's rows.
   */
  private journaledSaveId(jobId: string): string | null {
    const rows = this.deps.journal.attemptsFor(jobId).filter((r) => r.account_id === this.env.account_id);
    for (const r of [...rows].reverse()) {
      if (!r.result) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.result);
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null) continue;
      for (const k of ['saved_listing_id', 'candidate_listing_id']) {
        const v = (parsed as Record<string, unknown>)[k];
        if (typeof v === 'string' && LISTING_ID.test(v)) return v;
      }
    }
    return null;
  }

  /**
   * D49 Phase 1: save one vehicle listing near the payload city. The precheck first looks for this operation's earlier
   * candidate (a retry after UNKNOWN): saved means done, with no press. Otherwise it picks, read only, a listing that is
   * not this account's own, not one of the dealership's known ids (exclude_listing_ids) and not saved yet. The act presses
   * Save once; verify reads Saved back. The candidate is kept on every UNKNOWN for reconciliation.
   */
  async saveListing(payload: SaveListingPayload): Promise<FinalOutcome> {
    const adapter = this.phase1Adapter();
    const rawExclude = (payload as { exclude_listing_ids?: unknown }).exclude_listing_ids;
    const exclude = Array.isArray(rawExclude) ? rawExclude.filter((x): x is string => typeof x === 'string' && LISTING_ID.test(x)).slice(0, MAX_EXCLUDED_LISTINGS) : [];
    let candidate = '';
    return this.sideEffect({
      definiteFailureIsNotSent: true,
      precheck: async () => {
        if (typeof payload.location !== 'string' || payload.location.trim() === '') throw new PreconditionError('FACEBOOK_SAVE_PAYLOAD_INVALID');
        const earlier = this.journaledSaveId(this.env.job_id);
        if (earlier && (await adapter.listingSaveState(this.ctx, earlier)) === 'saved') return { saved_listing_id: earlier };
        candidate = await adapter.chooseSaveListing(this.ctx, { location: payload.location, exclude: earlier ? [...exclude, earlier] : exclude });
        return null;
      },
      act: (ctx) => adapter.saveListing(ctx, candidate),
      verify: async () => {
        const state = await adapter.listingSaveState(this.ctx, candidate);
        return state === 'saved' ? { ok: true, result: { saved_listing_id: candidate } } : { ok: false, result: { save_state: state } };
      },
      reported: () => ({ candidate_listing_id: candidate }),
    });
  }

  /**
   * D49 Phase 1: join one Facebook group. The precheck reads the membership (a member or a pending request is done, a
   * missing group is NOT_AVAILABLE, all with no press). The act presses Join group once; a questions or rules dialog is
   * closed unanswered (NEEDS_PERSON). Verify reads the page again.
   */
  async joinGroup(payload: JoinGroupPayload): Promise<FinalOutcome> {
    const adapter = this.phase1Adapter();
    let acted: string | null = null;
    let key = '';
    return this.sideEffect({
      definiteFailureIsNotSent: true,
      precheck: async () => {
        const group = parseFacebookGroupUrl(payload.group_url);
        if (!group) throw new PreconditionError('FACEBOOK_GROUP_URL_INVALID');
        key = group.key;
        const state = await adapter.readGroupJoin(this.ctx, key);
        if (state === 'member') return { join_state: 'JOINED', group_key: key };
        if (state === 'requested') return { join_state: 'REQUESTED', group_key: key };
        if (state === 'not_available') return { join_state: 'NOT_AVAILABLE', group_key: key };
        if (state !== 'joinable') throw new PreconditionError('FACEBOOK_JOIN_STATE_UNCLEAR');
        return null;
      },
      act: async (ctx) => {
        acted = await adapter.joinGroup(ctx, key);
      },
      verify: async () => {
        const state = await adapter.readGroupJoin(this.ctx, key);
        if (state === 'member') return { ok: true, result: { join_state: 'JOINED', group_key: key } };
        if (state === 'requested') return { ok: true, result: { join_state: 'REQUESTED', group_key: key } };
        if (state === 'joinable' && acted === 'NEEDS_PERSON') return { ok: true, result: { join_state: 'NEEDS_PERSON', group_key: key } };
        if (state === 'not_available' && acted === 'NOT_AVAILABLE') return { ok: true, result: { join_state: 'NOT_AVAILABLE', group_key: key } };
        return { ok: false, result: { observed_state: state, group_key: key } };
      },
      reported: () => (acted ? { reported_join_state: acted } : {}),
    });
  }

  /** Reconciliation: look, never act. Reports whether the target job's effect exists. */
  async verifyOperation(payload: VerifyOperationPayload): Promise<FinalOutcome> {
    const verified = (result: Record<string, unknown>): FinalOutcome => ({ outcome: 'VERIFIED', result: { target_job_id: payload.target_job_id, ...result } });
    try {
      const readCtx = await this.verifyReadCtx();
      switch (payload.target_kind) {
        case 'CREATE_LISTING': {
          const pkg = (payload.target_payload as CreateListingPayload).listing;
          const found = await this.adapter.findListing(readCtx, pkg);
          if (!found) return verified({ present: false, absence_definitive: await this.absenceDefinitive(payload) });
          const match = listingMatches(found, pkg);
          // A look-alike (same year, make, model and price) is not this vehicle: matches stays false, so the cloud records RECONCILE_INCONCLUSIVE.
          const identified = match.matches && listingIdentified(found, pkg);
          const diffs = match.matches && !identified ? ['not_identified'] : match.diffs;
          return verified({ present: true, matches: identified, diffs, target_result: this.listingResult(found) });
        }
        case 'UPDATE_LISTING': {
          const target = payload.target_payload as UpdateListingPayload;
          const found = await this.adapter.getListing(readCtx, target.external_listing_id);
          if (!found) return verified({ present: false, absence_definitive: false });
          const match = listingMatches(found, target.listing);
          return verified({ present: match.matches, matches: match.matches, absence_definitive: !match.matches && (await this.absenceDefinitive(payload)), diffs: match.diffs, target_result: this.listingResult(found) });
        }
        case 'RETIRE_LISTING': {
          const target = payload.target_payload as RetireListingPayload;
          const found = await this.adapter.getListing(readCtx, target.external_listing_id);
          const done = !found || found.status === 'SOLD';
          return verified({ present: done, matches: done, absence_definitive: !done && (await this.absenceDefinitive(payload)), target_result: { observed_status: found?.status ?? 'GONE' } });
        }
        case 'SEND_REPLY': {
          const target = payload.target_payload as SendReplyPayload;
          const reply = await this.adapter.findReply(readCtx, target.external_thread_id, target.in_reply_to_external_message_id, target.text);
          return verified({ present: Boolean(reply), matches: Boolean(reply), absence_definitive: !reply && (await this.absenceDefinitive(payload)), target_result: reply ?? {} });
        }
        case 'SAVE_LISTING': {
          // The listing the target tried to save is in its journal rows (candidate_listing_id). None means it never chose
          // one here, or crashed first: inconclusive, never definitive. Read only: nothing is pressed.
          const adapter = this.phase1Adapter();
          const id = this.journaledSaveId(payload.target_job_id);
          if (id && (await adapter.listingSaveState(this.ctx, id)) === 'saved') {
            return verified({ present: true, matches: true, target_result: { saved_listing_id: id } });
          }
          return verified({ present: false, absence_definitive: false });
        }
        case 'JOIN_GROUP': {
          const adapter = this.phase1Adapter();
          const group = parseFacebookGroupUrl((payload.target_payload as Partial<JoinGroupPayload> | null)?.group_url);
          if (!group) throw new PreconditionError('FACEBOOK_GROUP_URL_INVALID');
          const state = await adapter.readGroupJoin(this.ctx, group.key);
          if (state === 'member') return verified({ present: true, matches: true, target_result: { join_state: 'JOINED' } });
          if (state === 'requested') return verified({ present: true, matches: true, target_result: { join_state: 'REQUESTED' } });
          return verified({ present: false, absence_definitive: false });
        }
        default:
          return notSent('UNSUPPORTED_JOB');
      }
    } catch (err) {
      return beforeSend(err);
    }
  }
}
