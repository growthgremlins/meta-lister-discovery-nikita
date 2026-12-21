import { randomBytes } from 'node:crypto';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { createTrainingRedactor, type TrainingRedactor } from './training-redaction.js';
import { audit, iso } from './util.js';

/*
 * The reply training export (#471, owner decision 2026-12-12, "Switch Marketplace Messaging to Human Approval" §5 and
 * §6): structured feedback for every reply a person decided, so the assistant can learn from what people changed.
 *
 * - One JSONL row per decided draft (SENT, SKIPPED, STALE): the AI's suggestion (reply_drafts.text, never overwritten at
 *   approval), the text a person approved (the SEND_REPLY job's payload), edited, intent, reason code, the buyer's
 *   message it answers and the turns before it, the approver's staff id (never a name), when it was decided, the
 *   assistant configuration, prompt and model, how the send ended, and whether the buyer wrote again within 24 hours.
 * - Every text passes training-redaction.ts before it leaves the database; Facebook ids are hashed with a salt made for
 *   this one export. The vehicle's year, make, model, trim and price stay.
 * - One tenant per export (optionally one dealership), the Dreidas platform admin only; it refuses without a tenant and
 *   never reads another tenant's row (every join repeats the tenant).
 * - Only conversations tied to one of our listings (leads.listing_id, #441): an unlinked or personal conversation is
 *   never read.
 * - Built in memory and sent as a download: nothing is written to the cloud's disk. Each export is audited
 *   (REPLY_TRAINING_EXPORTED: who, when, tenant, dealership, row count; never any text).
 * - Retention (owner decision pending): META_LISTER_TRAINING_RETENTION_DAYS, off by default. With a period, the export
 *   never reads a draft decided before it, and a daily sweep drops the text of those drafts (the rows stay, so the counts
 *   do). It does not touch the job ledger or the inbox messages.
 * Read only apart from the audit row; SIMULATED in tests.
 */

export const TRAINING_EXPORT_FORMAT = 'meta-lister.reply-training.v1';
/** The decided states: a person sent it or skipped it, or a newer message made it stale. */
export const TRAINING_EXPORT_STATES = ['SENT', 'SKIPPED', 'STALE'] as const;
/** How many messages before the answered one a row carries. */
export const DEFAULT_TRAINING_TURNS = 6;
/** The most rows one export carries (the oldest first); the audit and the response say when there were more. */
export const MAX_TRAINING_EXPORT_ROWS = 10_000;

export const TRAINING_RETENTION_SETTING = 'META_LISTER_TRAINING_RETENTION_DAYS';
export const MIN_TRAINING_RETENTION_DAYS = 30;
export const MAX_TRAINING_RETENTION_DAYS = 3650;

/** The retention setting: unset, empty or "off" keeps everything (the default until the owner picks a period). */
export function parseTrainingRetention(raw: string | undefined): { days: number | null } | { problem: string } {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'off') return { days: null };
  if (!/^\d+$/.test(value)) return { problem: `${TRAINING_RETENTION_SETTING} must be off or a whole number of days` };
  const days = Number(value);
  if (days < MIN_TRAINING_RETENTION_DAYS || days > MAX_TRAINING_RETENTION_DAYS) {
    return { problem: `${TRAINING_RETENTION_SETTING} must be off or between ${MIN_TRAINING_RETENTION_DAYS} and ${MAX_TRAINING_RETENTION_DAYS} days` };
  }
  return { days };
}

const retention = new WeakMap<Cloud, number>();
/** Set by main.ts from the setting; null (the default) keeps everything. */
export function attachTrainingRetention(cloud: Cloud, days: number | null): void {
  if (days === null) retention.delete(cloud);
  else retention.set(cloud, days);
}
export function trainingRetentionDays(cloud: Cloud): number | null {
  return retention.get(cloud) ?? null;
}

export type SendOutcome = 'VERIFIED' | 'FAILED' | 'UNKNOWN' | 'IN_PROGRESS' | 'NOT_SENT';

export interface TrainingTurn {
  from: 'buyer' | 'dealer';
  message: string | null;
  text: string | null;
}

export interface TrainingExportRow {
  format: typeof TRAINING_EXPORT_FORMAT;
  draft_id: string;
  tenant_id: string;
  dealership_id: string;
  account_id: string;
  /** The Facebook thread and the answered message, hashed with this export's salt. */
  thread: string | null;
  answers_message: string | null;
  kind: string;
  state: string;
  ai_suggestion: string | null;
  approved_text: string | null;
  edited: boolean;
  intent: string | null;
  reason_code: string | null;
  buyer_message: string | null;
  previous_turns: TrainingTurn[];
  vehicle: { year: number; make: string; model: string; trim: string; price_usd: number };
  /** The staff user id of the person who sent or skipped it; null when no person decided (STALE). */
  approver: string | null;
  decided_at: string | null;
  versions: { config_sha256: string | null; prompt_sha256: string | null; model: string | null };
  send_outcome: SendOutcome;
  buyer_wrote_again_24h: boolean;
}

export interface TrainingExport {
  export_id: string;
  tenant_id: string;
  dealership_id: string | null;
  generated_at: string;
  row_count: number;
  truncated: boolean;
  retention_days: number | null;
  rows: TrainingExportRow[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function sendOutcome(draftState: string, jobState: unknown): SendOutcome {
  if (draftState !== 'SENT' || jobState === null || jobState === undefined) return 'NOT_SENT';
  if (jobState === 'VERIFIED' || jobState === 'FAILED' || jobState === 'UNKNOWN') return jobState;
  if (jobState === 'CANCELLED') return 'NOT_SENT';
  return 'IN_PROGRESS';
}

/**
 * The export for one tenant (and optionally one dealership). The Dreidas platform admin only. Refuses without a tenant
 * (400 TENANT_REQUIRED), an unknown tenant (404) and a dealership of another tenant (404); nothing is audited then.
 */
export async function exportReplyTraining(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { tenantId: unknown; dealershipId?: unknown; now?: Date; turns?: number; limit?: number },
): Promise<TrainingExport> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const tenantId = text(input.tenantId);
  if (!tenantId) throw new HttpError(400, 'TENANT_REQUIRED', 'Choose the dealership group to export.');
  const dealershipId = text(input.dealershipId);
  const db = cloud.db;
  if (!(await db.one('SELECT 1 FROM tenants WHERE tenant_id = $1', [tenantId]))) throw new HttpError(404, 'NO_SUCH_TENANT');
  if (dealershipId && !(await db.one('SELECT 1 FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [dealershipId, tenantId]))) {
    throw new HttpError(404, 'NO_SUCH_DEALERSHIP');
  }
  const now = input.now ?? new Date();
  const retentionDays = trainingRetentionDays(cloud);
  const since = retentionDays === null ? null : new Date(now.getTime() - retentionDays * 86_400_000);
  const limit = Math.max(1, Math.min(input.limit ?? MAX_TRAINING_EXPORT_ROWS, MAX_TRAINING_EXPORT_ROWS));
  const turns = Math.max(0, Math.min(input.turns ?? DEFAULT_TRAINING_TURNS, 50));

  // Every join repeats the tenant: a row of another tenant cannot come in through a foreign key.
  const drafts = await db.query(
    `SELECT d.draft_id, d.kind, d.state, d.text AS suggestion, d.intent, d.reason_code, d.edited, d.decided_by, d.decided_at,
            coalesce(d.decided_at, d.updated_at) AS closed_at, d.config_sha256, d.prompt_sha256, d.tenant_id, d.dealership_id,
            d.account_id, d.external_thread_id, coalesce(d.anchor_external_message_id, d.in_reply_to_external_message_id) AS answered_id,
            l.buyer_handle, a.display_name AS account_name, vs.buyer_name AS sale_buyer_name,
            v.year, v.make, v.model AS vehicle_model, v.trim, v.price_cents,
            j.payload->>'text' AS final_text, j.operation_id,
            m.body AS buyer_message, m.observed_at AS answered_at,
            (SELECT c.settings->>'model' FROM assistant_config_versions c
             WHERE c.content_sha256 = d.config_sha256 AND (c.scope = 'GLOBAL' OR (c.tenant_id = d.tenant_id AND c.dealership_id = d.dealership_id))
             ORDER BY c.created_at DESC LIMIT 1) AS model_name
     FROM reply_drafts d
     JOIN leads l ON l.lead_id = d.lead_id AND l.tenant_id = d.tenant_id AND l.account_id = d.account_id
     JOIN listings li ON li.listing_id = l.listing_id AND li.tenant_id = d.tenant_id
     JOIN vehicles v ON v.vehicle_id = li.vehicle_id AND v.tenant_id = d.tenant_id
     JOIN accounts a ON a.account_id = d.account_id AND a.tenant_id = d.tenant_id
     LEFT JOIN vehicle_sales vs ON vs.sale_id = d.sale_id AND vs.tenant_id = d.tenant_id
     LEFT JOIN jobs j ON j.job_id = d.job_id AND j.tenant_id = d.tenant_id
     LEFT JOIN messages m ON m.account_id = d.account_id AND m.tenant_id = d.tenant_id
                         AND m.external_message_id = coalesce(d.anchor_external_message_id, d.in_reply_to_external_message_id)
     WHERE d.tenant_id = $1 AND ($2::text IS NULL OR d.dealership_id = $2) AND d.state = ANY($3::text[])
       AND l.listing_id IS NOT NULL
       AND ($4::timestamptz IS NULL OR coalesce(d.decided_at, d.updated_at) >= $4)
     ORDER BY coalesce(d.decided_at, d.updated_at), d.draft_id
     LIMIT $5`,
    [tenantId, dealershipId, [...TRAINING_EXPORT_STATES], since, limit + 1],
  );
  const truncated = drafts.length > limit;
  const kept = drafts.slice(0, limit);
  // One pass over jobs and one over the threads' messages for the whole export, never one per row (PGlite runs every
  // query on the cloud's event loop): how each send ended (the newest job of its operation) and the turns.
  const sends = await newestJobStates(db, tenantId, kept);
  const history = await threadHistory(db, tenantId, kept, since);
  const redactor = createTrainingRedactor(randomBytes(32).toString('hex'));
  const rows = kept.map((d) =>
    trainingRow(d, history.get(`${d['account_id']}\u0000${d['external_thread_id']}`) ?? [], sends.get(String(d['operation_id'])) ?? null, turns, redactor),
  );
  const exportId = newId('trx');
  await audit(db, {
    tenantId,
    actorType: 'staff',
    actorId: staff.userId,
    action: 'REPLY_TRAINING_EXPORTED',
    target: tenantId,
    data: { export_id: exportId, dealership_id: dealershipId, row_count: rows.length, truncated, retention_days: retentionDays },
  });
  return { export_id: exportId, tenant_id: tenantId, dealership_id: dealershipId, generated_at: now.toISOString(), row_count: rows.length, truncated, retention_days: retentionDays, rows };
}

/** The state of the newest job of each send operation (a send the reconcile queued again has a newer job). */
async function newestJobStates(db: Db, tenantId: string, drafts: readonly Row[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const operations = [...new Set(drafts.map((d) => d['operation_id']).filter((v): v is string => typeof v === 'string'))];
  if (operations.length === 0) return out;
  const jobs = await db.query(
    `SELECT operation_id, state FROM jobs WHERE tenant_id = $1 AND operation_id = ANY($2::text[]) ORDER BY created_at, job_id`,
    [tenantId, operations],
  );
  for (const j of jobs) out.set(String(j['operation_id']), String(j['state']));
  return out;
}

/** The messages of every thread the drafts belong to, oldest first, within the retention period. */
async function threadHistory(db: Db, tenantId: string, drafts: readonly Row[], since: Date | null): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>();
  if (drafts.length === 0) return out;
  const accounts = [...new Set(drafts.map((d) => String(d['account_id'])))];
  const threads = [...new Set(drafts.map((d) => String(d['external_thread_id'])))];
  const messages = await db.query(
    `SELECT account_id, external_thread_id, external_message_id, direction, body, observed_at FROM messages
     WHERE tenant_id = $1 AND account_id = ANY($2::text[]) AND external_thread_id = ANY($3::text[]) AND ($4::timestamptz IS NULL OR observed_at >= $4)
     ORDER BY observed_at, message_id`,
    [tenantId, accounts, threads, since],
  );
  for (const m of messages) {
    const key = `${m['account_id']}\u0000${m['external_thread_id']}`;
    const list = out.get(key) ?? [];
    list.push(m);
    out.set(key, list);
  }
  return out;
}

const DAY_MS = 86_400_000;

function trainingRow(d: Row, thread: readonly Row[], sendState: string | null, turns: number, r: TrainingRedactor): TrainingExportRow {
  const names = [d['buyer_handle'], d['account_name'], d['sale_buyer_name']];
  const answeredId = d['answered_id'] as string | null;
  const at = thread.findIndex((m) => m['external_message_id'] === answeredId);
  const state = String(d['state']);
  const closed = new Date(d['closed_at']).getTime();
  // The turns before the answered message; without it (outside the retention period), those before the decision.
  const cut = d['answered_at'] ? new Date(d['answered_at']).getTime() : closed;
  const before = (at >= 0 ? thread.slice(0, at) : thread.filter((m) => new Date(m['observed_at']).getTime() < cut)).slice(-turns);
  const buyerAgain = thread.some((m) => {
    if (m['direction'] !== 'IN') return false;
    const at = new Date(m['observed_at']).getTime();
    return at > closed && at <= closed + DAY_MS;
  });
  return {
    format: TRAINING_EXPORT_FORMAT,
    draft_id: d['draft_id'],
    tenant_id: d['tenant_id'],
    dealership_id: d['dealership_id'],
    account_id: d['account_id'],
    thread: r.id(d['external_thread_id']),
    answers_message: r.id(answeredId),
    kind: d['kind'],
    state,
    ai_suggestion: r.text(d['suggestion'], names),
    approved_text: state === 'SENT' ? r.text(d['final_text'], names) : null,
    edited: d['edited'] === true,
    intent: d['intent'] ?? null,
    reason_code: d['reason_code'] ?? null,
    buyer_message: r.text(d['buyer_message'], names),
    previous_turns: turns === 0 ? [] : before.map((m) => ({ from: m['direction'] === 'IN' ? 'buyer' : 'dealer', message: r.id(m['external_message_id']), text: r.text(m['body'], names) })),
    vehicle: { year: Number(d['year']), make: d['make'], model: d['vehicle_model'], trim: d['trim'] ?? '', price_usd: Math.round(Number(d['price_cents']) / 100) },
    approver: state === 'STALE' ? null : (d['decided_by'] ?? null),
    decided_at: d['decided_at'] ? iso(d['decided_at']) : null,
    versions: { config_sha256: d['config_sha256'] ?? null, prompt_sha256: d['prompt_sha256'] ?? null, model: d['model_name'] ?? null },
    send_outcome: sendOutcome(state, sendState),
    buyer_wrote_again_24h: buyerAgain,
  };
}

/** The download: one JSON object per line. */
export function trainingJsonl(exp: TrainingExport): string {
  return exp.rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}

/** A file name with the tenant and the day only (ids are safe characters; anything else is dropped). */
export function trainingFileName(exp: TrainingExport): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '');
  return `reply-training-${safe(exp.tenant_id)}${exp.dealership_id ? `-${safe(exp.dealership_id)}` : ''}-${exp.generated_at.slice(0, 10)}.jsonl`;
}

/** The response headers of the download: never cached, always an attachment. */
export function trainingDownloadHeaders(exp: TrainingExport, body: string): Record<string, string | number> {
  return {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'content-disposition': `attachment; filename="${trainingFileName(exp)}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    'x-export-rows': exp.row_count,
    'x-export-truncated': exp.truncated ? 'yes' : 'no',
  };
}

/**
 * Retention: drops the text of decided drafts (sent, skipped, stale) decided before the period; the rows stay, so the
 * counts do. Waiting drafts are never touched. Returns how many drafts lost their text.
 */
export async function dropExpiredTrainingText(db: Db, days: number, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const rows = await db.query(
    `UPDATE reply_drafts SET text = NULL
     WHERE state = ANY($1::text[]) AND text IS NOT NULL AND coalesce(decided_at, updated_at) < $2
     RETURNING draft_id`,
    [[...TRAINING_EXPORT_STATES], cutoff],
  );
  return rows.length;
}

const SWEEP_EVERY_MS = 24 * 60 * 60_000;

/** The daily retention sweep, started by main.ts only when the setting gives a period. */
export function startTrainingRetentionSweep(cloud: Cloud, days: number, log: (message: string, data?: Record<string, unknown>) => void): { stop(): void } {
  const run = () =>
    dropExpiredTrainingText(cloud.db, days)
      .then((dropped) => {
        if (dropped > 0) log('reply training retention sweep', { dropped, days });
      })
      .catch(() => log('reply training retention sweep failed', { days }));
  void run();
  const timer = setInterval(() => void run(), SWEEP_EVERY_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
