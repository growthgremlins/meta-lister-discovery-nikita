import { inboxReadProblemWords } from '../dashboard/words.js';
import type { Db, Row } from '../db/db.js';
import { pausedScopeSql } from './controls.js';
import { FACEBOOK_PLATFORM, facebookPostingOnSql } from './facebook-posting.js';
import type { HealthSignal, HealthThresholds } from './health.js';
import { isSessionProblem, OPEN_PLATFORMS } from './jobs.js';
import { iso } from './util.js';

/*
 * Account-level messaging health (#502). The 2026-12-13 incident: one salesperson's inbox reads (SYNC_INBOX) all failed
 * from 06:04Z (a Messenger window open over the inbox) and the dashboard said so only at 18:05Z, through the 12-hour
 * SESSION_CHECK_OVERDUE. Two critical signals now say it within minutes, kept apart from posting health, readiness and
 * SESSION_CHECK_OVERDUE (all unchanged):
 *
 *  - INBOX_READS_FAILING: the account's last N finished reads (VERIFIED, FAILED or UNKNOWN; N = inboxFailedReadsInARow,
 *    default 3, about half an hour of scheduled reads) all FAILED or were UNKNOWN. It clears on the next VERIFIED read.
 *  - INBOX_NOT_READ: no VERIFIED read for longer than inboxReadMaxAgeSeconds (default 45 minutes), counted from the
 *    last verified read, or from when the account started to be read (created, or its Facebook posting switch turned
 *    on) when that is later. A read the cloud asked for less than 15 minutes ago that the box has not finished holds it
 *    back (a box that just came back online is given its next read). Not raised next to INBOX_READS_FAILING: one
 *    problem, one alert.
 *
 * Both are about an account whose inbox should be read, by the rule the review inbox schedule reads it with
 * (reply-drafts.ts scheduleReplyInboxSyncs, D53/D64): READY and not removed, replies in REVIEW or AUTO, a testmarket
 * account or a Facebook account with its posting switch on (claimJob holds a Facebook job otherwise), and neither its
 * dealership nor the platform paused. INBOX_NOT_READ also needs its box ACTIVE and online and its last session report
 * fine: an offline box (DEVICE_OFFLINE) and a signed-out account (ACCOUNT_SIGNED_OUT, ACCOUNT_CHALLENGED) have their own
 * critical signals, and the schedule reads neither. So a turned-off, paused (NEEDS_ATTENTION), not yet signed-in or
 * removed account, one with replies off, or one in a paused dealership never raises either.
 *
 * Everything is read from the jobs ledger on each health read, so it survives restarts and needs no table, loop or
 * memory of its own. Every read is scoped by tenant, like the rest of the health report; signals are grouped by the
 * account's dealership. Read from a job: kind, state, times, failure_reason and result.code, both only when they are
 * codes (^[A-Z0-9_]{1,64}$); never the payload, the rest of the result or anything a buyer wrote.
 */

const INBOX_READ_KIND = 'SYNC_INBOX';
const FINISHED_STATES = ['VERIFIED', 'FAILED', 'UNKNOWN'];
const FAILED_STATES = ['FAILED', 'UNKNOWN'];
const IN_FLIGHT_STATES = ['QUEUED', 'CLAIMED', 'SENDING'];
/** A read asked for this recently that the box has not finished holds INBOX_NOT_READ back. */
export const INBOX_READ_PENDING_GRACE_SECONDS = 15 * 60;
const CODE = /^[A-Z0-9_]{1,64}$/;

export type InboxReadThresholds = Pick<HealthThresholds, 'inboxFailedReadsInARow' | 'inboxReadMaxAgeSeconds' | 'deviceOfflineSeconds' | 'failureWindowSeconds'>;

/** One account's inbox reads, as the ledger has them. */
export interface InboxReadCounts {
  account_id: string;
  /** Reads finished (verified, failed or unknown) in the window. */
  finished: number;
  /** Of those, the failed or unknown ones. */
  failed: number;
  /** Failed or unknown reads since the last verified one, whenever they were. */
  failed_in_a_row: number;
  /** The first of those. */
  failing_since: string | null;
  last_verified_at: string | null;
  /** The oldest read asked for that is not finished yet (queued, claimed or sending). */
  pending_since: string | null;
  /** The latest failed or unknown read, with the codes the box gave (null when not a code). */
  latest_failure: { job_id: string; at: string; code: string | null; reason: string | null } | null;
}

const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
const codeOrNull = (v: unknown): string | null => (typeof v === 'string' && CODE.test(v) ? v : null);
const short = (v: unknown, max: number): string => {
  const text = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const minutes = (seconds: number): string => (seconds >= 7200 ? `${Math.round(seconds / 3600)} h` : `${Math.round(seconds / 60)} min`);
const enc = encodeURIComponent;

/**
 * Per account (of the tenant; every tenant for null), its inbox reads: the counts of the last windowSeconds, the
 * failures since the last verified read, the read still on its way and the latest failure. Accounts with no inbox read
 * at all are not in the map. accountIds narrows it to those accounts.
 */
export async function inboxReadCounts(db: Db, tenant: string | null, windowSeconds: number, accountIds: readonly string[] | null = null): Promise<Map<string, InboxReadCounts>> {
  const ids = accountIds === null ? null : [...accountIds];
  const rows = await db.query(
    `WITH reads AS (
       SELECT j.account_id, j.state, j.created_at, coalesce(j.finished_at, j.updated_at) AS at
       FROM jobs j
       WHERE j.kind = $2 AND ($1::text IS NULL OR j.tenant_id = $1) AND ($4::text[] IS NULL OR j.account_id = ANY($4::text[]))
     ),
     good AS (SELECT account_id, max(at) AS at FROM reads WHERE state = 'VERIFIED' GROUP BY account_id)
     SELECT r.account_id, g.at AS last_verified_at,
            count(*) FILTER (WHERE r.state = ANY($5::text[]) AND r.at > now() - make_interval(secs => $3))::int AS finished,
            count(*) FILTER (WHERE r.state = ANY($6::text[]) AND r.at > now() - make_interval(secs => $3))::int AS failed,
            count(*) FILTER (WHERE r.state = ANY($6::text[]) AND (g.at IS NULL OR r.at > g.at))::int AS failed_in_a_row,
            min(r.at) FILTER (WHERE r.state = ANY($6::text[]) AND (g.at IS NULL OR r.at > g.at)) AS failing_since,
            min(r.created_at) FILTER (WHERE r.state = ANY($7::text[])) AS pending_since
     FROM reads r LEFT JOIN good g ON g.account_id = r.account_id
     GROUP BY r.account_id, g.at`,
    [tenant, INBOX_READ_KIND, windowSeconds, ids, FINISHED_STATES, FAILED_STATES, IN_FLIGHT_STATES],
  );
  const latest = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (j.account_id) j.account_id, j.job_id, j.failure_reason, j.result ->> 'code' AS code, coalesce(j.finished_at, j.updated_at) AS at
         FROM jobs j
         WHERE j.kind = $2 AND j.state = ANY($3::text[]) AND ($1::text IS NULL OR j.tenant_id = $1) AND ($4::text[] IS NULL OR j.account_id = ANY($4::text[]))
         ORDER BY j.account_id, coalesce(j.finished_at, j.updated_at) DESC, j.job_id DESC`,
        [tenant, INBOX_READ_KIND, FAILED_STATES, ids],
      )
    ).map((r) => [r['account_id'] as string, r]),
  );
  const out = new Map<string, InboxReadCounts>();
  for (const r of rows) {
    const accountId = r['account_id'] as string;
    const f = latest.get(accountId);
    out.set(accountId, {
      account_id: accountId,
      finished: Number(r['finished']),
      failed: Number(r['failed']),
      failed_in_a_row: Number(r['failed_in_a_row']),
      failing_since: isoOrNull(r['failing_since']),
      last_verified_at: isoOrNull(r['last_verified_at']),
      pending_since: isoOrNull(r['pending_since']),
      latest_failure: f ? { job_id: f['job_id'] as string, at: iso(f['at']), code: codeOrNull(f['code']), reason: codeOrNull(f['failure_reason']) } : null,
    });
  }
  return out;
}

/** A moment in the dealership's own time zone, with the place: "Dec 13, 12:04 AM (Chicago time)". UTC when unknown. */
export function dealershipTimeText(at: string, timezone: unknown): string {
  const date = new Date(at);
  const format = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
  const zone = typeof timezone === 'string' && timezone !== '' ? timezone : 'UTC';
  try {
    const place = zone === 'UTC' ? 'UTC' : `${(zone.split('/').pop() ?? zone).replace(/_/g, ' ')} time`;
    return `${format(zone)} (${place})`;
  } catch {
    return `${format('UTC')} (UTC)`;
  }
}

/** The accounts whose inbox should be read (see the top of this file), with what the health signals need of them. */
async function watchedAccounts(db: Db, tenant: string | null, th: InboxReadThresholds): Promise<Row[]> {
  return db.query(
    `SELECT a.account_id, a.dealership_id, a.device_id, a.display_name, dl.timezone, now() AS db_now,
            greatest(a.created_at, CASE WHEN fp.enabled THEN fp.changed_at END) AS watched_from,
            coalesce(d.status = 'ACTIVE' AND d.last_seen_at > now() - make_interval(secs => $4), false) AS box_online,
            d.last_heartbeat -> 'accounts' AS hb_accounts
     FROM accounts a
     JOIN dealerships dl ON dl.dealership_id = a.dealership_id AND dl.tenant_id = a.tenant_id
     LEFT JOIN devices d ON d.device_id = a.device_id AND d.tenant_id = a.tenant_id AND d.dealership_id = a.dealership_id
     LEFT JOIN facebook_posting fp ON fp.account_id = a.account_id
     WHERE ($1::text IS NULL OR a.tenant_id = $1)
       AND a.status = 'READY' AND a.removed_at IS NULL AND a.reply_mode IN ('REVIEW', 'AUTO')
       AND (a.platform = ANY($2::text[]) OR (a.platform = $3 AND ${facebookPostingOnSql('a')}))
       AND NOT ${pausedScopeSql('a')}
     ORDER BY a.dealership_id, a.created_at, a.account_id`,
    [tenant, [...OPEN_PLATFORMS], FACEBOOK_PLATFORM, th.deviceOfflineSeconds],
  );
}

function sessionProblem(account: Row): boolean {
  const reports = Array.isArray(account['hb_accounts']) ? (account['hb_accounts'] as Record<string, unknown>[]) : [];
  const report = reports.find((r) => r?.['account_id'] === account['account_id']);
  return isSessionProblem(report?.['session_state']);
}

function signal(fields: Pick<HealthSignal, 'code' | 'reason' | 'since' | 'last_ok_at' | 'account_id' | 'device_id' | 'job_id'>): HealthSignal {
  return { severity: 'critical', source_id: null, operation_id: null, link: `/admin/browsers/${enc(fields.account_id!)}`, ...fields };
}

/**
 * The messaging health signals of every account the tenant may see (every tenant for null), by dealership. Read only:
 * nothing here changes an account, queues a read or retries one.
 */
export async function inboxReadSignals(db: Db, tenant: string | null, th: InboxReadThresholds): Promise<Map<string, HealthSignal[]>> {
  const out = new Map<string, HealthSignal[]>();
  const accounts = await watchedAccounts(db, tenant, th);
  if (accounts.length === 0) return out;
  const counts = await inboxReadCounts(
    db,
    tenant,
    th.failureWindowSeconds,
    accounts.map((a) => a['account_id'] as string),
  );
  for (const a of accounts) {
    const accountId = a['account_id'] as string;
    const name = short(a['display_name'], 60);
    const now = new Date(a['db_now']).getTime();
    const tz = a['timezone'];
    const c = counts.get(accountId);
    const lastOk = c?.last_verified_at ?? null;
    const failure = c?.latest_failure ?? null;
    const recent = c && c.finished > 0 ? ` In the last ${minutes(th.failureWindowSeconds)}, ${c.failed} of ${c.finished} inbox reads failed.` : '';
    const unseen = ' New buyer messages are not seen until a read works.';
    let found: HealthSignal | null = null;

    if (c && c.failed_in_a_row >= th.inboxFailedReadsInARow && c.failing_since) {
      found = signal({
        code: 'INBOX_READS_FAILING',
        reason:
          `${name}'s inbox could not be read ${c.failed_in_a_row} times in a row, since ${dealershipTimeText(c.failing_since, tz)}.` +
          ` Last failure: ${inboxReadProblemWords(failure?.code, failure?.reason)}` +
          (lastOk ? ` Last good read: ${dealershipTimeText(lastOk, tz)}.` : ' No inbox read has worked yet.') +
          recent +
          unseen,
        since: c.failing_since,
        last_ok_at: lastOk,
        account_id: accountId,
        device_id: a['device_id'] as string,
        job_id: failure?.job_id ?? null,
      });
    } else if (a['box_online'] === true && !sessionProblem(a)) {
      const watchedFrom = isoOrNull(a['watched_from']);
      const from = Math.max(lastOk ? Date.parse(lastOk) : Number.NEGATIVE_INFINITY, watchedFrom ? Date.parse(watchedFrom) : Number.NEGATIVE_INFINITY);
      const age = (now - from) / 1000;
      const pendingSince = c?.pending_since ?? null;
      const waitingBriefly = pendingSince !== null && now - Date.parse(pendingSince) < INBOX_READ_PENDING_GRACE_SECONDS * 1000;
      if (Number.isFinite(from) && age > th.inboxReadMaxAgeSeconds && !waitingBriefly) {
        const limit = `(limit ${minutes(th.inboxReadMaxAgeSeconds)})`;
        const failedSince = failure !== null && (lastOk === null || Date.parse(failure.at) > Date.parse(lastOk));
        found = signal({
          code: 'INBOX_NOT_READ',
          reason:
            (lastOk
              ? `${name}'s inbox has not been read since ${dealershipTimeText(lastOk, tz)}, ${minutes((now - Date.parse(lastOk)) / 1000)} ago ${limit}.`
              : `${name}'s inbox has not been read at all in ${minutes(age)} ${limit}.`) +
            (pendingSince ? ` A read has waited for the box since ${dealershipTimeText(pendingSince, tz)}.` : '') +
            (failedSince ? ` Last failure: ${inboxReadProblemWords(failure.code, failure.reason)}` : '') +
            (!pendingSince && !failedSince ? ' Meta Lister has not asked the box for a read since then.' : '') +
            recent +
            unseen,
          since: lastOk ?? watchedFrom,
          last_ok_at: lastOk,
          account_id: accountId,
          device_id: a['device_id'] as string,
          job_id: failedSince ? failure.job_id : null,
        });
      }
    }
    if (found) {
      const dealershipId = a['dealership_id'] as string;
      const list = out.get(dealershipId);
      if (list) list.push(found);
      else out.set(dealershipId, [found]);
    }
  }
  return out;
}
