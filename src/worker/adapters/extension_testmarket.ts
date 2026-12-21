import { z } from 'zod';
import { InboxThreadSchema, type InboxThread, type ListingPackage, type SessionState } from '../../shared/protocol.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError, type ActionKind } from '../extension/bridge.js';
import { ExtensionError } from '../extension/spec.js';
import { createInspectionScope } from '../operator/scopes.js';
import { testmarketAdapter } from './testmarket.js';
import { PreconditionError, SessionLostError, type AdapterContext, type MarketplaceAdapter } from './types.js';

/**
 * TestMarket adapter whose side effects go through the extension bridge (one act, never retried) while verification
 * still reads TestMarket's pages directly. It is not in adapterFor(); it is reachable only through
 * adapterResolver({ testmarketVia: 'extension' }), and nothing wires that resolver up yet (the worker runner still
 * uses adapterFor), so no real platform can reach it and the facebook gate stays closed.
 *
 * Inbox: by default readInbox reads TestMarket's pages (as the direct adapter does). With inboxVia 'extension' the adapter
 * sets readsInboxViaExtension and readInbox asks the extension once ('inbox.read', a READ kind: an inspection scope,
 * never act(), 25 s because the extension answers within 20 s) and never falls back to a page read. The reply maps to
 *   {state:'ok', threads}                    the threads, parsed with InboxThreadSchema (at most 500)
 *   logged_out | challenged | wrong_account  SessionLostError
 *   unavailable                              Error EXTENSION_INBOX_UNAVAILABLE[:reason] (reason only if it is a plain code)
 *   BUSY | NOT_READY                         Error EXTENSION_INBOX_BUSY | EXTENSION_INBOX_NOT_READY (retryable: a read)
 *   INVALID | UNSUPPORTED | junk             PreconditionError (REQUEST_INVALID | UNSUPPORTED | INVALID_REPLY)
 *   any other throw                          Error EXTENSION_INBOX_READ_FAILED
 * Every message is a code only: the executor sends it to the cloud, so no thread id, buyer, message text, zod issue
 * text or original error message is ever put in one.
 *
 * Timing: run() fixes one `deadline` (deadlineMs from the start, before act()), sends `finish_by = deadline - finishMarginMs`
 * in the act body, and polls listing.status until `deadline`. act() adds `not_after` to the envelope (the extension answers
 * STALE, performed:false, and never starts, once it is past). At finish_by the extension aborts the runner's signal and
 * records publish_unconfirmed, so the worker sees UNKNOWN before its own deadline; a runner that ignores its signal can
 * still be running then, which is why that state is UNKNOWN and never retried.
 *
 * Outcome mapping (the executor turns any act() error into "no confirmation" and then verifies by reading the page, so
 * an unverified error ends as UNKNOWN; ActionOutcomeUnknownError is the explicit marker for "may have been sent"):
 *   the op's own terminal state            resolve; the executor verifies by reading the page
 *                                          (create published, update updated, retire retired, reply sent)
 *   another op's terminal state            ActionOutcomeUnknownError ('wrong terminal state'): neither success nor failure
 *   blocked with a reason                  ActionDefiniteFailureError
 *   publish_unconfirmed, blocked w/o reason, deadline, lost bridge, act() unknown   ActionOutcomeUnknownError
 */
export interface ExtensionTestmarketDeps {
  /** Delay between listing.status polls. Default 250 ms. */
  pollIntervalMs?: number;
  /** Give up waiting for a terminal state after this long (then UNKNOWN). Default 30 s. */
  deadlineMs?: number;
  /** The extension must finish this long before deadlineMs (sent as finish_by). Default 2 s. deadlineMs must exceed it. */
  finishMarginMs?: number;
  /** Where readInbox gets its data. Default 'page'; 'extension' is an explicit opt-in. Anything else throws at construction. */
  inboxVia?: 'page' | 'extension';
}

const INBOX_READ_TIMEOUT_MS = 25_000;
const REASON_CODE = /^[a-z0-9_]{1,64}$/;
const InboxOkSchema = z.object({ state: z.literal('ok'), threads: z.array(InboxThreadSchema).max(500) });
const SESSION_REPLY: Record<string, SessionState> = { logged_out: 'LOGGED_OUT', challenged: 'CHALLENGED', wrong_account: 'WRONG_ACCOUNT' };

const TERMINAL = new Set(['published', 'updated', 'retired', 'sent']);
type Expected = 'published' | 'updated' | 'retired' | 'sent';

/** The extension's run-ledger key for one attempt. run() and the settled check must use this one string. */
const attemptIdOf = (job_id: string, attempt_no: number): string => `${job_id}:${attempt_no}`;

export function createExtensionTestmarketAdapter(deps: ExtensionTestmarketDeps = {}): MarketplaceAdapter {
  const pollMs = deps.pollIntervalMs ?? 250;
  const deadlineMs = deps.deadlineMs ?? 30_000;
  const finishMarginMs = deps.finishMarginMs ?? 2000;
  const inboxVia = deps.inboxVia ?? 'page';
  if (!(deadlineMs > finishMarginMs)) throw new Error(`deadlineMs (${deadlineMs}) must exceed finishMarginMs (${finishMarginMs})`);
  if (inboxVia !== 'page' && inboxVia !== 'extension') throw new Error(`unknown inboxVia "${String(inboxVia)}": expected 'page' or 'extension'`);

  async function readInboxViaExtension(ctx: AdapterContext): Promise<InboxThread[]> {
    if (!ctx.extensionRead) throw new PreconditionError('EXTENSION_CONTEXT_MISSING');
    let body: unknown;
    try {
      body = (await ctx.extensionRead.bridge.request(createInspectionScope(), 'inbox.read', {}, INBOX_READ_TIMEOUT_MS)).body;
    } catch (err) {
      if (err instanceof ExtensionError && err.code === 'UNSUPPORTED') throw new PreconditionError('EXTENSION_INBOX_UNSUPPORTED');
      throw new Error('EXTENSION_INBOX_READ_FAILED');
    }
    const b = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as { state?: unknown; error?: unknown; reason?: unknown }) : undefined;
    if (b === undefined) throw new PreconditionError('EXTENSION_INBOX_INVALID_REPLY');
    if (b.error === 'BUSY') throw new Error('EXTENSION_INBOX_BUSY');
    if (b.error === 'NOT_READY') throw new Error('EXTENSION_INBOX_NOT_READY');
    if (b.error === 'INVALID') throw new PreconditionError('EXTENSION_INBOX_REQUEST_INVALID');
    if (b.error === 'UNSUPPORTED') throw new PreconditionError('EXTENSION_INBOX_UNSUPPORTED');
    if (typeof b.state === 'string' && Object.hasOwn(SESSION_REPLY, b.state)) throw new SessionLostError(SESSION_REPLY[b.state]!);
    if (b.state === 'unavailable') {
      throw new Error(typeof b.reason === 'string' && REASON_CODE.test(b.reason) ? `EXTENSION_INBOX_UNAVAILABLE:${b.reason}` : 'EXTENSION_INBOX_UNAVAILABLE');
    }
    const parsed = InboxOkSchema.safeParse(body); // never use parsed.error: zod messages can echo received values
    if (!parsed.success) throw new PreconditionError('EXTENSION_INBOX_INVALID_REPLY');
    return parsed.data.threads;
  }

  async function run(ctx: AdapterContext, kind: ActionKind, expected: Expected, body: Record<string, unknown>): Promise<void> {
    const ext = ctx.extension;
    if (!ext) throw new ActionDefiniteFailureError('EXTENSION_CONTEXT_MISSING', 'no extension bridge or attempt scope; nothing was sent');
    const attemptId = attemptIdOf(ext.scope.job_id, ext.scope.attempt_no);
    // Exactly one send. act() consumes the scope and throws the right class itself; it is never caught and retried here.
    const deadline = Date.now() + deadlineMs; // before act(): the act time counts toward the overall deadline
    await ext.bridge.act(ext.scope, kind, { ...body, attempt_id: attemptId, finish_by: deadline - finishMarginMs });
    const inspection = createInspectionScope();
    for (;;) {
      let state: unknown;
      let reason: unknown;
      try {
        const reply = await ext.bridge.request(inspection, 'listing.status', { attempt_id: attemptId });
        const b = (reply.body ?? {}) as { state?: unknown; reason?: unknown };
        state = b.state;
        reason = b.reason;
      } catch (err) {
        throw new ActionOutcomeUnknownError(`status poll failed after the send: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (state === expected) return;
      if (typeof state === 'string' && TERMINAL.has(state)) throw new ActionOutcomeUnknownError(`wrong terminal state: observed ${state}, expected ${expected}`); // both come from the fixed four-word set
      if (state === 'blocked') {
        if (typeof reason === 'string' && reason !== '') throw new ActionDefiniteFailureError(reason, 'the extension reported the action was blocked');
        throw new ActionOutcomeUnknownError('blocked without a reason');
      }
      if (state === 'publish_unconfirmed') throw new ActionOutcomeUnknownError('publish_unconfirmed');
      if (Date.now() >= deadline) throw new ActionOutcomeUnknownError(`no terminal state within ${deadlineMs} ms`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /** True only if every attempt's ledger entry is `blocked` with a reason (settled, no effect). Reads only; never logs a body. */
  async function attemptsSettledWithoutEffect(ctx: AdapterContext, attempts: ReadonlyArray<{ job_id: string; attempt_no: number }>): Promise<boolean> {
    const read = ctx.extensionRead;
    if (!read) return false;
    for (const a of attempts) {
      try {
        const reply = await read.bridge.request(createInspectionScope(), 'listing.status', { attempt_id: attemptIdOf(a.job_id, a.attempt_no) });
        const body = reply.body as unknown;
        if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
        const b = body as { state?: unknown; reason?: unknown };
        if (b.state !== 'blocked' || typeof b.reason !== 'string' || b.reason === '') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  const adapter: MarketplaceAdapter = {
    platform: 'testmarket',
    absenceIsDefinitive: true,
    requiresExtension: true,
    checkSession: (ctx) => testmarketAdapter.checkSession(ctx),
    findListing: (ctx, ref) => testmarketAdapter.findListing(ctx, ref),
    getListing: (ctx, id) => testmarketAdapter.getListing(ctx, id),
    readInbox: (ctx) => (inboxVia === 'extension' ? readInboxViaExtension(ctx) : testmarketAdapter.readInbox(ctx)),
    findReply: (ctx, t, after, text) => testmarketAdapter.findReply(ctx, t, after, text),
    createListing: (ctx, pkg: ListingPackage) => run(ctx, 'listing.run', 'published', { op: 'create', package: pkg }),
    updateListing: (ctx, id, pkg) => run(ctx, 'listing.run', 'updated', { op: 'update', external_id: id, package: pkg }),
    retireListing: (ctx, id) => run(ctx, 'listing.run', 'retired', { op: 'retire', external_id: id }),
    sendReply: (ctx, threadId, text) => run(ctx, 'reply.send', 'sent', { thread_id: threadId, text }),
    extensionAttemptsSettledWithoutEffect: attemptsSettledWithoutEffect,
  };
  return inboxVia === 'extension' ? { ...adapter, readsInboxViaExtension: true } : adapter;
}
