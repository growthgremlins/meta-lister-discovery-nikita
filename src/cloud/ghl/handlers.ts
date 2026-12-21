// The contract between the ledger runner (runner.ts) and the code that knows one kind of GHL write (contacts.ts,
// opportunities.ts). A handler never sends: it reads (find, verify), builds the request, and applies a confirmed result
// to our own tables inside the runner's transaction. The runner owns every state change of the operation.
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import type { AttentionKind } from './attention.js';
import type { CallOutcome } from './client.js';
import type { EndpointId, RequestInput } from './endpoints.js';
import type { GhlTiming, OpRow, OpState } from './ledger.js';
import type { LinkRow } from './links.js';

/** A reconcile-first or reconciliation read failed (not a 404); nothing is decided and the read is repeated later. */
export class ReadFailed extends Error {
  constructor(readonly code: string) {
    super(`a GHL read failed (${code})`);
    this.name = 'ReadFailed';
  }
}

export interface HandlerCtx {
  cloud: Cloud;
  link: LinkRow;
  op: OpRow;
  timing: GhlTiming;
  /** send: the reconcile-first read before a send. reconcile: resolving an UNKNOWN or ACKNOWLEDGED row by reads only. */
  mode: 'send' | 'reconcile';
  /** A GHL read for this link: the 2xx body, or null for a 404. Throws ReadFailed otherwise. Never inside a tx. */
  read(endpoint: EndpointId, input: RequestInput, expect?: (body: unknown) => boolean): Promise<unknown | null>;
}

export type FindResult =
  /**
   * The object exists (ours, or one we may link to); the operation is CONFIRMED without a send. With verifyFirst (a
   * send-mode match from a search that may be stale, such as a window listing), the runner reads it back by id
   * (handler.verify) before it is CONFIRMED; a failed read-back leaves it ACKNOWLEDGED (unknown), never sent again.
   */
  | { kind: 'FOUND'; externalId: string; info?: Record<string, unknown>; verifyFirst?: boolean }
  /** Not found: the runner may send (mode send) or keeps waiting (mode reconcile). */
  | { kind: 'ABSENT' }
  /** Not decidable yet (the search may still lag); try again after delayMs. */
  | { kind: 'DEFER'; reason: string; delayMs: number }
  /** The write must not happen (staff took the object over, or the cause is gone). */
  | { kind: 'STOP'; state: 'CANCELLED' | 'REJECTED'; reason: string; attention?: AttentionKind | null };

export type VerifyResult =
  | { kind: 'CONFIRMED'; info?: Record<string, unknown> }
  | { kind: 'DIVERGED'; reason: string }
  | { kind: 'ABSENT' }
  | { kind: 'RETRY'; reason: string }
  /** The object is there and settled as not done (issue #363: a text GHL reports failed or undelivered): REJECTED. */
  | { kind: 'FAILED'; reason: string };

export interface BuiltWrite {
  endpoint: EndpointId;
  input: RequestInput;
  expect?: (body: unknown) => boolean;
}

export type RejectedOutcome = Extract<CallOutcome, { kind: 'REJECTED' }>;

export interface OpHandler {
  /** The write endpoint this kind sends (checked by the gateway before any read). */
  endpoint: EndpointId;
  find(ctx: HandlerCtx): Promise<FindResult>;
  /** The request to send, built when it is sent (buyer facts are filled in here, never stored in the payload). */
  build(ctx: HandlerCtx): Promise<BuiltWrite | { refuse: string }>;
  extractId(body: unknown, op: OpRow): string | null;
  /** The read-back after a 2xx (or a duplicate answer): is the object there and as we wrote it? */
  verify(ctx: HandlerCtx, externalId: string): Promise<VerifyResult>;
  /**
   * How many times the read-back right after the acknowledgement may read before the outcome is left to reconciliation
   * (timing.readBackDelaysMs between them; ghl-8: E-23 may lag behind E-22). Absent: once.
   */
  readBackReads?: number;
  /** A 400 that names an existing object (a duplicate): ACKNOWLEDGED with that object, then read back or found. */
  duplicateOf?(outcome: RejectedOutcome, op: OpRow): { externalId?: string; info: Record<string, unknown> } | null;
  /** In the runner's transaction, after the operation became CONFIRMED: record the object, prepare what follows. */
  onConfirmed(tx: Db, ctx: HandlerCtx, externalId: string, info: Record<string, unknown>): Promise<void>;
  /** In the runner's transaction, after the operation ended without the object (REJECTED, CANCELLED, DIVERGED). */
  onStopped?(tx: Db, ctx: HandlerCtx, state: OpState, reason: string): Promise<void>;
  /**
   * After a refusal (a 400 that is not a duplicate, a 403 or a 404) of a sent write, outside any transaction: reads that
   * decide what the refusal means (ghl-3: a 400 on a taken slot is SLOT_TAKEN, our own event found means the write
   * landed). Absent: the runner's default (REJECTED, FORBIDDEN or NOT_FOUND with its attention).
   */
  onRefusal?(ctx: HandlerCtx, outcome: CallOutcome): Promise<RefusalResult>;
  /** After the operation became UNKNOWN (outside the runner's transaction): mirror it on the kind's own rows. */
  onUnknown?(db: Db, op: OpRow): Promise<void>;
}

export type RefusalResult =
  | { kind: 'FOUND'; externalId: string; info?: Record<string, unknown> }
  | { kind: 'UNKNOWN' }
  | { kind: 'STOP'; state: 'CANCELLED' | 'REJECTED'; reason: string; attention?: AttentionKind };

/** The leads whose sync status follows this operation: its own lead, and (opportunity creates) every member lead. */
export function leadsOf(op: Pick<OpRow, 'lead_id' | 'details'>): string[] {
  const members = op.details?.['member_leads'];
  const list = Array.isArray(members) ? members.filter((m): m is string => typeof m === 'string') : [];
  return [...new Set([...(op.lead_id ? [op.lead_id] : []), ...list])];
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
