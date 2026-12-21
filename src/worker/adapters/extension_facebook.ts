import { z } from 'zod';
import { sha256Hex } from '../../shared/crypto.js';
import { FACEBOOK_BASE_URL, InboxThreadSchema, type InboxThread, type ListingPackage, type SessionState } from '../../shared/protocol.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError, type ActionKind } from '../extension/bridge.js';
import { ExtensionError } from '../extension/spec.js';
import { createInspectionScope } from '../operator/scopes.js';
import { facebookAdapter } from './facebook.js';
import {
  DEFAULT_PHASE1_TIMING,
  chooseListingToSave,
  joinFacebookGroup,
  listingSaveState,
  phase1ActError,
  readGroupJoinState,
  saveFacebookListing,
  type Phase1Timing,
} from './facebook_phase1.js';
import {
  AmbiguousListingError,
  PreconditionError,
  SessionLostError,
  type AdapterContext,
  type FoundListing,
  type ListingFields,
  type ListingRef,
  type MarketplaceAdapter,
} from './types.js';

/*
 * Facebook Marketplace through the Dreidas extension (extension contract version 1). UNVERIFIED against the live site:
 * everything below is exercised only against fakes until the supervised owner test. Reachable only through
 * adapterResolver({ facebookVia: 'extension', pilotFacebookAccountId }) or, for the 2-3 account pilot list (pil-4b),
 * pilotListAdapterResolver; every method except checkSession refuses any account that is not a pilot account before it
 * navigates. Absence on Facebook never proves "not published"
 * (absenceIsDefinitive false), so an unconfirmed create ends UNKNOWN and is never retried.
 *
 * The platform first points ctx.page at the right Facebook page, then sends one envelope through the bridge.
 * Errors carry fixed codes only: never an environment value, a cookie, a token, buyer text or a URL query.
 */

/**
 * Exactly one of the two: the one pilot account (META_LISTER_PILOT_FACEBOOK_ACCOUNT), or the pilot list of 1 to 3
 * different accounts (META_LISTER_PILOT_FACEBOOK_ACCOUNTS, task pil-4b). Only these accounts may use the adapter.
 */
export interface PilotAccounts {
  pilotAccountId?: string;
  pilotAccountIds?: readonly string[];
}

/** Most accounts in one worker's pilot list; the cloud's MAX_PILOT_ACCOUNTS is the same (pil-4a). */
export const MAX_PILOT_LIST = 3;

/**
 * The accounts an adapter accepts. Throws when neither or both forms are given, or when the list is empty, longer than
 * MAX_PILOT_LIST, has an empty entry or repeats an account. The messages never carry an id.
 */
export function pilotAccountSet(deps: PilotAccounts): ReadonlySet<string> {
  const { pilotAccountId: one, pilotAccountIds: list } = deps;
  if (list !== undefined) {
    if (one !== undefined) throw new Error('give pilotAccountId or pilotAccountIds, not both');
    const ok = Array.isArray(list) && list.length >= 1 && list.length <= MAX_PILOT_LIST && list.every((id) => typeof id === 'string' && id.trim() !== '');
    if (!ok || new Set(list).size !== list.length) throw new Error(`pilotAccountIds must name 1 to ${MAX_PILOT_LIST} different accounts`);
    return new Set(list);
  }
  if (typeof one !== 'string' || one.trim() === '') throw new Error('pilotAccountId is required');
  return new Set([one]);
}

export interface ExtensionFacebookDeps extends PilotAccounts {
  /** Delay between listing.status polls. Default 500 ms. */
  pollIntervalMs?: number;
  /** Give up waiting for a terminal state after this long (then UNKNOWN). Default 120 s (photo upload included). */
  deadlineMs?: number;
  /** The extension must finish this long before deadlineMs (sent as finish_by). Default 5 s. */
  finishMarginMs?: number;
  /** D49 Phase 1 (task wkr-phase1-saves-groups-operator) page timing; the defaults are DEFAULT_PHASE1_TIMING. */
  phase1Timing?: Partial<Phase1Timing>;
}

export const FACEBOOK_NOT_PILOT_MESSAGE = 'account is not the pilot facebook account';
export const FACEBOOK_UPDATE_RETIRE_MESSAGE = 'facebook update/retire not supported in the pilot';
export const MAX_PHOTOS = 10;
export const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_PHOTO_BYTES = 20 * 1024 * 1024;

const NAV = { waitUntil: 'domcontentloaded', timeout: 30_000 } as const;
const CREATE_URL = `${FACEBOOK_BASE_URL}/marketplace/create/vehicle`;
const SELLING_URL = `${FACEBOOK_BASE_URL}/marketplace/you/selling`;
const INBOX_URL = `${FACEBOOK_BASE_URL}/marketplace/inbox/`;
const itemUrl = (id: string) => `${FACEBOOK_BASE_URL}/marketplace/item/${id}/`;

const INBOX_READ_TIMEOUT_MS = 25_000;
const REASON_CODE = /^[a-z0-9_]{1,64}$/;
const LISTING_ID = /^\d{1,30}$/;
const THREAD_ID = /^fb:\d{1,30}:[0-9A-Za-z._-]{1,100}$/;
const SESSION_REPLY: Record<string, SessionState> = { logged_out: 'LOGGED_OUT', challenged: 'CHALLENGED', wrong_account: 'WRONG_ACCOUNT' };
const InboxOkSchema = z.object({ state: z.literal('ok'), threads: z.array(InboxThreadSchema).max(500) });
const FindOkSchema = z.object({
  state: z.literal('ok'),
  matches: z.array(z.object({ external_listing_id: z.string() }).passthrough()).max(200),
});

/** The extension's run-ledger key for one attempt. */
const attemptIdOf = (job_id: string, attempt_no: number): string => `${job_id}:${attempt_no}`;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function createExtensionFacebookAdapter(deps: ExtensionFacebookDeps): MarketplaceAdapter {
  const pilots = pilotAccountSet(deps);
  const pollMs = deps.pollIntervalMs ?? 500;
  const deadlineMs = deps.deadlineMs ?? 120_000;
  const finishMarginMs = deps.finishMarginMs ?? 5000;
  const phase1Timing: Phase1Timing = { ...DEFAULT_PHASE1_TIMING, ...deps.phase1Timing };
  if (!(deadlineMs > finishMarginMs)) throw new Error(`deadlineMs (${deadlineMs}) must exceed finishMarginMs (${finishMarginMs})`);

  const requirePilot = (ctx: AdapterContext): void => {
    if (!pilots.has(ctx.account.account_id)) throw new PreconditionError(FACEBOOK_NOT_PILOT_MESSAGE);
  };

  async function go(ctx: AdapterContext, url: string): Promise<void> {
    await ctx.page.goto(url, NAV);
  }

  /** Photo bytes, checked locally against their declared hash and the size caps. Any failure is a PreconditionError, raised before the act. */
  async function buildPhotos(ctx: AdapterContext, pkg: ListingPackage): Promise<{ sha256: string; content_type: string; data_b64: string }[]> {
    if (pkg.photos.length < 1 || pkg.photos.length > MAX_PHOTOS) throw new PreconditionError(`FACEBOOK_PHOTO_COUNT: need 1 to ${MAX_PHOTOS} photos`);
    const out: { sha256: string; content_type: string; data_b64: string }[] = [];
    let total = 0;
    for (const ref of pkg.photos) {
      let bytes: Buffer;
      try {
        bytes = await ctx.photoBytes(ref);
      } catch {
        throw new PreconditionError('FACEBOOK_PHOTO_UNAVAILABLE');
      }
      if (bytes.length > MAX_PHOTO_BYTES) throw new PreconditionError('FACEBOOK_PHOTO_TOO_LARGE');
      total += bytes.length;
      if (total > MAX_TOTAL_PHOTO_BYTES) throw new PreconditionError('FACEBOOK_PHOTOS_TOO_LARGE');
      if (sha256Hex(bytes) !== ref.sha256) throw new PreconditionError('FACEBOOK_PHOTO_HASH_MISMATCH');
      out.push({ sha256: ref.sha256, content_type: ref.content_type, data_b64: bytes.toString('base64') });
    }
    return out;
  }

  /**
   * One send, then poll listing.status until the op's own terminal state. Never retried. The extension body carries
   * attempt_id and finish_by; act() adds not_after. Outcomes: see extension_testmarket.ts. Resolves with the new
   * listing's id for 'published' (the executor verifies that exact listing) and with undefined for 'sent'.
   */
  async function run(ctx: AdapterContext, kind: ActionKind, expected: 'published' | 'sent', body: Record<string, unknown>): Promise<string | undefined> {
    const ext = ctx.extension;
    if (!ext) throw new ActionDefiniteFailureError('EXTENSION_CONTEXT_MISSING', 'no extension bridge or attempt scope; nothing was sent');
    const attemptId = attemptIdOf(ext.scope.job_id, ext.scope.attempt_no);
    const deadline = Date.now() + deadlineMs;
    await ext.bridge.act(ext.scope, kind, { ...body, attempt_id: attemptId, finish_by: deadline - finishMarginMs });
    const inspection = createInspectionScope();
    for (;;) {
      let reply: Record<string, unknown>;
      try {
        const r = await ext.bridge.request(inspection, 'listing.status', { attempt_id: attemptId });
        reply = isRecord(r.body) ? r.body : {};
      } catch {
        throw new ActionOutcomeUnknownError('status poll failed after the send');
      }
      const state = reply['state'];
      if (state === expected) {
        if (expected === 'published') {
          const id = reply['external_listing_id'];
          if (typeof id !== 'string' || !LISTING_ID.test(id)) throw new ActionOutcomeUnknownError('published without a valid listing id');
          return id;
        }
        return undefined;
      }
      if (state === 'published' || state === 'sent' || state === 'updated' || state === 'retired') throw new ActionOutcomeUnknownError('wrong terminal state');
      if (state === 'blocked') {
        const reason = reply['reason'];
        if (typeof reason === 'string' && REASON_CODE.test(reason)) throw new ActionDefiniteFailureError(reason, 'the extension reported the action was blocked');
        if (typeof reason === 'string' && reason !== '') throw new ActionDefiniteFailureError('blocked', 'the extension reported the action was blocked');
        throw new ActionOutcomeUnknownError('blocked without a reason');
      }
      if (state === 'publish_unconfirmed') throw new ActionOutcomeUnknownError('publish_unconfirmed');
      if (Date.now() >= deadline) throw new ActionOutcomeUnknownError(`no terminal state within ${deadlineMs} ms`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * One read through the extension: navigate, then ask. Every failure throws a fixed code (EXTENSION_<TAG>_...) and
   * never the underlying error text, which may carry page or environment data. Session states throw SessionLostError.
   * Returns the reply body only when it is a record with no error and a state that is not a session or unavailable one.
   */
  async function inspect(
    ctx: AdapterContext,
    url: string,
    kind: 'listing.find' | 'listing.observe' | 'inbox.read',
    body: Record<string, unknown>,
    tag: 'FIND' | 'OBSERVE' | 'INBOX',
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (!ctx.extensionRead) throw new PreconditionError('EXTENSION_CONTEXT_MISSING');
    try {
      await go(ctx, url);
    } catch {
      throw new Error(`EXTENSION_${tag}_NAVIGATION_FAILED`);
    }
    let reply: unknown;
    try {
      reply = (await ctx.extensionRead.bridge.request(createInspectionScope(), kind, body, timeoutMs)).body;
    } catch (err) {
      if (err instanceof ExtensionError && err.code === 'UNSUPPORTED') throw new PreconditionError(`EXTENSION_${tag}_UNSUPPORTED`);
      throw new Error(`EXTENSION_${tag}_READ_FAILED`);
    }
    if (!isRecord(reply)) throw new PreconditionError(`EXTENSION_${tag}_INVALID_REPLY`);
    const { state, error, reason } = reply;
    if (error === 'BUSY') throw new Error(`EXTENSION_${tag}_BUSY`);
    if (error === 'NOT_READY') throw new Error(`EXTENSION_${tag}_NOT_READY`);
    if (error === 'INVALID') throw new PreconditionError(`EXTENSION_${tag}_REQUEST_INVALID`);
    if (error === 'UNSUPPORTED') throw new PreconditionError(`EXTENSION_${tag}_UNSUPPORTED`);
    if (error !== undefined) throw new PreconditionError(`EXTENSION_${tag}_INVALID_REPLY`);
    if (typeof state === 'string' && Object.hasOwn(SESSION_REPLY, state)) throw new SessionLostError(SESSION_REPLY[state]!);
    if (state === 'unavailable') {
      throw new Error(typeof reason === 'string' && REASON_CODE.test(reason) ? `EXTENSION_${tag}_UNAVAILABLE:${reason}` : `EXTENSION_${tag}_UNAVAILABLE`);
    }
    return reply;
  }

  async function readThreads(ctx: AdapterContext): Promise<InboxThread[]> {
    const body = await inspect(ctx, INBOX_URL, 'inbox.read', {}, 'INBOX', INBOX_READ_TIMEOUT_MS);
    const parsed = InboxOkSchema.safeParse(body); // never use parsed.error: zod messages can echo received values
    if (!parsed.success) throw new PreconditionError('EXTENSION_INBOX_INVALID_REPLY');
    return parsed.data.threads;
  }

  const OBSERVED_NUMBERS = ['year', 'price_usd', 'mileage'] as const;
  const OBSERVED_STRINGS = ['make', 'model', 'description'] as const;

  /**
   * Fails closed. The create precheck takes null as "not published yet, go ahead", so null comes only from a clean
   * listing.find that shows zero matches. Any failed or unclear read throws (never null), more than one match throws
   * AmbiguousListingError, and a listed item whose page cannot be observed throws: it is not absent.
   */
  async function find(ctx: AdapterContext, ref: ListingRef): Promise<FoundListing | null> {
    if (!ctx.extensionRead) throw new PreconditionError('EXTENSION_CONTEXT_MISSING');
    const { year, make, model, price_usd } = ref;
    if (typeof year !== 'number' || typeof make !== 'string' || typeof model !== 'string' || typeof price_usd !== 'number') {
      throw new PreconditionError('FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE');
    }
    const parsed = FindOkSchema.safeParse(await inspect(ctx, SELLING_URL, 'listing.find', { year, make, model, price_usd }, 'FIND'));
    if (!parsed.success) throw new PreconditionError('EXTENSION_FIND_INVALID_REPLY');
    const matches = parsed.data.matches.map((m) => m.external_listing_id);
    if (matches.length === 0) return null;
    if (matches.length > 1) throw new AmbiguousListingError('more than one active facebook listing matches this vehicle');
    const id = matches[0]!;
    if (!LISTING_ID.test(id)) throw new PreconditionError('EXTENSION_FIND_INVALID_REPLY');
    const seenPage = await inspect(ctx, itemUrl(id), 'listing.observe', { external_listing_id: id }, 'OBSERVE');
    if (seenPage['state'] === 'not_found') throw new Error('EXTENSION_OBSERVE_NOT_FOUND');
    if (seenPage['state'] !== 'ok' || seenPage['external_listing_id'] !== id || !isRecord(seenPage['observed'])) {
      throw new PreconditionError('EXTENSION_OBSERVE_INVALID_REPLY');
    }
    const observed = seenPage['observed'];
    const fields: ListingFields = {
      title: '', year: 0, make: '', model: '', trim: '', mileage: 0, price_usd: 0, vin: '', stock_number: '', description: '', photo_sha256s: [],
    };
    const seen: (keyof ListingFields)[] = [];
    for (const k of OBSERVED_NUMBERS) {
      const v = observed[k];
      if (typeof v === 'number' && Number.isFinite(v)) {
        fields[k] = v;
        seen.push(k);
      }
    }
    for (const k of OBSERVED_STRINGS) {
      const v = observed[k];
      if (typeof v === 'string') {
        fields[k] = v;
        seen.push(k);
      }
    }
    return { external_listing_id: id, external_url: itemUrl(id), status: 'ACTIVE', version: null, fields, observed_fields: seen };
  }

  const adapter: MarketplaceAdapter = {
    platform: 'facebook_marketplace',
    absenceIsDefinitive: false,
    requiresExtension: true,
    readsInboxViaExtension: true,
    readsListingsViaExtension: true,
    checkSession: (ctx) => facebookAdapter.checkSession(ctx),

    async findListing(ctx, ref) {
      requirePilot(ctx);
      return find(ctx, ref);
    },

    async getListing(ctx) {
      requirePilot(ctx);
      throw new PreconditionError(FACEBOOK_UPDATE_RETIRE_MESSAGE);
    },

    async createListing(ctx, pkg) {
      requirePilot(ctx);
      const photos = await buildPhotos(ctx, pkg);
      try {
        await go(ctx, CREATE_URL);
      } catch {
        throw new ActionDefiniteFailureError('NAVIGATION_FAILED', 'the create page did not open; nothing was sent');
      }
      const body = {
        op: 'create',
        package: {
          vin: pkg.vin,
          stock_number: pkg.stock_number,
          year: pkg.year,
          make: pkg.make,
          model: pkg.model,
          trim: pkg.trim,
          mileage: pkg.mileage,
          price_usd: pkg.price_usd,
          title: pkg.title,
          description: pkg.description,
          photos,
        },
      };
      const id = await run(ctx, 'listing.run', 'published', body);
      return id === undefined ? undefined : { external_listing_id: id };
    },

    async updateListing(ctx) {
      requirePilot(ctx);
      throw new PreconditionError(FACEBOOK_UPDATE_RETIRE_MESSAGE);
    },

    async retireListing(ctx) {
      requirePilot(ctx);
      throw new PreconditionError(FACEBOOK_UPDATE_RETIRE_MESSAGE);
    },

    async readInbox(ctx) {
      requirePilot(ctx);
      return readThreads(ctx);
    },

    async sendReply(ctx, threadId, text) {
      requirePilot(ctx);
      if (!THREAD_ID.test(threadId)) throw new PreconditionError('FACEBOOK_THREAD_ID_INVALID');
      try {
        await go(ctx, INBOX_URL);
      } catch {
        throw new ActionDefiniteFailureError('NAVIGATION_FAILED', 'the inbox did not open; nothing was sent');
      }
      await run(ctx, 'reply.send', 'sent', { thread_id: threadId, text });
    },

    /**
     * Fails closed. The send precheck takes null as "not sent yet, go ahead", so null comes only from a clean inbox read
     * that shows the thread and the anchor message and no OUT message with this exact text after the anchor. A failed
     * read, an unseen thread or an unseen anchor throws, so a read failure can never cause a duplicate reply.
     */
    async findReply(ctx, threadId, afterMessageId, text) {
      requirePilot(ctx);
      const threads = await readThreads(ctx);
      const thread = threads.find((t) => t.external_thread_id === threadId);
      if (!thread) throw new PreconditionError('FACEBOOK_THREAD_NOT_VISIBLE');
      let start = 0;
      if (afterMessageId !== null && afterMessageId !== undefined) {
        const at = thread.messages.findIndex((m) => m.external_message_id === afterMessageId);
        if (at < 0) throw new PreconditionError('FACEBOOK_REPLY_ANCHOR_NOT_VISIBLE'); // cannot say what came after it
        start = at + 1;
      }
      const hit = thread.messages.slice(start).find((m) => m.direction === 'OUT' && m.body === text);
      return hit ? { external_message_id: hit.external_message_id } : null;
    },

    /** True only if every attempt's ledger entry is `blocked` with a reason (settled, no effect). Reads only. */
    async extensionAttemptsSettledWithoutEffect(ctx, attempts) {
      requirePilot(ctx);
      const read = ctx.extensionRead;
      if (!read) return false;
      for (const a of attempts) {
        try {
          const reply = await read.bridge.request(createInspectionScope(), 'listing.status', { attempt_id: attemptIdOf(a.job_id, a.attempt_no) });
          const b = reply.body as unknown;
          if (!isRecord(b) || b['state'] !== 'blocked' || typeof b['reason'] !== 'string' || b['reason'] === '') return false;
        } catch {
          return false;
        }
      }
      return true;
    },

    // D49 Phase 1 (task wkr-phase1-saves-groups-operator): plain page reads and one allowlisted press in this account's
    // own browser (facebook_phase1.ts), never through the extension bridge. The acts throw ActionDefiniteFailureError
    // only before the press, which the executor's Phase 1 steps report FAILED_NOT_SENT.
    async chooseSaveListing(ctx, opts) {
      requirePilot(ctx);
      return chooseListingToSave(ctx.page, opts, phase1Timing);
    },

    async listingSaveState(ctx, id) {
      requirePilot(ctx);
      return listingSaveState(ctx.page, id, phase1Timing);
    },

    async saveListing(ctx, id) {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('FACEBOOK_NOT_PILOT');
      try {
        await saveFacebookListing(ctx.page, id, { scope: ctx.extension?.scope, timing: phase1Timing });
      } catch (err) {
        throw phase1ActError(err, 'EXTENSION_SAVE');
      }
    },

    async readGroupJoin(ctx, key) {
      requirePilot(ctx);
      return readGroupJoinState(ctx.page, key, phase1Timing);
    },

    async joinGroup(ctx, key) {
      if (!pilots.has(ctx.account.account_id)) throw new ActionDefiniteFailureError('FACEBOOK_NOT_PILOT');
      try {
        return await joinFacebookGroup(ctx.page, key, { scope: ctx.extension?.scope, timing: phase1Timing });
      } catch (err) {
        throw phase1ActError(err, 'EXTENSION_JOIN');
      }
    },
  };
  return adapter;
}
