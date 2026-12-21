import { createHash } from 'node:crypto';
import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { assertTenantAccess, notFound } from './util.js';

/*
 * Reply latency figures (#471, owner decision 2026-12-12 §6), from timestamps the cloud already keeps (no new table):
 * - detection_to_draft: the buyer message seen by the cloud (messages.observed_at) -> the draft row
 *   (reply_drafts.created_at). The draft row is written in the same transaction that stores the message, so this is near
 *   zero unless the draft came later (the account was not ready or not in review yet); the model call itself has no
 *   stored end time today.
 * - awaiting_approval: the draft row -> a person sent or skipped it (decided_at).
 * - approval_to_dispatch: decided_at -> the box's first claim of the SEND_REPLY job (the JOB_CLAIMED audit row).
 * - dispatch_to_confirmed: that first claim -> the job VERIFIED (jobs.finished_at).
 * Each sample belongs to the dealership's local day on which its stage ended. Per account and day: the count, the median
 * and the 90th percentile (linear interpolation). Only replies to a buyer message in a conversation tied to one of our
 * listings (#441); sold follow-ups have no buyer message to start from. Read only.
 */

export const LATENCY_STAGES = ['detection_to_draft', 'awaiting_approval', 'approval_to_dispatch', 'dispatch_to_confirmed'] as const;
export type LatencyStage = (typeof LATENCY_STAGES)[number];

/** What the pages call each stage. */
export const LATENCY_STAGE_WORDS: Readonly<Record<LatencyStage, string>> = {
  detection_to_draft: 'Message seen to draft',
  awaiting_approval: 'Waiting for approval',
  approval_to_dispatch: 'Approval to box pick-up',
  dispatch_to_confirmed: 'Box pick-up to confirmed sent',
};

export interface LatencyFigure {
  count: number;
  median_seconds: number | null;
  p90_seconds: number | null;
}

export type AccountDayLatency = {
  tenant_id: string;
  dealership_id: string;
  account_id: string;
  account_name: string;
  /** The dealership's local day, YYYY-MM-DD. */
  day: string;
} & Record<LatencyStage, LatencyFigure>;

export interface ReplyLatencyReport {
  generated_at: string;
  days: number;
  stages: LatencyStage[];
  rows: AccountDayLatency[];
}

export const DEFAULT_LATENCY_DAYS = 7;
export const MAX_LATENCY_DAYS = 31;

/** The ?days= value: 7 when absent, a whole number from 1 to 31 otherwise (400 INVALID_DAYS). */
export function parseLatencyDays(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_LATENCY_DAYS;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_LATENCY_DAYS) {
    throw new HttpError(400, 'INVALID_DAYS', `days must be a whole number from 1 to ${MAX_LATENCY_DAYS}`);
  }
  return Number(raw);
}

/** The p-quantile (0..1) of the values with linear interpolation between the closest ranks; null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (pos - lower);
}

export function summarizeSeconds(values: readonly number[]): LatencyFigure {
  const round = (v: number | null) => (v === null ? null : Math.round(v));
  return { count: values.length, median_seconds: round(percentile(values, 0.5)), p90_seconds: round(percentile(values, 0.9)) };
}

/** A wait in words: "42 s", "14 min", "2 h 5 min". */
export function waitWords(seconds: number | null): string {
  if (seconds === null) return 'no figure yet';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** The local day (YYYY-MM-DD) of a moment in a time zone; an unknown zone counts as UTC. */
export function localDay(at: Date, timeZone: string): string {
  let format = dayFormats.get(timeZone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      format = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
    }
    dayFormats.set(timeZone, format);
  }
  return format.format(at);
}

interface Sample {
  tenant_id: string;
  dealership_id: string;
  account_id: string;
  account_name: string;
  timezone: string;
  stage: LatencyStage;
  end: Date;
  seconds: number;
}

const DAY_MS = 86_400_000;
const when = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

/** Every stage that ended in [since, until], for one tenant (null = all) and optionally one account. */
async function latencySamples(
  db: Db,
  scope: { tenantId: string | null; accountId: string | null; since: Date; until: Date; stages: readonly LatencyStage[] },
): Promise<Sample[]> {
  const drafts = await db.query(
    `SELECT d.tenant_id, d.dealership_id, d.account_id, a.display_name AS account_name, dz.timezone, d.state, d.created_at, d.decided_at,
            d.job_id, m.observed_at AS seen_at, j.state AS job_state, j.finished_at
     FROM reply_drafts d
     JOIN leads l ON l.lead_id = d.lead_id AND l.tenant_id = d.tenant_id AND l.listing_id IS NOT NULL
     JOIN accounts a ON a.account_id = d.account_id AND a.tenant_id = d.tenant_id
     JOIN dealerships dz ON dz.dealership_id = d.dealership_id AND dz.tenant_id = d.tenant_id
     LEFT JOIN messages m ON m.account_id = d.account_id AND m.tenant_id = d.tenant_id AND m.external_message_id = d.in_reply_to_external_message_id
     LEFT JOIN jobs j ON j.job_id = d.job_id AND j.tenant_id = d.tenant_id
     WHERE d.kind = 'REPLY' AND ($1::text IS NULL OR d.tenant_id = $1) AND ($2::text IS NULL OR d.account_id = $2)
       AND d.created_at <= $4 AND coalesce(j.finished_at, d.decided_at, d.created_at) >= $3::timestamptz - interval '1 day'`,
    [scope.tenantId, scope.accountId, scope.since, scope.until],
  );
  const wantsClaims = scope.stages.includes('approval_to_dispatch') || scope.stages.includes('dispatch_to_confirmed');
  const jobIds = drafts.filter((d) => d['state'] === 'SENT' && d['job_id']).map((d) => String(d['job_id']));
  const claims = new Map<string, Date>();
  if (wantsClaims && jobIds.length > 0) {
    for (const c of await db.query(
      `SELECT target, min(at) AS first_at FROM audit_events WHERE action = 'JOB_CLAIMED' AND target = ANY($1::text[]) GROUP BY target`,
      [jobIds],
    )) {
      claims.set(String(c['target']), when(c['first_at'])!);
    }
  }
  const out: Sample[] = [];
  for (const d of drafts) {
    const base = { tenant_id: d['tenant_id'], dealership_id: d['dealership_id'], account_id: d['account_id'], account_name: d['account_name'], timezone: d['timezone'] };
    const add = (stage: LatencyStage, start: Date | null, end: Date | null) => {
      if (!start || !end || !scope.stages.includes(stage)) return;
      if (end < scope.since || end > scope.until) return;
      const seconds = (end.getTime() - start.getTime()) / 1000;
      if (seconds >= 0) out.push({ ...base, stage, end, seconds });
    };
    const created = when(d['created_at']);
    const decided = d['state'] === 'SENT' || d['state'] === 'SKIPPED' ? when(d['decided_at']) : null;
    const claimed = d['state'] === 'SENT' && d['job_id'] ? (claims.get(String(d['job_id'])) ?? null) : null;
    add('detection_to_draft', when(d['seen_at']), created);
    add('awaiting_approval', created, decided);
    add('approval_to_dispatch', decided, claimed);
    add('dispatch_to_confirmed', claimed, d['job_state'] === 'VERIFIED' ? when(d['finished_at']) : null);
  }
  return out;
}

/** The tenant and account a person may read figures for: 404 for anything outside their tenant. */
async function latencyScope(db: Db, staff: StaffPrincipal, opts: { tenantId?: unknown; accountId?: unknown }): Promise<{ tenantId: string | null; accountId: string | null }> {
  const tenantGiven = typeof opts.tenantId === 'string' && opts.tenantId.trim() !== '' ? opts.tenantId.trim() : null;
  const accountId = typeof opts.accountId === 'string' && opts.accountId.trim() !== '' ? opts.accountId.trim() : null;
  let tenantId = tenantGiven;
  if (staff.role !== 'platform_admin') {
    if (tenantGiven && tenantGiven !== staff.tenantId) throw notFound();
    tenantId = staff.tenantId;
  }
  if (accountId) {
    const account: Row | undefined = await db.one('SELECT tenant_id FROM accounts WHERE account_id = $1', [accountId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    assertTenantAccess(staff, account['tenant_id']);
    if (tenantId && account['tenant_id'] !== tenantId) throw notFound('NO_SUCH_ACCOUNT');
  }
  return { tenantId, accountId };
}

/**
 * The figures per account and local day over the last `days` days (7 by default). The Dreidas admin reads any tenant
 * (no tenant: all of them); dealership staff their own tenant only.
 */
export async function replyLatencies(
  cloud: Cloud,
  staff: StaffPrincipal,
  opts: { tenantId?: unknown; accountId?: unknown; days?: number; now?: Date } = {},
): Promise<ReplyLatencyReport> {
  const scope = await latencyScope(cloud.db, staff, opts);
  const now = opts.now ?? new Date();
  const days = opts.days ?? DEFAULT_LATENCY_DAYS;
  const samples = await latencySamples(cloud.db, { ...scope, since: new Date(now.getTime() - days * DAY_MS), until: now, stages: LATENCY_STAGES });
  const groups = new Map<string, { head: Omit<AccountDayLatency, LatencyStage>; values: Record<LatencyStage, number[]> }>();
  for (const s of samples) {
    const day = localDay(s.end, s.timezone);
    const key = `${s.account_id}\u0000${day}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        head: { tenant_id: s.tenant_id, dealership_id: s.dealership_id, account_id: s.account_id, account_name: s.account_name, day },
        values: { detection_to_draft: [], awaiting_approval: [], approval_to_dispatch: [], dispatch_to_confirmed: [] },
      };
      groups.set(key, g);
    }
    g.values[s.stage].push(s.seconds);
  }
  const rows = [...groups.values()].map(({ head, values }) => ({
    ...head,
    detection_to_draft: summarizeSeconds(values.detection_to_draft),
    awaiting_approval: summarizeSeconds(values.awaiting_approval),
    approval_to_dispatch: summarizeSeconds(values.approval_to_dispatch),
    dispatch_to_confirmed: summarizeSeconds(values.dispatch_to_confirmed),
  }));
  rows.sort((a, b) => b.day.localeCompare(a.day) || a.account_name.localeCompare(b.account_name) || a.account_id.localeCompare(b.account_id));
  return { generated_at: now.toISOString(), days, stages: [...LATENCY_STAGES], rows };
}

/**
 * The Replies page's line: draft row -> a person's decision, for the replies decided today (each dealership's own local
 * day), for one account or every account the person sees.
 */
export async function approvalWaitToday(cloud: Cloud, staff: StaffPrincipal, opts: { accountId?: unknown; now?: Date } = {}): Promise<LatencyFigure> {
  const scope = await latencyScope(cloud.db, staff, { accountId: opts.accountId });
  const now = opts.now ?? new Date();
  const samples = await latencySamples(cloud.db, { ...scope, since: new Date(now.getTime() - 2 * DAY_MS), until: now, stages: ['awaiting_approval'] });
  return summarizeSeconds(samples.filter((s) => localDay(s.end, s.timezone) === localDay(now, s.timezone)).map((s) => s.seconds));
}

/** The salespeople a person may choose on the Replies page (not removed), by name. */
export async function latencyAccountChoices(db: Db, staff: StaffPrincipal): Promise<Array<{ account_id: string; display_name: string }>> {
  return (await db.query(
    `SELECT account_id, display_name FROM accounts WHERE ($1::text IS NULL OR tenant_id = $1) AND removed_at IS NULL ORDER BY display_name, account_id`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  )) as Array<{ account_id: string; display_name: string }>;
}

/** The Replies page names a salesperson by this key, never by the account id (the page shows no ids). */
export function salespersonKey(accountId: string): string {
  return `sp_${createHash('sha256').update(accountId).digest('hex').slice(0, 16)}`;
}
