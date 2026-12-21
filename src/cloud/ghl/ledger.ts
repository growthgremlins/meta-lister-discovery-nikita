// The GHL operation ledger (task ghl-2; spec 16 and 17). Every GHL write is one ghl_operations row with a deterministic
// key (17.2), prepared in the same transaction as its cause. The runner (runner.ts) sends it; this module holds the
// row shapes, the timings, and the fenced state changes:
//
// - every transition is one UPDATE ... WHERE ghl_op_id = $1 AND state = $from AND attempt_no = $attempt, so a late
//   answer from an older attempt changes nothing (the stale-attempt fence);
// - PREPARED -> SENT is its own short statement with the lookup fence of spec 6 (claimSend); the HTTP call happens
//   outside any transaction (G1);
// - a SENT row past its lease becomes UNKNOWN (reapExpiredLeases); UNKNOWN is never re-sent, only a read or an
//   operator resolves it (G2);
// - a REJECTED or CANCELLED key can be re-armed (new payload, rearm_count + 1, audited); UNKNOWN and DIVERGED cannot.
//
// Payloads never hold a buyer phone or email: those are {ref: 'ghl_lead_sync', sha256} and the runner fills them in
// when it sends (see 0020_ghl.ts). Nothing here logs or stores a token.
import type { StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { isUniqueViolation } from '../db/db.js';
import { canonicalJson, sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { audit, iso, notFound } from '../services/util.js';
import { openOpAttention, resolveAppointmentAttention, resolveOpAttention } from './attention.js';
import type { LinkRow } from './links.js';

export type OpKind =
  | 'CONTACT_CREATE'
  | 'CONTACT_TAG'
  | 'CONTACT_NOTE'
  | 'OPPORTUNITY_CREATE'
  | 'OPPORTUNITY_STAGE'
  | 'APPOINTMENT_CREATE'
  | 'APPOINTMENT_CANCEL'
  // Issue #363: the one text to the salesperson after a verified booking (after-booking.ts).
  | 'SALESPERSON_NOTIFY';
export type OpState = 'PREPARED' | 'SENT' | 'ACKNOWLEDGED' | 'CONFIRMED' | 'DIVERGED' | 'UNKNOWN' | 'REJECTED' | 'CANCELLED';
/** STAFF (issue #363): a Dreidas staff contact (the salesperson), only for SALESPERSON_NOTIFY; never a lead. */
export type SubjectKind = 'LEAD' | 'SYNTHETIC' | 'STAFF';

export const FINISHED_STATES: readonly OpState[] = ['CONFIRMED', 'REJECTED', 'DIVERGED', 'CANCELLED'];

export interface OpRow {
  ghl_op_id: string;
  tenant_id: string;
  dealership_id: string;
  link_id: string;
  ghl_location_id: string;
  environment: string;
  subject_kind: SubjectKind;
  subject_ref: string;
  lead_id: string | null;
  /** The ghl_appointments row of an APPOINTMENT_* operation (ghl-3). */
  appointment_id: string | null;
  kind: OpKind;
  operation_key: string;
  dedupe_scope: string | null;
  marker: string | null;
  payload: Record<string, unknown>;
  payload_hash: string;
  state: OpState;
  attempt_no: number;
  not_sent_retries: number;
  rearm_count: number;
  priority: number;
  available_at: unknown;
  executor_id: string | null;
  sent_lease_until: unknown;
  http_status: number | null;
  external_id: string | null;
  result: Record<string, unknown> | null;
  failure_reason: string | null;
  next_reconcile_at: unknown;
  reconcile_attempts: number;
  last_reconciled_at: unknown;
  details: Record<string, unknown>;
  created_at: unknown;
  updated_at: unknown;
  finished_at: unknown;
}

/** The ledger's clock settings. Tests shorten them; production uses DEFAULT_TIMING. */
export interface GhlTiming {
  /** sent_lease_until = now() + leaseMs on PREPARED -> SENT (spec 16.2: 90 s). */
  leaseMs: number;
  /** Waits after a provably-not-sent attempt (spec 16.4). */
  notSentBackoffMs: number[];
  /** ghlMaxNotSentRetries: the attempt after this many not-sent retries is REJECTED (GHL_NOT_SENT_EXHAUSTED). */
  maxNotSentRetries: number;
  /** Reconciliation reads of UNKNOWN and ACKNOWLEDGED rows (spec 16.4): +30 s, 2 m, 10 m, 30 m, 2 h, 6 h, daily x7. */
  reconcileDelaysMs: number[];
  /** How long search (E-07) and the duplicate lookup may lag behind a write; an absent read inside it proves nothing. */
  settleMs: number;
  /** How long an operation waits behind another write of its lookup scope (FENCE_WAIT). */
  fenceWaitMs: number;
  /**
   * The waits between the read-backs right after an acknowledged write (ghl-8): a handler with readBackReads n reads at
   * most n times, waiting these in turn (the last repeats), then leaves the outcome to reconciliation. Their sum stays
   * well inside settleMs, so the read-back never outlasts the settle window.
   */
  readBackDelaysMs: number[];
  /** The wait after a reconcile-first read failed (the read is repeated, nothing is sent). */
  readFailDelayMs: number;
  /** The wait after the gateway refused the call (link paused, write mode OFF, no usable token). */
  refusedDelayMs: number;
  /** An UNKNOWN row opens GHL_OP_UNKNOWN after this long, or at once when another lead waits behind it. */
  unknownAttentionAfterMs: number;
  /** How long a picked PREPARED row is hidden from other runners before it is claimed (a soft lease). */
  softLeaseMs: number;
}

const HOUR = 3_600_000;
export const DEFAULT_TIMING: GhlTiming = {
  leaseMs: 90_000,
  notSentBackoffMs: [1000, 5000, 30_000, 120_000, 600_000],
  maxNotSentRetries: 5,
  reconcileDelaysMs: [30_000, 120_000, 600_000, 1_800_000, 2 * HOUR, 6 * HOUR, ...Array<number>(7).fill(24 * HOUR)],
  settleMs: 30_000,
  fenceWaitMs: 1000,
  readBackDelaysMs: [500, 1000, 2000, 4000],
  readFailDelayMs: 5000,
  refusedDelayMs: 30_000,
  unknownAttentionAfterMs: 2 * HOUR,
  softLeaseMs: 30_000,
};

/** The delay before reconciliation read number n (0-based); the last delay repeats. */
export function reconcileDelay(timing: GhlTiming, n: number): number {
  const list = timing.reconcileDelaysMs;
  return list[Math.min(n, list.length - 1)] ?? 24 * HOUR;
}

/** A short marker derived from the operation key (spec 17.2), e.g. ML-K3QZ7A; written into note bodies. */
export function markerFor(operationKey: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const hex = sha256Hex(operationKey);
  let out = '';
  for (let i = 0; i < 6; i += 1) out += alphabet[parseInt(hex.slice(i * 2, i * 2 + 2), 16) % 32];
  return `ML-${out}`;
}

export const payloadHash = (payload: Record<string, unknown>): string => sha256Hex(canonicalJson(payload));

/** The deterministic keys of spec 17.2. */
export const opKey = {
  contact: (subjectRef: string) => `ghl_contact:${subjectRef}`,
  tag: (subjectRef: string, tag: string) => `ghl_tag:${subjectRef}:${tag}`,
  note: (subjectRef: string, noteKind: string, ref: string) => `ghl_note:${subjectRef}:${noteKind}:${ref}`,
  opportunity: (locationId: string, contactId: string, pipelineId: string) => `ghl_opp:${locationId}:${contactId}:${pipelineId}`,
  stage: (oppRowId: string, stageKey: string, causeEventId: string) => `ghl_opp_stage:${oppRowId}:${stageKey}:${causeEventId}`,
  /** Issue #363: one salesperson text per appointment, whatever retries, replays or restarts happen. */
  notify: (appointmentId: string) => `notify:${appointmentId}`,
};

export interface PrepareSpec {
  subjectKind: SubjectKind;
  subjectRef: string;
  kind: OpKind;
  key: string;
  scope?: string | null;
  marker?: string | null;
  payload: Record<string, unknown>;
  priority?: number;
  details?: Record<string, unknown>;
  /** The ghl_appointments row (APPOINTMENT_CREATE and APPOINTMENT_CANCEL need it). */
  appointmentId?: string | null;
  /** Re-arm a REJECTED or CANCELLED row of this key (spec 16.2); UNKNOWN and DIVERGED refuse. */
  rearm?: boolean;
  actor?: { type: string; id: string | null };
}

export class OpRearmRefused extends Error {
  constructor(
    readonly opId: string,
    readonly state: OpState,
  ) {
    super(`operation ${opId} is ${state} and cannot be re-armed; only a read or an operator resolves it`);
  }
}

/**
 * Prepares the operation of this key (or returns the one that exists). Call it inside the transaction of its cause.
 * An existing CONFIRMED, in-flight or PREPARED row is returned as it is.
 */
export async function prepareOp(db: Db, link: LinkRow, spec: PrepareSpec): Promise<OpRow> {
  const leadId = spec.subjectKind === 'LEAD' ? spec.subjectRef : null;
  const inserted = await db.one<OpRow>(
    `INSERT INTO ghl_operations (ghl_op_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind,
                                 subject_ref, lead_id, kind, operation_key, dedupe_scope, marker, payload, payload_hash,
                                 priority, details, appointment_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17::jsonb, $18)
     ON CONFLICT (tenant_id, operation_key) DO NOTHING RETURNING *`,
    [
      newId('gop'),
      link.tenant_id,
      link.dealership_id,
      link.link_id,
      link.ghl_location_id,
      link.environment,
      spec.subjectKind,
      spec.subjectRef,
      leadId,
      spec.kind,
      spec.key,
      spec.scope ?? null,
      spec.marker ?? null,
      JSON.stringify(spec.payload),
      payloadHash(spec.payload),
      spec.priority ?? 1,
      JSON.stringify(spec.details ?? {}),
      spec.appointmentId ?? null,
    ],
  );
  if (inserted) return inserted;
  const existing = await db.one<OpRow>('SELECT * FROM ghl_operations WHERE tenant_id = $1 AND operation_key = $2 FOR UPDATE', [link.tenant_id, spec.key]);
  if (!existing) throw new Error(`operation ${spec.key} vanished`);
  if (existing.link_id !== link.link_id) throw new Error('an operation key is bound to another link');
  if (!spec.rearm || !['REJECTED', 'CANCELLED', 'UNKNOWN', 'DIVERGED'].includes(existing.state)) return existing;
  return rearmOp(db, existing, spec);
}

async function rearmOp(db: Db, op: OpRow, spec: PrepareSpec): Promise<OpRow> {
  if (op.state === 'UNKNOWN' || op.state === 'DIVERGED') throw new OpRearmRefused(op.ghl_op_id, op.state);
  const row = await db.one<OpRow>(
    `UPDATE ghl_operations SET state = 'PREPARED', payload = $3::jsonb, payload_hash = $4, rearm_count = rearm_count + 1,
            not_sent_retries = 0, finished_at = NULL, failure_reason = NULL, http_status = NULL, available_at = now(),
            details = details || $5::jsonb, updated_at = now()
      WHERE ghl_op_id = $1 AND state = $2 RETURNING *`,
    [op.ghl_op_id, op.state, JSON.stringify(spec.payload), payloadHash(spec.payload), JSON.stringify({ ...(spec.details ?? {}), rearmed_from: op.state })],
  );
  if (!row) throw new Error(`operation ${op.ghl_op_id} changed while it was re-armed`);
  await audit(db, {
    tenantId: op.tenant_id,
    actorType: spec.actor?.type ?? 'system',
    actorId: spec.actor?.id ?? null,
    action: 'GHL_OP_REARMED',
    target: op.ghl_op_id,
    data: { kind: op.kind, from: op.state, rearm_count: row.rearm_count },
  });
  return row;
}

/** The fields a transition may set (column names); jsonb columns are merged (result replaced, details merged). */
export interface Transition {
  state: OpState;
  available_at_ms?: number;
  failure_reason?: string | null;
  http_status?: number | null;
  external_id?: string | null;
  result?: Record<string, unknown> | null;
  details?: Record<string, unknown>;
  not_sent_retries_inc?: boolean;
  next_reconcile_in_ms?: number | null;
  reconcile_attempts_inc?: boolean;
  reconciled?: boolean;
}

/**
 * One fenced transition: applies only if the row is still in `from` at the same attempt. Returns the new row, or null
 * when the fence refused (a late or duplicate answer changes nothing).
 */
export async function moveOp(db: Db, op: Pick<OpRow, 'ghl_op_id' | 'state' | 'attempt_no'>, t: Transition): Promise<OpRow | null> {
  const sets = ['state = $4', 'updated_at = now()'];
  const params: unknown[] = [op.ghl_op_id, op.state, op.attempt_no, t.state];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    sets.push(sql.replace('?', `$${params.length}`));
  };
  sets.push(FINISHED_STATES.includes(t.state) ? 'finished_at = COALESCE(finished_at, now())' : 'finished_at = NULL');
  if (t.state !== 'SENT') sets.push('sent_lease_until = NULL');
  if (t.available_at_ms !== undefined) add(`available_at = now() + (? || ' milliseconds')::interval`, String(Math.max(0, Math.round(t.available_at_ms))));
  if (t.failure_reason !== undefined) add('failure_reason = ?', t.failure_reason);
  if (t.http_status !== undefined) add('http_status = ?', t.http_status);
  if (t.external_id !== undefined) add('external_id = COALESCE(?, external_id)', t.external_id);
  if (t.result !== undefined) add('result = ?::jsonb', t.result === null ? null : JSON.stringify(t.result));
  if (t.details !== undefined) add('details = details || ?::jsonb', JSON.stringify(t.details));
  if (t.not_sent_retries_inc) sets.push('not_sent_retries = not_sent_retries + 1');
  if (t.reconcile_attempts_inc) sets.push('reconcile_attempts = reconcile_attempts + 1');
  if (t.reconciled) sets.push('last_reconciled_at = now()');
  if (t.next_reconcile_in_ms !== undefined) {
    if (t.next_reconcile_in_ms === null) sets.push('next_reconcile_at = NULL');
    else add(`next_reconcile_at = now() + (? || ' milliseconds')::interval`, String(Math.max(0, Math.round(t.next_reconcile_in_ms))));
  } else if (!['UNKNOWN', 'ACKNOWLEDGED'].includes(t.state)) {
    sets.push('next_reconcile_at = NULL');
  }
  return (
    (await db.one<OpRow>(`UPDATE ghl_operations SET ${sets.join(', ')} WHERE ghl_op_id = $1 AND state = $2 AND attempt_no = $3 RETURNING *`, params)) ??
    null
  );
}

export type ClaimResult =
  | { ok: true; op: OpRow }
  | { ok: false; blocker: Pick<OpRow, 'ghl_op_id' | 'state' | 'lead_id'> | null; held?: true };

/**
 * The hold check of an APPOINTMENT_CREATE (ghl-3): true while another appointment of the same link and calendar that
 * overlaps this one is BOOKED or UNKNOWN, or is an older BOOKING (the older request wins the slot). `me` is the
 * operation's own appointment row. Only claimSend uses it; bookAppointment checks holds with its own SQL (heldRanges,
 * and the count in its prepare transaction), where any overlapping BOOKING holds the slot.
 */
const HOLD_SQL = `EXISTS (
  SELECT 1 FROM ghl_appointments x
   WHERE x.link_id = me.link_id AND x.calendar_id = me.calendar_id AND x.appointment_id <> me.appointment_id
     AND x.slot_start < me.slot_end AND x.slot_end > me.slot_start
     AND (x.state IN ('BOOKED', 'UNKNOWN')
          OR (x.state = 'BOOKING' AND (x.created_at, x.appointment_id) < (me.created_at, me.appointment_id))))`;

/**
 * PREPARED -> SENT (spec 6 and 16.2): attempt_no + 1, executor_id and the lease, in one statement. Refused while
 * another write of the same lookup scope is SENT, ACKNOWLEDGED or UNKNOWN, or (contact lookup scopes only) was
 * CONFIRMED inside the settle window (the duplicate lookup may not show it yet). The unique index ghl_ops_one_sent_per_scope backs this under races.
 */
export async function claimSend(db: Db, op: Pick<OpRow, 'ghl_op_id' | 'dedupe_scope' | 'ghl_location_id'>, executorId: string, timing: GhlTiming): Promise<ClaimResult> {
  try {
    const row = await db.one<OpRow>(
      `UPDATE ghl_operations SET state = 'SENT', attempt_no = attempt_no + 1, executor_id = $2,
              sent_lease_until = now() + ($4 || ' milliseconds')::interval, updated_at = now()
        WHERE ghl_op_id = $1 AND state = 'PREPARED'
          AND ($3::text IS NULL OR NOT EXISTS (
                SELECT 1 FROM ghl_operations o
                 WHERE o.ghl_location_id = $6 AND o.dedupe_scope = $3 AND o.ghl_op_id <> $1
                   AND (o.state = 'SENT'
                        OR ($3 NOT LIKE 'cal:%'
                            AND (o.state IN ('ACKNOWLEDGED', 'UNKNOWN')
                                 OR ($3 LIKE 'contact:%' AND o.state = 'CONFIRMED'
                                     AND o.updated_at >= now() - ($5 || ' milliseconds')::interval))))))
          AND (kind <> 'APPOINTMENT_CREATE' OR appointment_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM ghl_appointments me WHERE me.appointment_id = ghl_operations.appointment_id AND ${HOLD_SQL}))
        RETURNING *`,
      [op.ghl_op_id, executorId, op.dedupe_scope, String(timing.leaseMs), String(timing.settleMs), op.ghl_location_id],
    );
    if (row) return { ok: true, op: row };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  const blocker = op.dedupe_scope
    ? await db.one<Pick<OpRow, 'ghl_op_id' | 'state' | 'lead_id'>>(
        `SELECT ghl_op_id, state, lead_id FROM ghl_operations
          WHERE ghl_location_id = $1 AND dedupe_scope = $2 AND ghl_op_id <> $3
            AND (state = 'SENT' OR ($2 NOT LIKE 'cal:%' AND (state IN ('ACKNOWLEDGED', 'UNKNOWN') OR ($2 LIKE 'contact:%' AND state = 'CONFIRMED'))))
          ORDER BY (state = 'UNKNOWN') DESC, updated_at DESC LIMIT 1`,
        [op.ghl_location_id, op.dedupe_scope, op.ghl_op_id],
      )
    : undefined;
  if (!blocker) {
    const held = await db.one<{ held: boolean }>(
      `SELECT ${HOLD_SQL} AS held FROM ghl_operations o JOIN ghl_appointments me ON me.appointment_id = o.appointment_id
        WHERE o.ghl_op_id = $1 AND o.state = 'PREPARED' AND o.kind = 'APPOINTMENT_CREATE'`,
      [op.ghl_op_id],
    );
    if (held?.held) return { ok: false, blocker: null, held: true };
  }
  return { ok: false, blocker: blocker ?? null };
}

/** SENT rows past their lease become UNKNOWN (a crash after the send, spec 16.5); returns them. */
export async function reapExpiredLeases(db: Db, timing: GhlTiming): Promise<OpRow[]> {
  return db.query<OpRow>(
    `UPDATE ghl_operations SET state = 'UNKNOWN', failure_reason = 'LEASE_EXPIRED_DURING_SEND', sent_lease_until = NULL,
            next_reconcile_at = now() + ($1 || ' milliseconds')::interval, updated_at = now()
      WHERE state = 'SENT' AND sent_lease_until < now() RETURNING *`,
    [String(reconcileDelay(timing, 0))],
  );
}

// ---- Staff views and the operator's resolution (admin API) ----

export interface OpView {
  ghl_op_id: string;
  link_id: string;
  dealership_id: string;
  kind: OpKind;
  state: OpState;
  subject_kind: SubjectKind;
  lead_id: string | null;
  operation_key: string;
  attempt_no: number;
  not_sent_retries: number;
  rearm_count: number;
  external_id: string | null;
  failure_reason: string | null;
  http_status: number | null;
  next_reconcile_at: string | null;
  reconcile_attempts: number;
  waiting_leads: string[];
  created_at: string;
  updated_at: string;
}

export function opView(r: OpRow): OpView {
  const waiting = r.details?.['waiting_leads'];
  return {
    ghl_op_id: r.ghl_op_id,
    link_id: r.link_id,
    dealership_id: r.dealership_id,
    kind: r.kind,
    state: r.state,
    subject_kind: r.subject_kind,
    lead_id: r.lead_id,
    operation_key: r.operation_key,
    attempt_no: r.attempt_no,
    not_sent_retries: r.not_sent_retries,
    rearm_count: r.rearm_count,
    external_id: r.external_id,
    failure_reason: r.failure_reason,
    http_status: r.http_status,
    next_reconcile_at: r.next_reconcile_at ? iso(r.next_reconcile_at) : null,
    reconcile_attempts: r.reconcile_attempts,
    waiting_leads: Array.isArray(waiting) ? waiting.filter((w): w is string => typeof w === 'string') : [],
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

/** Operations of one link (already authorized by the caller), optionally of one state. */
export async function listOps(db: Db, link: LinkRow, state?: OpState): Promise<OpView[]> {
  const rows = await db.query<OpRow>(
    `SELECT * FROM ghl_operations WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND ($4::text IS NULL OR state = $4)
      ORDER BY created_at, ghl_op_id LIMIT 500`,
    [link.tenant_id, link.dealership_id, link.link_id, state ?? null],
  );
  return rows.map(opView);
}

export type ResolveAction = 'confirm_absent' | 'abandon';

/** The failure reason of a DIVERGED booking a human gave up: a later booking of that slot takes a new key and marker. */
export const ABANDONED_DIVERGED = 'OPERATOR_ABANDONED_DIVERGED';

/**
 * An operator's answer to an UNKNOWN operation (spec 16.2): confirm_absent (the object is not in GHL) puts it back to
 * PREPARED, where the reconcile-first read runs again before any send; abandon cancels it. A DIVERGED booking (ghl-3:
 * our event is in GHL at another calendar, contact or time) may only be abandoned: its appointment is given up, the
 * event stays in GHL for staff to keep, move or remove, and nothing is sent or cancelled. Audited.
 */
export async function resolveUnknownOp(db: Db, staff: StaffPrincipal, link: LinkRow, opId: string, action: ResolveAction, note?: string): Promise<OpView> {
  return db.tx(async (tx) => {
    const op = await tx.one<OpRow>(
      'SELECT * FROM ghl_operations WHERE ghl_op_id = $1 AND tenant_id = $2 AND dealership_id = $3 AND link_id = $4 FOR UPDATE',
      [opId, link.tenant_id, link.dealership_id, link.link_id],
    );
    if (!op) throw notFound();
    const diverged = op.state === 'DIVERGED' && op.kind === 'APPOINTMENT_CREATE';
    if (op.state !== 'UNKNOWN' && !diverged) throw new HttpError(409, 'NOT_UNKNOWN', `the operation is ${op.state}`);
    if (diverged && action === 'confirm_absent') {
      throw new HttpError(409, 'DIVERGED_EVENT_EXISTS', 'our event is in GHL at another calendar, contact or time; abandon the booking (the event stays in GHL)');
    }
    const moved = await moveOp(tx, op, {
      state: action === 'confirm_absent' ? 'PREPARED' : 'CANCELLED',
      failure_reason: action === 'confirm_absent' ? 'OPERATOR_CONFIRMED_ABSENT' : diverged ? ABANDONED_DIVERGED : 'OPERATOR_ABANDONED',
      next_reconcile_in_ms: null,
      available_at_ms: 0,
      details: { resolved_by: staff.userId, resolution: action, ...(diverged ? { abandoned_from: 'DIVERGED' } : {}) },
    });
    if (!moved) throw new HttpError(409, 'CHANGED', 'the operation changed; read it again');
    const scope = { tenantId: op.tenant_id, dealershipId: op.dealership_id, linkId: op.link_id };
    await resolveOpAttention(tx, scope, 'GHL_OP_UNKNOWN', op.ghl_op_id, action, staff.userId);
    if (diverged) await resolveOpAttention(tx, scope, 'GHL_DIVERGED', op.ghl_op_id, action, staff.userId);
    if (op.appointment_id && (op.kind === 'APPOINTMENT_CREATE' || op.kind === 'APPOINTMENT_CANCEL')) {
      // ghl-3: the appointment follows its operation. confirm_absent sends the create once more (after the window read
      // of the reconcile-first step); abandon gives the appointment up (a diverged one too: it is UNKNOWN). A cancel's
      // appointment stays BOOKED either way.
      if (op.kind === 'APPOINTMENT_CREATE') {
        await tx.query(
          action === 'confirm_absent'
            ? `UPDATE ghl_appointments SET state = 'BOOKING', updated_at = now() WHERE appointment_id = $1 AND state = 'UNKNOWN'`
            : `UPDATE ghl_appointments SET state = 'FAILED', failure_code = 'OPERATOR_ABANDONED', updated_at = now()
                WHERE appointment_id = $1 AND state IN ('UNKNOWN', 'BOOKING', 'REQUESTED')`,
          [op.appointment_id],
        );
      }
      await resolveAppointmentAttention(tx, scope, 'GHL_BOOKING_UNKNOWN', op.appointment_id, action, staff.userId);
    }
    await audit(tx, {
      tenantId: op.tenant_id,
      actorType: 'staff',
      actorId: staff.userId,
      action: action === 'confirm_absent' ? 'GHL_OP_CONFIRMED_ABSENT' : 'GHL_OP_ABANDONED',
      target: op.ghl_op_id,
      data: { kind: op.kind, link_id: op.link_id, from: op.state, ...(diverged ? { ghl_event_id: op.external_id } : {}), ...(note ? { note: note.slice(0, 300) } : {}) },
    });
    if (action === 'abandon' && op.lead_id && !op.kind.startsWith('APPOINTMENT_')) {
      await tx.query(
        `UPDATE ghl_lead_sync SET status = 'FAILED', last_error_code = 'OPERATOR_ABANDONED', updated_at = now()
          WHERE lead_id = $1 AND link_id = $2 AND status NOT IN ('SYNCED', 'STAFF_OWNED')`,
        [op.lead_id, op.link_id],
      );
    }
    return opView(moved);
  });
}

/** Opens GHL_OP_UNKNOWN for an operation, listing the leads that wait behind it (spec 6). */
export async function openUnknownAttention(db: Db, op: OpRow, waitingLeads: string[] = []): Promise<void> {
  const prior = op.details?.['waiting_leads'];
  const waiting = [...new Set([...(Array.isArray(prior) ? (prior as string[]) : []), ...waitingLeads])];
  if (waitingLeads.length > 0) {
    await db.query(`UPDATE ghl_operations SET details = details || $2::jsonb WHERE ghl_op_id = $1`, [op.ghl_op_id, JSON.stringify({ waiting_leads: waiting })]);
  }
  await openOpAttention(
    db,
    { tenantId: op.tenant_id, dealershipId: op.dealership_id, linkId: op.link_id },
    'GHL_OP_UNKNOWN',
    op.ghl_op_id,
    op.lead_id,
    `A ${op.kind} write may or may not have reached GHL; reconciliation is reading it.`,
    { kind: op.kind, waiting_leads: waiting },
  );
}
