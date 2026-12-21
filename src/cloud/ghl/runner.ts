// The GHL ledger runner (task ghl-2; spec 16). One loop per cloud process, started by main.ts only when GHL is enabled
// (tests start and stop it, or call tick() directly). Each tick:
//
//   1. reaps SENT rows past their lease into UNKNOWN (a crash after the send; never re-sent);
//   2. runs the sweeps (the provisional ENGAGED trigger, engaged.ts);
//   3. picks due UNKNOWN and ACKNOWLEDGED rows and resolves them by reads only (reconciliation);
//   4. picks due PREPARED rows (FOR UPDATE SKIP LOCKED, at most one per dedupe scope) and, for each: checks the program
//      rules and the platform wall, runs the reconcile-first read, and only when that proves nothing exists sends the
//      write. PREPARED -> SENT is claimed inside the client, after the rate-limit slot and right before the request
//      leaves (claimSend: attempt fencing and the lookup fence). The HTTP call never runs inside a transaction (G1).
//
// Outcomes follow the 16.2 table (applyOutcome). An outcome that may have been applied is UNKNOWN and is only ever
// resolved by a read or an operator (G2); provably-not-sent attempts retry after 1 s, 5 s, 30 s, 2 min and 10 min and
// the attempt after ghlMaxNotSentRetries is REJECTED (GHL_NOT_SENT_EXHAUSTED); a 429 goes back to PREPARED uncounted.
import { randomUUID } from 'node:crypto';
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import { audit } from '../services/util.js';
import { openOpAttention, resolveOpAttention, type AttentionKind } from './attention.js';
import type { CallOutcome } from './client.js';
import { bookingHandlers, runBookingSweep } from './booking-ops.js';
import { notifyHandlers } from './after-booking.js';
import { contactHandlers } from './contacts.js';
import { runEngagedSweep } from './engaged.js';
import { GhlRefusedError, type EndpointId, type RequestInput } from './endpoints.js';
import { assertCallAllowed, callForLink } from './gateway.js';
import { ReadFailed, leadsOf, type HandlerCtx, type OpHandler, type RefusalResult, type VerifyResult } from './handlers.js';
import {
  DEFAULT_TIMING,
  claimSend,
  moveOp,
  openUnknownAttention,
  reapExpiredLeases,
  reconcileDelay,
  type ClaimResult,
  type GhlTiming,
  type OpKind,
  type OpRow,
  type OpState,
  type Transition,
} from './ledger.js';
import type { LinkRow } from './links.js';
import { opportunityHandlers } from './opportunities.js';
import { leadPassesPlatformWall } from './pilot-leads.js';

const HANDLERS: Partial<Record<OpKind, OpHandler>> = { ...contactHandlers, ...opportunityHandlers, ...bookingHandlers, ...notifyHandlers };

/** The kinds whose outcome is the lead's sync outcome (side writes such as tags and notes only open attention items). */
const LEAD_PATH_KINDS: readonly OpKind[] = ['CONTACT_CREATE', 'OPPORTUNITY_CREATE'];

export interface RunnerHooks {
  /** Called after an attempt that was claimed (SENT) returned, before its outcome is recorded. A throw here simulates
   * a runner that died after the send: the row stays SENT until the reaper turns it UNKNOWN. Tests only. */
  afterSend?: (op: OpRow, outcome: CallOutcome) => void | Promise<void>;
}

export interface RunnerOptions {
  tickMs?: number;
  concurrency?: number;
  executorId?: string;
  timing?: Partial<GhlTiming>;
  /** How many rows a tick picks of each kind. */
  batch?: number;
  hooks?: RunnerHooks;
  /** Extra work per tick; defaults to the ENGAGED sweep and the booking sweep (read-backs every 10 minutes). */
  sweeps?: ((cloud: Cloud) => Promise<number>)[];
}

const nowMs = () => Date.now();

export class GhlRunner {
  readonly executorId: string;
  readonly timing: GhlTiming;
  private readonly tickMs: number;
  private readonly concurrency: number;
  private readonly batch: number;
  private readonly hooks: RunnerHooks;
  private readonly sweeps: ((cloud: Cloud) => Promise<number>)[];
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = true;

  constructor(
    private readonly cloud: Cloud,
    options: RunnerOptions = {},
  ) {
    this.executorId = options.executorId ?? `ghl-runner-${randomUUID().slice(0, 8)}`;
    this.timing = { ...DEFAULT_TIMING, ...(options.timing ?? {}) };
    this.tickMs = options.tickMs ?? 1000;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.batch = Math.max(1, options.batch ?? 20);
    this.hooks = options.hooks ?? {};
    this.sweeps = options.sweeps ?? [runEngagedSweep, (c) => runBookingSweep(c, { recheckMs: 10 * 60_000 })];
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = () => {
      if (this.stopped) return;
      this.running = this.tick()
        .catch((err: unknown) => this.log('warn', 'ghl runner tick failed', { error: errorName(err) }))
        .finally(() => {
          this.running = null;
          if (!this.stopped) this.timer = setTimeout(loop, this.tickMs);
        });
    };
    this.timer = setTimeout(loop, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }

  /** One pass; returns how many rows it worked on. */
  async tick(): Promise<number> {
    if (!this.cloud.ghl) return 0;
    const db = this.cloud.db;
    let work = 0;
    for (const op of await reapExpiredLeases(db, this.timing)) {
      work += 1;
      await setLeadStatus(db, op, 'UNKNOWN', 'LEASE_EXPIRED_DURING_SEND');
      await HANDLERS[op.kind]?.onUnknown?.(db, op);
      await audit(db, { tenantId: op.tenant_id, actorType: 'system', actorId: this.executorId, action: 'GHL_OP_UNKNOWN', target: op.ghl_op_id, data: { kind: op.kind, reason: 'LEASE_EXPIRED_DURING_SEND' } });
    }
    for (const sweep of this.sweeps) work += await sweep(this.cloud);
    const reconcile = await this.pickReconcile();
    const ready = await this.pickReady();
    const jobs: (() => Promise<void>)[] = [...reconcile.map((id) => () => this.reconcile(id)), ...ready.map((id) => () => this.processPrepared(id))];
    await pool(jobs, this.concurrency, (err) => this.log('warn', 'ghl operation step failed', { error: errorName(err) }));
    return work + jobs.length;
  }

  /** Works one row now, whatever its due time: PREPARED is processed, UNKNOWN and ACKNOWLEDGED are reconciled by reads.
   * Used by an inline caller (a booking) that waits for its own row. Errors propagate. */
  async runOne(opId: string): Promise<void> {
    const op = await loadOp(this.cloud.db, opId);
    if (!op) return;
    if (op.state === 'PREPARED') await this.processPrepared(opId);
    else if (op.state === 'UNKNOWN' || op.state === 'ACKNOWLEDGED') await this.reconcile(opId);
  }

  // ---- picking ----

  private async pickReady(): Promise<string[]> {
    return this.cloud.db.tx(async (tx) => {
      const rows = await tx.query<{ ghl_op_id: string; ghl_location_id: string; dedupe_scope: string | null }>(
        `SELECT ghl_op_id, ghl_location_id, dedupe_scope FROM ghl_operations
          WHERE state = 'PREPARED' AND available_at <= now()
          ORDER BY priority, available_at, ghl_op_id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [this.batch * 4],
      );
      const scopes = new Set<string>();
      const picked: string[] = [];
      for (const r of rows) {
        if (picked.length >= this.batch) break;
        if (r.dedupe_scope) {
          const key = `${r.ghl_location_id}\u0000${r.dedupe_scope}`;
          if (scopes.has(key)) continue;
          scopes.add(key);
        }
        picked.push(r.ghl_op_id);
      }
      if (picked.length > 0) {
        // A soft lease: other runners skip these rows until they are claimed or rescheduled.
        await tx.query(
          `UPDATE ghl_operations SET available_at = now() + ($1 || ' milliseconds')::interval
            WHERE state = 'PREPARED' AND ghl_op_id IN (${picked.map((_, i) => `$${i + 2}`).join(', ')})`,
          [String(this.timing.softLeaseMs), ...picked],
        );
      }
      return picked;
    });
  }

  private async pickReconcile(): Promise<string[]> {
    return this.cloud.db.tx(async (tx) => {
      const rows = await tx.query<{ ghl_op_id: string }>(
        `SELECT ghl_op_id FROM ghl_operations
          WHERE state IN ('UNKNOWN', 'ACKNOWLEDGED') AND next_reconcile_at IS NOT NULL AND next_reconcile_at <= now()
          ORDER BY next_reconcile_at, ghl_op_id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [this.batch],
      );
      const ids = rows.map((r) => r.ghl_op_id);
      if (ids.length > 0) {
        await tx.query(
          `UPDATE ghl_operations SET next_reconcile_at = now() + ($1 || ' milliseconds')::interval
            WHERE ghl_op_id IN (${ids.map((_, i) => `$${i + 2}`).join(', ')})`,
          [String(this.timing.softLeaseMs), ...ids],
        );
      }
      return ids;
    });
  }

  // ---- PREPARED ----

  private async processPrepared(opId: string): Promise<void> {
    const db = this.cloud.db;
    const op = await loadOp(db, opId);
    if (!op || op.state !== 'PREPARED') return;
    const link = await loadLink(db, op);
    const handler = HANDLERS[op.kind];
    if (!link || !handler) {
      await this.finishBad(op, null, null, 'REJECTED', link ? 'NO_HANDLER' : 'LINK_GONE', 'GHL_OP_REJECTED');
      return;
    }
    const subject = op.subject_kind === 'LEAD' ? 'testmarket' : op.subject_kind === 'STAFF' ? 'staff' : 'synthetic';
    try {
      assertCallAllowed(this.cloud, link, handler.endpoint, { subject });
    } catch (err) {
      if (!(err instanceof GhlRefusedError)) throw err;
      await moveOp(db, op, { state: 'PREPARED', available_at_ms: this.timing.refusedDelayMs, failure_reason: `REFUSED:${err.code}` });
      return;
    }
    // The platform wall (rule 3): only a testmarket lead, or with META_LISTER_GHL_PILOT_LEADS=enabled a listed READY
    // Facebook pilot lead of the same tenant and dealership (pilot-leads.ts), is ever written. Checked before any read.
    if (op.subject_kind === 'LEAD' && !(await leadPassesPlatformWall(this.cloud, db, op))) {
      await this.finishBad(op, link, handler, 'REJECTED', 'PLATFORM_REFUSED', null);
      return;
    }
    const ctx = this.ctx(link, op, 'send');
    let found;
    try {
      found = await handler.find(ctx);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      await moveOp(db, op, { state: 'PREPARED', available_at_ms: this.timing.readFailDelayMs, failure_reason: `READ_FAILED:${err.code}` });
      return;
    }
    if (found.kind === 'FOUND') {
      const info = { ...(found.info ?? {}), confirmed_by: 'reconcile_first_read' };
      if (!found.verifyFirst) {
        await this.confirm(op, link, handler, found.externalId, info, {});
        return;
      }
      // A match from a listing is read back by id first: ACKNOWLEDGED with the id (nothing is sent from here on), then
      // verified; a failed read-back stays ACKNOWLEDGED and reconciliation settles it.
      const ack = await moveOp(db, op, { state: 'ACKNOWLEDGED', external_id: found.externalId, failure_reason: null, result: info, next_reconcile_in_ms: reconcileDelay(this.timing, 0) });
      if (ack) await this.verifyAck(ack, link, handler, true);
      return;
    }
    if (found.kind === 'DEFER') {
      await moveOp(db, op, { state: 'PREPARED', available_at_ms: found.delayMs, failure_reason: found.reason });
      return;
    }
    if (found.kind === 'STOP') {
      await this.finishBad(op, link, handler, found.state, found.reason, found.attention !== undefined ? found.attention : found.state === 'REJECTED' ? 'GHL_OP_REJECTED' : null);
      return;
    }
    const built = await handler.build(ctx);
    if ('refuse' in built) {
      await this.finishBad(op, link, handler, 'REJECTED', built.refuse, 'GHL_OP_REJECTED');
      return;
    }

    let claim: ClaimResult | null = null;
    let sentAtMs = 0;
    let outcome: CallOutcome;
    try {
      outcome = await callForLink(this.cloud, link, built.endpoint, built.input, {
        write: { subject },
        priority: op.priority as 0 | 1 | 2 | 3,
        ...(built.expect ? { expect: built.expect } : {}),
        beforeSend: async () => {
          sentAtMs = nowMs();
          claim = await claimSend(db, op, this.executorId, this.timing);
          return claim.ok;
        },
      });
    } catch (err) {
      const claimed = claim as ClaimResult | null;
      if (claimed?.ok) throw err; // the row stays SENT; the reaper makes it UNKNOWN
      if (!(err instanceof GhlRefusedError)) throw err;
      await moveOp(db, op, { state: 'PREPARED', available_at_ms: this.timing.refusedDelayMs, failure_reason: `REFUSED:${err.code}` });
      return;
    }
    const claimed = claim as ClaimResult | null;
    if (!claimed) {
      // The request never reached the claim: the local limiter said wait (or the request was refused locally).
      const wait = outcome.kind === 'RATE_LIMITED' ? outcome.waitMs : this.timing.readFailDelayMs;
      await moveOp(db, op, { state: 'PREPARED', available_at_ms: Math.max(wait, 50), failure_reason: outcome.kind === 'RATE_LIMITED' ? 'RATE_LIMITED_LOCAL' : `NOT_CLAIMED:${outcome.kind}` });
      return;
    }
    if (!claimed.ok) {
      if (claimed.held) {
        // An appointment hold on an overlapping slot of the same calendar: this booking may not be sent.
        await this.finishBad(op, link, handler, 'REJECTED', 'SLOT_HELD', null);
        return;
      }
      if (!claimed.blocker) return; // another runner took it, or it changed: nothing to do
      await this.fenceWait(op, claimed.blocker);
      return;
    }
    const sent = claimed.op;
    if (this.hooks.afterSend) await this.hooks.afterSend(sent, outcome);
    await this.applyOutcome(sent, link, handler, outcome, sentAtMs);
  }

  private async fenceWait(op: OpRow, blocker: Pick<OpRow, 'ghl_op_id' | 'state' | 'lead_id'>): Promise<void> {
    const db = this.cloud.db;
    await moveOp(db, op, { state: 'PREPARED', available_at_ms: this.timing.fenceWaitMs, failure_reason: `FENCE_WAIT:${blocker.ghl_op_id}` });
    if (op.lead_id) {
      await db.query(
        `UPDATE ghl_lead_sync SET last_error_code = 'FENCE_WAIT', updated_at = now()
          WHERE lead_id = $1 AND link_id = $2 AND status IN ('QUEUED', 'IN_PROGRESS')`,
        [op.lead_id, op.link_id],
      );
    }
    if (blocker.state === 'UNKNOWN') {
      const full = await loadOp(db, blocker.ghl_op_id);
      if (full && full.state === 'UNKNOWN') await openUnknownAttention(db, full, op.lead_id ? [op.lead_id] : []);
    }
  }

  // ---- outcomes (spec 16.2) ----

  private async applyOutcome(sent: OpRow, link: LinkRow, handler: OpHandler, outcome: CallOutcome, sentAtMs: number): Promise<void> {
    const db = this.cloud.db;
    const t = this.timing;
    const base = { details: { last_sent_ms: sentAtMs } };
    switch (outcome.kind) {
      case 'OK': {
        const id = handler.extractId(outcome.body, sent);
        if (!id) {
          await this.toUnknown(sent, { ...base, http_status: outcome.status, failure_reason: 'NO_ID_IN_ANSWER' }, sentAtMs);
          return;
        }
        const ack = await moveOp(db, sent, { ...base, state: 'ACKNOWLEDGED', external_id: id, http_status: outcome.status, failure_reason: null, next_reconcile_in_ms: reconcileDelay(t, 0) });
        if (ack) await this.verifyAck(ack, link, handler, true);
        return;
      }
      case 'NOT_SENT': {
        if (sent.not_sent_retries >= t.maxNotSentRetries) {
          await this.finishBad(sent, link, handler, 'REJECTED', 'NOT_SENT_EXHAUSTED', 'GHL_NOT_SENT_EXHAUSTED', base.details);
          return;
        }
        const wait = t.notSentBackoffMs[Math.min(sent.not_sent_retries, t.notSentBackoffMs.length - 1)] ?? 600_000;
        await moveOp(db, sent, { ...base, state: 'PREPARED', available_at_ms: wait, not_sent_retries_inc: true, failure_reason: `NOT_SENT:${outcome.code}` });
        return;
      }
      case 'RATE_LIMITED':
        // A 429 was not applied and GHL does not count it; not a not-sent retry either.
        await moveOp(db, sent, { ...base, state: 'PREPARED', available_at_ms: Math.max(outcome.waitMs, 50), http_status: outcome.status, failure_reason: 'RATE_LIMITED' });
        return;
      case 'AUTH':
        // GHL refused the token before doing anything; the credential is now INVALID and GHL_AUTH_REQUIRED is open.
        await moveOp(db, sent, { ...base, state: 'PREPARED', available_at_ms: t.refusedDelayMs, http_status: 401, failure_reason: 'AUTH_FAILED' });
        return;
      case 'FORBIDDEN':
        if (handler.onRefusal) return this.refusal(sent, link, handler, outcome, 403, base.details, sentAtMs);
        await this.finishBad(sent, link, handler, 'REJECTED', 'FORBIDDEN', 'GHL_OP_REJECTED', { ...base.details, http_status: 403 });
        return;
      case 'NOT_FOUND':
        if (handler.onRefusal) return this.refusal(sent, link, handler, outcome, 404, base.details, sentAtMs);
        await this.finishBad(sent, link, handler, 'REJECTED', 'NOT_FOUND', 'GHL_CONFIG_DRIFT', { ...base.details, http_status: 404 });
        return;
      case 'REJECTED': {
        const dup = handler.duplicateOf?.(outcome, sent) ?? null;
        if (dup) {
          const ack = await moveOp(db, sent, {
            ...base,
            state: 'ACKNOWLEDGED',
            external_id: dup.externalId ?? null,
            http_status: outcome.status,
            failure_reason: outcome.code ?? 'DUPLICATE',
            result: dup.info,
            next_reconcile_in_ms: reconcileDelay(t, 0),
          });
          if (ack) await this.resolveAck(ack, link, handler);
          return;
        }
        if (handler.onRefusal) return this.refusal(sent, link, handler, outcome, outcome.status, base.details, sentAtMs);
        await this.finishBad(sent, link, handler, 'REJECTED', outcome.code ?? `HTTP_${outcome.status}`, 'GHL_OP_REJECTED', { ...base.details, http_status: outcome.status });
        return;
      }
      case 'AMBIGUOUS':
        await this.toUnknown(sent, { ...base, http_status: outcome.status, failure_reason: outcome.code }, sentAtMs);
        return;
    }
  }

  /**
   * A refused write whose handler reads before deciding (bookings: was the slot taken, or did it land after all?).
   * Spec 13: when such a read fails after its retries, the outcome is UNKNOWN (only later reads resolve it, nothing is
   * sent again); a 403 or 404 still opens its scope or drift attention, since the refusal itself is known.
   */
  private async refusal(
    sent: OpRow,
    link: LinkRow,
    handler: OpHandler,
    outcome: CallOutcome,
    httpStatus: number,
    details: Record<string, unknown>,
    sentAtMs: number,
  ): Promise<void> {
    let r: RefusalResult;
    let readFailed: string | null = null;
    try {
      r = await handler.onRefusal!(this.ctx(link, sent, 'reconcile'), outcome);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      readFailed = err.code;
      r = { kind: 'UNKNOWN' };
    }
    if (r.kind === 'FOUND') {
      const ack = await moveOp(this.cloud.db, sent, { details, state: 'ACKNOWLEDGED', external_id: r.externalId, http_status: httpStatus, failure_reason: null, ...(r.info ? { result: r.info } : {}), next_reconcile_in_ms: reconcileDelay(this.timing, 0) });
      if (ack) await this.verifyAck(ack, link, handler);
      return;
    }
    if (r.kind === 'UNKNOWN') {
      await this.toUnknown(sent, { details: readFailed ? { ...details, refusal_read_failed: readFailed } : details, http_status: httpStatus, failure_reason: `HTTP_${httpStatus}` }, sentAtMs);
      const refusedAttention: AttentionKind | null = outcome.kind === 'FORBIDDEN' ? 'GHL_SCOPE_MISSING' : outcome.kind === 'NOT_FOUND' ? 'GHL_CONFIG_DRIFT' : null;
      if (refusedAttention) {
        await openOpAttention(
          this.cloud.db,
          { tenantId: sent.tenant_id, dealershipId: sent.dealership_id, linkId: sent.link_id },
          refusedAttention,
          sent.ghl_op_id,
          sent.lead_id,
          `A ${sent.kind} write was refused (${httpStatus}) and its outcome is not known yet; reads will resolve it.`,
          { kind: sent.kind, http_status: httpStatus },
          'warning',
        );
      }
      return;
    }
    await this.finishBad(sent, link, handler, r.state, r.reason, r.attention ?? null, { ...details, http_status: httpStatus });
  }

  private async toUnknown(sent: OpRow, t: Omit<Transition, 'state'>, sentAtMs: number): Promise<void> {
    const db = this.cloud.db;
    const moved = await moveOp(db, sent, {
      ...t,
      state: 'UNKNOWN',
      details: { ...(t.details ?? {}), maybe_applied_ms: sentAtMs },
      next_reconcile_in_ms: reconcileDelay(this.timing, 0),
    });
    if (!moved) return;
    await setLeadStatus(db, moved, 'UNKNOWN', moved.failure_reason ?? 'UNKNOWN');
    await audit(db, { tenantId: moved.tenant_id, actorType: 'system', actorId: this.executorId, action: 'GHL_OP_UNKNOWN', target: moved.ghl_op_id, data: { kind: moved.kind, reason: moved.failure_reason } });
    await HANDLERS[moved.kind]?.onUnknown?.(db, moved);
  }

  /** ACKNOWLEDGED: read the object back when we know its id, otherwise find it. */
  private async resolveAck(ack: OpRow, link: LinkRow, handler: OpHandler): Promise<void> {
    if (ack.external_id) {
      await this.verifyAck(ack, link, handler);
      return;
    }
    const ctx = this.ctx(link, ack, 'reconcile');
    let found;
    try {
      found = await handler.find(ctx);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      return; // stays ACKNOWLEDGED; reconciliation reads again
    }
    if (found.kind === 'FOUND') {
      const moved = await moveOp(this.cloud.db, ack, { state: 'ACKNOWLEDGED', external_id: found.externalId, result: { ...(ack.result ?? {}), ...(found.info ?? {}) } });
      if (moved) await this.verifyAck(moved, link, handler);
    } else if (found.kind === 'STOP') {
      await this.finishBad(ack, link, handler, found.state, found.reason, null);
    } else {
      await this.reschedule(ack);
    }
  }

  /**
   * Reads an ACKNOWLEDGED object back by id. Right after the acknowledgement (bounded), a read that fails or does not
   * find the object yet is repeated up to handler.readBackReads times with timing.readBackDelaysMs between them; then
   * (and on every reconciliation read) an open answer stays ACKNOWLEDGED with the next reconciliation scheduled, so the
   * reads back off (spec 16.4) and nothing is sent again.
   */
  private async verifyAck(ack: OpRow, link: LinkRow, handler: OpHandler, bounded = false): Promise<void> {
    const ctx = this.ctx(link, ack, 'reconcile');
    const reads = bounded ? Math.max(1, handler.readBackReads ?? 1) : 1;
    const delays = this.timing.readBackDelaysMs;
    let v: VerifyResult | null = null;
    for (let i = 0; i < reads; i += 1) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, delays[Math.min(i - 1, delays.length - 1)] ?? 1000));
      try {
        v = await handler.verify(ctx, ack.external_id!);
      } catch (err) {
        if (!(err instanceof ReadFailed)) throw err;
        v = null;
      }
      if (v && (v.kind === 'CONFIRMED' || v.kind === 'DIVERGED' || v.kind === 'FAILED')) break;
    }
    if (!v) {
      // Stays ACKNOWLEDGED; reconciliation reads again later. The kind's own rows show the outcome is not proven yet.
      await this.reschedule(ack);
      await handler.onUnknown?.(this.cloud.db, ack);
      return;
    }
    if (v.kind === 'CONFIRMED') {
      await this.confirm(ack, link, handler, ack.external_id!, { ...(ack.result ?? {}), ...(v.info ?? {}) }, {});
    } else if (v.kind === 'DIVERGED') {
      await this.finishBad(ack, link, handler, 'DIVERGED', v.reason, 'GHL_DIVERGED');
    } else if (v.kind === 'FAILED') {
      // Settled as not done (a text GHL reports undelivered): REJECTED; the kind's onStopped opens its own item.
      await this.finishBad(ack, link, handler, 'REJECTED', v.reason, null);
    } else {
      await this.reschedule(ack);
      await handler.onUnknown?.(this.cloud.db, ack);
    }
  }

  private async reschedule(op: OpRow): Promise<void> {
    await moveOp(this.cloud.db, op, {
      state: op.state,
      reconcile_attempts_inc: true,
      reconciled: true,
      next_reconcile_in_ms: reconcileDelay(this.timing, op.reconcile_attempts + 1),
    });
  }

  // ---- UNKNOWN and ACKNOWLEDGED (reads only) ----

  private async reconcile(opId: string): Promise<void> {
    const db = this.cloud.db;
    const op = await loadOp(db, opId);
    if (!op || (op.state !== 'UNKNOWN' && op.state !== 'ACKNOWLEDGED')) return;
    const link = await loadLink(db, op);
    const handler = HANDLERS[op.kind];
    if (!link || !handler) return;
    try {
      assertCallAllowed(this.cloud, link, 'E-08');
    } catch (err) {
      if (!(err instanceof GhlRefusedError)) throw err;
      await moveOp(db, op, { state: op.state, next_reconcile_in_ms: this.timing.refusedDelayMs });
      return;
    }
    if (op.state === 'ACKNOWLEDGED') {
      await this.resolveAck(op, link, handler);
      return;
    }
    const ctx = this.ctx(link, op, 'reconcile');
    let found;
    try {
      found = await handler.find(ctx);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      found = { kind: 'ABSENT' } as const;
    }
    if (found.kind === 'FOUND') {
      await this.confirm(op, link, handler, found.externalId, { ...(found.info ?? {}), confirmed_by: 'reconciliation' }, { reconciled: true });
      return;
    }
    if (found.kind === 'STOP') {
      await this.finishBad(op, link, handler, found.state, found.reason, null);
      return;
    }
    const moved = await moveOp(db, op, {
      state: 'UNKNOWN',
      reconcile_attempts_inc: true,
      reconciled: true,
      next_reconcile_in_ms: reconcileDelay(this.timing, op.reconcile_attempts + 1),
    });
    if (!moved) return;
    const since = typeof op.details?.['maybe_applied_ms'] === 'number' ? (op.details['maybe_applied_ms'] as number) : Date.parse(String(op.updated_at));
    const waiting = Array.isArray(op.details?.['waiting_leads']) && (op.details['waiting_leads'] as unknown[]).length > 0;
    if (waiting || nowMs() - since >= this.timing.unknownAttentionAfterMs) await openUnknownAttention(db, moved);
  }

  // ---- terminal transitions ----

  private async confirm(op: OpRow, link: LinkRow, handler: OpHandler, externalId: string, info: Record<string, unknown>, extra: Partial<Transition>): Promise<void> {
    await this.cloud.db.tx(async (tx) => {
      const moved = await moveOp(tx, op, { ...extra, state: 'CONFIRMED', external_id: externalId, failure_reason: null, result: info });
      if (!moved) return;
      const scope = { tenantId: op.tenant_id, dealershipId: op.dealership_id, linkId: op.link_id };
      if (op.state === 'UNKNOWN') await resolveOpAttention(tx, scope, 'GHL_OP_UNKNOWN', op.ghl_op_id, 'confirmed by a read');
      await handler.onConfirmed(tx, this.ctx(link, moved, 'reconcile'), externalId, info);
    });
  }

  private async finishBad(
    op: OpRow,
    link: LinkRow | null,
    handler: OpHandler | null,
    state: OpState,
    reason: string,
    attention: AttentionKind | null,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await this.cloud.db.tx(async (tx) => {
      const httpStatus = typeof details['http_status'] === 'number' ? (details['http_status'] as number) : undefined;
      const moved = await moveOp(tx, op, { state, failure_reason: reason, details, ...(httpStatus !== undefined ? { http_status: httpStatus } : {}) });
      if (!moved) return;
      const scope = { tenantId: op.tenant_id, dealershipId: op.dealership_id, linkId: op.link_id };
      if (op.state === 'UNKNOWN') await resolveOpAttention(tx, scope, 'GHL_OP_UNKNOWN', op.ghl_op_id, reason);
      if (attention) {
        await openOpAttention(tx, scope, attention, op.ghl_op_id, op.lead_id, `A ${op.kind} write ended ${state} (${reason}).`, { kind: op.kind, reason }, attention === 'GHL_DIVERGED' ? 'critical' : 'warning');
      }
      await audit(tx, { tenantId: op.tenant_id, actorType: 'system', actorId: this.executorId, action: `GHL_OP_${state}`, target: op.ghl_op_id, data: { kind: op.kind, reason } });
      if (state !== 'CANCELLED') await setLeadStatus(tx, moved, 'FAILED', reason);
      if (link && handler?.onStopped) await handler.onStopped(tx, this.ctx(link, moved, 'reconcile'), state, reason);
    });
  }

  // ---- helpers ----

  private ctx(link: LinkRow, op: OpRow, mode: 'send' | 'reconcile'): HandlerCtx {
    const cloud = this.cloud;
    return {
      cloud,
      link,
      op,
      timing: this.timing,
      mode,
      read: async (endpoint: EndpointId, input: RequestInput, expect?: (body: unknown) => boolean) => {
        let out: CallOutcome;
        try {
          out = await callForLink(cloud, link, endpoint, input, { priority: 2, ...(expect ? { expect } : {}) });
        } catch (err) {
          if (err instanceof GhlRefusedError) throw new ReadFailed(err.code);
          throw err;
        }
        if (out.kind === 'OK') return out.body;
        if (out.kind === 'NOT_FOUND') return null;
        throw new ReadFailed(out.kind === 'AMBIGUOUS' || out.kind === 'NOT_SENT' || out.kind === 'REJECTED' ? `${out.kind}:${'code' in out ? (out.code ?? '') : ''}` : out.kind);
      },
    };
  }

  private log(level: 'warn' | 'info', msg: string, fields: Record<string, unknown>): void {
    this.cloud.ghl?.logger?.log(level, msg, { executor: this.executorId, ...fields });
  }
}

async function loadOp(db: Db, opId: string): Promise<OpRow | null> {
  return (await db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [opId])) ?? null;
}

async function loadLink(db: Db, op: OpRow): Promise<LinkRow | null> {
  return (
    (await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1 AND tenant_id = $2 AND dealership_id = $3 AND ghl_location_id = $4', [
      op.link_id,
      op.tenant_id,
      op.dealership_id,
      op.ghl_location_id,
    ])) ?? null
  );
}

/** The lead-path outcome on ghl_lead_sync (never overrides SYNCED or STAFF_OWNED). */
async function setLeadStatus(db: Db, op: OpRow, status: 'UNKNOWN' | 'FAILED', code: string): Promise<void> {
  if (!LEAD_PATH_KINDS.includes(op.kind)) return;
  const leads = leadsOf(op);
  if (leads.length === 0) return;
  await db.query(
    `UPDATE ghl_lead_sync SET status = $2, last_error_code = $3, updated_at = now()
      WHERE link_id = $1 AND status NOT IN ('SYNCED', 'STAFF_OWNED') AND lead_id IN (${leads.map((_, i) => `$${i + 4}`).join(', ')})`,
    [op.link_id, status, code.slice(0, 100), ...leads],
  );
}

async function pool(jobs: (() => Promise<void>)[], concurrency: number, onError: (err: unknown) => void): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      try {
        await job();
      } catch (err) {
        onError(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
}

function errorName(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : 'error';
}
