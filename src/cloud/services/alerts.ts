import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { bearerToken, HttpError, isLoopbackHost, readJson, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Logger } from '../../shared/log.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { healthReport, type HealthSignal } from './health.js';
import { authenticateStaff } from './tenancy.js';
import { assertTenantAccess, audit, iso, notFound, parseOr400 } from './util.js';

/*
 * Alert delivery (task obs-2-alert-delivery): tells operators about critical health signals (obs-1, services/health.ts)
 * through one webhook, a JSON POST to an https:// address the operator chose (a chat channel's incoming webhook or an
 * email relay; docs/ops/CLOUD_SETTINGS.md).
 *
 * Every tick (default every minute) it reads the health report and, per critical signal (tenant, dealership, code and
 * subject: the box, account or source it is about):
 *  - "opened" once when the signal appears,
 *  - "reminder" at most every reminderMinutes (default 60) while it stays open,
 *  - "resolved" once when it clears.
 * Warnings are never sent. The memory of what was sent is the alert_state table (migration 0016), so a restart sends
 * no duplicate. A signal that clears before its first notice was delivered is closed without any notice.
 *
 * Delivery: one POST per notice per tick, 10 s timeout, no redirects; any 2xx counts as delivered. A failed POST
 * changes nothing in alert_state, so the next tick tries again; there is no retry within a tick. A failure is logged
 * with the alert id, dealership, signal and HTTP status or error name only, never the address or a response body.
 * Delivery is at least once: a crash between a delivered POST and its database update repeats that notice once.
 * No HTTP call is made inside a database transaction.
 *
 * The payload never carries the health signal's reason text (it can quote account names, box names and status reasons
 * typed or reported elsewhere). It carries a fixed plain sentence per code, the dealership's name and id, times and a
 * dashboard link, nothing else: no secret, token, buyer name, phone, email or message text.
 *
 * Mute: a tenant_admin of the dealership's tenant (or a platform_admin) mutes one dealership for 1 minute to 24 hours,
 * with a reason. While a mute is in force nothing is sent for that dealership; its alerts are still tracked, so the
 * notice that is due goes out after the mute ends. Muting and ending a mute early are audited. Another tenant's
 * dealership answers 404, an operator 403.
 */

/** The webhook POST waits this long for an answer by default. */
export const ALERT_TIMEOUT_MS = 10_000;
export const DEFAULT_REMINDER_MINUTES = 60;
export const MAX_REMINDER_MINUTES = 1440;
export const MAX_MUTE_MINUTES = 1440;

/** The plain sentence sent for each critical code: fixed text, so nothing typed or reported elsewhere is sent along. */
const REASONS: Record<string, string> = {
  DEVICE_OFFLINE: 'A box at this dealership stopped sending heartbeats.',
  WORKER_CRASH_LOOP: 'The worker on a box at this dealership keeps restarting.',
  ACCOUNT_NEEDS_ATTENTION: 'An account at this dealership is paused until the salesperson looks at it.',
  ACCOUNT_SIGNED_OUT: 'An account at this dealership is signed out or signed in to the wrong account.',
  ACCOUNT_CHALLENGED: 'An account at this dealership hit a security check. The salesperson has to answer it.',
  BROWSER_CRASHED: 'The browser for an account at this dealership crashed.',
  SOURCE_FAILED: 'An inventory source of this dealership failed to sync.',
  JOB_UNKNOWN: 'Meta Lister is checking what happened to a job at this dealership.',
  GHL_AUTH: 'The GHL token of this dealership is invalid or needs to be replaced.',
  GHL_OPS_UNKNOWN: 'GHL operations of this dealership have no known outcome.',
  GHL_OPS_DIVERGED: 'GHL differs from what was sent for this dealership.',
  GHL_BOOKING_UNKNOWN: 'A GHL booking of this dealership has no known outcome.',
  GHL_ATTENTION: 'The GHL link of this dealership needs attention.',
  REPLY_BOOKING: 'A Book and send at this dealership has not finished: a visit may be booked with no reply to the buyer yet.',
  INBOX_READS_FAILING: "An account's inbox reads at this dealership failed several times in a row. New buyer messages are not seen until a read works.",
  INBOX_NOT_READ: "An account's inbox at this dealership has not been read for too long. New buyer messages are not seen until a read works.",
};
const GENERIC_REASON = 'A critical health signal is open for this dealership. Open the dashboard to see it.';

const DEVICE_CODES = new Set(['DEVICE_OFFLINE', 'WORKER_CRASH_LOOP']);
const ACCOUNT_CODES = new Set(['ACCOUNT_NEEDS_ATTENTION', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_CHALLENGED', 'BROWSER_CRASHED']);
/** #502: messaging health, one alert per account, linked to that account's browser. */
const INBOX_CODES = new Set(['INBOX_READS_FAILING', 'INBOX_NOT_READ']);

/** What a signal is about: its box, account or source; '' when it is about the dealership as a whole. */
function subjectOf(s: HealthSignal): string {
  if (DEVICE_CODES.has(s.code)) return s.device_id ?? '';
  if (ACCOUNT_CODES.has(s.code) || INBOX_CODES.has(s.code)) return s.account_id ?? '';
  if (s.code === 'SOURCE_FAILED') return s.source_id ?? '';
  return ''; // JOB_UNKNOWN and the GHL codes: one alert per dealership (their job or operation id changes over time)
}

/** The dashboard page for a code, from the stored key only (a resolved signal is no longer in the health report). */
function linkFor(code: string, dealershipId: string, subjectId: string): string {
  const enc = encodeURIComponent;
  if (DEVICE_CODES.has(code)) return '/admin/devices';
  if (ACCOUNT_CODES.has(code)) return '/admin/accounts';
  if (INBOX_CODES.has(code)) return subjectId ? `/admin/browsers/${enc(subjectId)}` : '/admin/browsers';
  if (code === 'SOURCE_FAILED' && subjectId) return `/admin/inventory/sources/${enc(subjectId)}`;
  if (code === 'JOB_UNKNOWN') return '/admin/exceptions';
  if (code.startsWith('GHL_')) return `/admin/ghl/${enc(dealershipId)}`;
  if (code === 'REPLY_BOOKING') return '/admin/replies';
  return '/admin/dealerships';
}

// ---- settings ----

/**
 * Why a webhook address is refused, or null when it is fine: https:// only (plain http to a loopback address only when
 * allowLoopbackHttp, for tests), no user name or password in it. The message never repeats the address.
 */
export function webhookUrlProblem(raw: string, opts: { allowLoopbackHttp?: boolean } = {}): string | null {
  const httpsOnly = 'must hold an https:// address (plain http is refused)';
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return httpsOnly;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && !(opts.allowLoopbackHttp && isLoopbackHost(host))) return httpsOnly;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return httpsOnly;
  if (url.username || url.password) return 'must hold an address without a user name or password';
  return null;
}

/** Reads the webhook address from its file (first line, trimmed). The problem text never contains the address. */
export function readWebhookFile(file: string): { url: string } | { problem: string } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { problem: 'names a file that cannot be read' };
  }
  const url = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
  return url === '' ? { problem: 'names an empty file' } : { url };
}

/** Why a dashboard address is refused, or null: an http(s) address. Only its origin and path prefix are used in links. */
export function dashboardUrlProblem(raw: string): string | null {
  try {
    const url = new URL(raw);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return null;
  } catch {
    /* refused below */
  }
  return 'must be an http(s) address without a user name or password';
}

// ---- delivery ----

export interface AlertDeliveryOptions {
  cloud: Cloud;
  webhookUrl: string;
  /** Minutes between reminders while a signal stays open (1 to 1440, default 60). */
  reminderMinutes?: number;
  /** The dashboard's public address; links in notices start with it. Without it a link is the bare path. */
  dashboardUrl?: string;
  /** How often tick() runs once start() was called (default 60 s; 0 = never, tests call tick()). */
  intervalMs?: number;
  timeoutMs?: number;
  /** Plain http to a loopback address (tests with a local receiver). Never for a real webhook. */
  allowLoopbackHttp?: boolean;
  logger: Logger;
}

export interface AlertTickResult {
  sent: number;
  failed: number;
  /** Notices that were due but held by a mute. */
  muted: number;
}

export interface AlertDelivery {
  /** Starts the timer (no tick at once: the first comes one interval later). */
  start(): void;
  /** One pass: track the signals, send what is due. A tick still running makes this one a no-op. */
  tick(): Promise<AlertTickResult>;
  close(): Promise<void>;
}

type AlertEvent = 'opened' | 'reminder' | 'resolved';

/** The principal the timer reads health with: every tenant, read only. Not a staff user; never written anywhere. */
const SYSTEM_READER: StaffPrincipal = { kind: 'staff', userId: 'system:alerts', tenantId: null, role: 'platform_admin' };

const keyOf = (tenantId: string, dealershipId: string, code: string, subjectId: string) => JSON.stringify([tenantId, dealershipId, code, subjectId]);

export function createAlertDelivery(opts: AlertDeliveryOptions): AlertDelivery {
  const problem = webhookUrlProblem(opts.webhookUrl, { allowLoopbackHttp: opts.allowLoopbackHttp });
  if (problem) throw new Error(`The alert webhook ${problem}.`);
  if (opts.dashboardUrl !== undefined && dashboardUrlProblem(opts.dashboardUrl)) throw new Error(`The alert dashboard address ${dashboardUrlProblem(opts.dashboardUrl)}.`);
  const reminderMinutes = opts.reminderMinutes ?? DEFAULT_REMINDER_MINUTES;
  if (!Number.isInteger(reminderMinutes) || reminderMinutes < 1 || reminderMinutes > MAX_REMINDER_MINUTES) {
    throw new Error(`The alert reminder interval must be a whole number of minutes from 1 to ${MAX_REMINDER_MINUTES}.`);
  }
  const webhookUrl = opts.webhookUrl.trim();
  const timeoutMs = opts.timeoutMs ?? ALERT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? 60_000;
  const { cloud, logger } = opts;
  let running: Promise<AlertTickResult> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const link = (path: string) => (opts.dashboardUrl ? new URL(path, opts.dashboardUrl).toString() : path);

  async function track(): Promise<void> {
    const report = await healthReport(cloud, SYSTEM_READER);
    const current = new Map<string, { tenantId: string; dealershipId: string; code: string; subjectId: string; since: string | null }>();
    for (const d of report.dealerships) {
      for (const s of d.signals) {
        if (s.severity !== 'critical') continue;
        const subjectId = subjectOf(s);
        const key = keyOf(d.tenant_id, d.dealership_id, s.code, subjectId);
        if (!current.has(key)) current.set(key, { tenantId: d.tenant_id, dealershipId: d.dealership_id, code: s.code, subjectId, since: s.since });
      }
    }
    await cloud.db.tx(async (tx) => {
      const open = await tx.query('SELECT * FROM alert_state WHERE closed_at IS NULL FOR UPDATE');
      const openKeys = new Set<string>();
      for (const row of open) {
        const key = keyOf(row['tenant_id'], row['dealership_id'], row['signal_code'], row['subject_id']);
        openKeys.add(key);
        if (current.has(key)) {
          // Back before its resolved notice went out: the alert simply stays open.
          if (row['resolved_at']) await tx.query('UPDATE alert_state SET resolved_at = NULL WHERE alert_id = $1', [row['alert_id']]);
        } else if (!row['resolved_at']) {
          // Cleared. Never announced: close it without a notice. Announced: a resolved notice is now due.
          await tx.query(
            row['last_notified_at']
              ? 'UPDATE alert_state SET resolved_at = now() WHERE alert_id = $1'
              : 'UPDATE alert_state SET resolved_at = now(), closed_at = now() WHERE alert_id = $1',
            [row['alert_id']],
          );
        }
      }
      for (const [key, s] of current) {
        if (openKeys.has(key)) continue;
        await tx.query(
          `INSERT INTO alert_state (alert_id, tenant_id, dealership_id, signal_code, subject_id, since) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (tenant_id, dealership_id, signal_code, subject_id) WHERE closed_at IS NULL DO NOTHING`,
          [newId('alr'), s.tenantId, s.dealershipId, s.code, s.subjectId, s.since],
        );
      }
    });
  }

  function payload(row: Row, event: AlertEvent) {
    const code = row['signal_code'] as string;
    const dealershipId = row['dealership_id'] as string;
    const name = row['dealership_name'] as string;
    const reason = REASONS[code] ?? GENERIC_REASON;
    const href = link(linkFor(code, dealershipId, row['subject_id'] as string));
    const head = event === 'resolved' ? 'RESOLVED' : event === 'reminder' ? 'CRITICAL (still open)' : 'CRITICAL';
    return {
      type: 'dreidas.alert',
      version: 1,
      event,
      severity: 'critical',
      dealership: { id: dealershipId, name },
      code,
      reason,
      since: row['since'] ? iso(row['since']) : null,
      opened_at: iso(row['opened_at']),
      resolved_at: row['resolved_at'] ? iso(row['resolved_at']) : null,
      link: href,
      // One line for chat webhooks that show a "text" field.
      text: `[Dreidas] ${head} ${code} at ${name}: ${event === 'resolved' ? 'cleared.' : reason} ${href}`,
    };
  }

  async function post(body: unknown): Promise<{ ok: true } | { ok: false; fields: Record<string, unknown> }> {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => undefined); // the answer's body is never read or logged
      return res.ok ? { ok: true } : { ok: false, fields: { status: res.status } };
    } catch (err) {
      // The name and the system error code only: an error message could quote the address.
      const e = err as Error & { cause?: { code?: unknown } };
      const cause = typeof e?.cause?.code === 'string' ? e.cause.code : undefined;
      return { ok: false, fields: { error: e?.name ?? 'Error', ...(cause ? { cause } : {}) } };
    }
  }

  async function run(): Promise<AlertTickResult> {
    const result: AlertTickResult = { sent: 0, failed: 0, muted: 0 };
    await track();
    const rows = await cloud.db.query(
      `SELECT a.*, d.name AS dealership_name,
              EXISTS (SELECT 1 FROM alert_mutes m WHERE m.tenant_id = a.tenant_id AND m.dealership_id = a.dealership_id
                        AND m.ended_at IS NULL AND m.expires_at > now()) AS muted,
              (a.last_notified_at <= now() - make_interval(mins => $1)) AS reminder_due
       FROM alert_state a JOIN dealerships d ON d.dealership_id = a.dealership_id AND d.tenant_id = a.tenant_id
       WHERE a.closed_at IS NULL
       ORDER BY a.opened_at, a.alert_id`,
      [reminderMinutes],
    );
    for (const row of rows) {
      if (closed) break;
      const event: AlertEvent | null = row['resolved_at'] ? 'resolved' : !row['last_notified_at'] ? 'opened' : row['reminder_due'] ? 'reminder' : null;
      if (!event) continue;
      if (row['muted']) {
        result.muted++;
        continue;
      }
      const outcome = await post(payload(row, event)); // outside any transaction
      if (!outcome.ok) {
        result.failed++;
        logger.log('warn', 'alert delivery failed; next tick tries again', {
          alert_id: row['alert_id'],
          dealership_id: row['dealership_id'],
          signal: row['signal_code'],
          event,
          ...outcome.fields,
        });
        continue;
      }
      result.sent++;
      await cloud.db.query(
        event === 'resolved'
          ? 'UPDATE alert_state SET resolved_notified_at = now(), closed_at = now() WHERE alert_id = $1 AND closed_at IS NULL AND resolved_at IS NOT NULL'
          : 'UPDATE alert_state SET last_notified_at = now(), notices_sent = notices_sent + 1 WHERE alert_id = $1 AND closed_at IS NULL',
        [row['alert_id']],
      );
      logger.log('info', 'alert notice sent', { alert_id: row['alert_id'], dealership_id: row['dealership_id'], signal: row['signal_code'], event });
    }
    return result;
  }

  const tick = async (): Promise<AlertTickResult> => {
    if (running || closed) return { sent: 0, failed: 0, muted: 0 };
    running = run();
    try {
      return await running;
    } finally {
      running = undefined;
    }
  };

  return {
    start() {
      if (timer || intervalMs <= 0) return;
      timer = setInterval(() => {
        tick().catch((err) => logger.log('error', 'alert tick failed', { error: String(err) }));
      }, intervalMs);
      timer.unref();
    },
    tick,
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await running?.catch(() => undefined);
    },
  };
}

// ---- mute ----

const MuteSchema = z.object({
  minutes: z.number().int().min(1).max(MAX_MUTE_MINUTES),
  reason: z.string().trim().min(1, 'a reason is required').max(500),
});
const ReasonSchema = z.string().trim().min(1, 'a reason is required').max(500);

function muteView(row: Row) {
  return {
    mute_id: row['mute_id'] as string,
    tenant_id: row['tenant_id'] as string,
    dealership_id: row['dealership_id'] as string,
    reason: row['reason'] as string,
    muted_by: row['muted_by'] as string,
    muted_at: iso(row['muted_at']),
    expires_at: iso(row['expires_at']),
    ended_by: (row['ended_by'] ?? null) as string | null,
    ended_at: row['ended_at'] ? iso(row['ended_at']) : null,
  };
}

export type AlertMuteView = ReturnType<typeof muteView>;

/** The dealership for a mute change: 404 when missing or in another tenant, 403 for an operator. */
async function dealershipForMute(db: Db, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await db.one('SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  return dealership;
}

/** Mutes alerts for one dealership for 1 to 1440 minutes. Audited (ALERTS_MUTED). */
export async function muteAlerts(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, input: { minutes: unknown; reason: unknown }): Promise<AlertMuteView> {
  const dealership = await dealershipForMute(cloud.db, staff, dealershipId);
  const { minutes, reason } = parseOr400(MuteSchema, input);
  return cloud.db.tx(async (tx) => {
    const row = (await tx.one(
      `INSERT INTO alert_mutes (mute_id, tenant_id, dealership_id, reason, muted_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6)) RETURNING *`,
      [newId('amu'), dealership['tenant_id'], dealershipId, reason, staff.userId, minutes],
    ))!;
    await audit(tx, {
      tenantId: dealership['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ALERTS_MUTED',
      target: dealershipId,
      data: { dealership_id: dealershipId, minutes, reason, mute_id: row['mute_id'], expires_at: iso(row['expires_at']) },
    });
    return muteView(row);
  });
}

/** Ends the mutes in force for one dealership. Audited (ALERTS_UNMUTED) when one was in force; else writes nothing. */
export async function unmuteAlerts(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, rawReason: unknown): Promise<{ ended: number; mutes: AlertMuteView[] }> {
  const dealership = await dealershipForMute(cloud.db, staff, dealershipId);
  const reason = parseOr400(ReasonSchema, rawReason);
  return cloud.db.tx(async (tx) => {
    const rows = await tx.query(
      `UPDATE alert_mutes SET ended_at = now(), ended_by = $3
       WHERE tenant_id = $1 AND dealership_id = $2 AND ended_at IS NULL AND expires_at > now() RETURNING *`,
      [dealership['tenant_id'], dealershipId, staff.userId],
    );
    if (rows.length > 0) {
      await audit(tx, {
        tenantId: dealership['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'ALERTS_UNMUTED',
        target: dealershipId,
        data: { dealership_id: dealershipId, reason, mute_ids: rows.map((r) => r['mute_id']) },
      });
    }
    return { ended: rows.length, mutes: rows.map(muteView) };
  });
}

/** Open alerts and mutes in force that the caller may see (their own tenant's only; a platform_admin sees all). */
export async function listAlerts(cloud: Cloud, staff: StaffPrincipal) {
  const tenantFilter = staff.role === 'platform_admin' ? null : staff.tenantId;
  const alerts = await cloud.db.query(
    `SELECT a.*, d.name AS dealership_name FROM alert_state a
     JOIN dealerships d ON d.dealership_id = a.dealership_id AND d.tenant_id = a.tenant_id
     WHERE a.closed_at IS NULL AND ($1::text IS NULL OR a.tenant_id = $1)
     ORDER BY a.opened_at, a.alert_id`,
    [tenantFilter],
  );
  const mutes = await cloud.db.query(
    `SELECT * FROM alert_mutes WHERE ended_at IS NULL AND expires_at > now() AND ($1::text IS NULL OR tenant_id = $1)
     ORDER BY muted_at, mute_id`,
    [tenantFilter],
  );
  return {
    alerts: alerts.map((a) => ({
      alert_id: a['alert_id'] as string,
      tenant_id: a['tenant_id'] as string,
      dealership_id: a['dealership_id'] as string,
      dealership_name: a['dealership_name'] as string,
      code: a['signal_code'] as string,
      subject_id: (a['subject_id'] as string) || null,
      reason: REASONS[a['signal_code'] as string] ?? GENERIC_REASON,
      since: a['since'] ? iso(a['since']) : null,
      opened_at: iso(a['opened_at']),
      last_notified_at: a['last_notified_at'] ? iso(a['last_notified_at']) : null,
      notices_sent: Number(a['notices_sent']),
      resolved_at: a['resolved_at'] ? iso(a['resolved_at']) : null,
    })),
    mutes: mutes.map(muteView),
  };
}

// ---- routes ----

const MuteBody = z.object({ dealership_id: z.string().min(1), minutes: z.unknown(), reason: z.unknown() });
const UnmuteBody = z.object({ dealership_id: z.string().min(1), reason: z.unknown() });

/**
 * Staff routes: GET /v1/admin/alerts (open alerts and mutes of the own tenant), POST /v1/admin/alerts/mute
 * {dealership_id, minutes, reason} and POST /v1/admin/alerts/unmute {dealership_id, reason}. Served whether or not
 * the webhook is switched on, so a mute can be set before alerts start.
 */
export function alertRoutes(router: Router, cloud: Cloud): void {
  const staffOnly = (handler: (ctx: RouteContext, staff: StaffPrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const staff = token ? await authenticateStaff(cloud, token) : null;
    if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    await handler(ctx, staff);
  };
  router.get('/v1/admin/alerts', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listAlerts(cloud, staff))));
  router.post('/v1/admin/alerts/mute', staffOnly(async (ctx, staff) => {
    const input = parseOr400(MuteBody, await readJson(ctx.req));
    sendJson(ctx.res, 200, await muteAlerts(cloud, staff, input.dealership_id, { minutes: input.minutes, reason: input.reason }));
  }));
  router.post('/v1/admin/alerts/unmute', staffOnly(async (ctx, staff) => {
    const input = parseOr400(UnmuteBody, await readJson(ctx.req));
    sendJson(ctx.res, 200, await unmuteAlerts(cloud, staff, input.dealership_id, input.reason));
  }));
}
