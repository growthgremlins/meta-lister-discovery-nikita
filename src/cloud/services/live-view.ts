import { randomBytes } from 'node:crypto';
import { HttpError } from '../../shared/http.js';
import type { Logger } from '../../shared/log.js';
import { randomToken, sha256Hex } from '../../shared/crypto.js';
import {
  LIVE_VIEW_CAPABILITY,
  LIVE_VIEW_SCREEN_CAPABILITY,
  LIVE_VIEW_MAX_FRAME_BYTES,
  LIVE_VIEW_MAX_SECONDS,
  LIVE_VIEW_VERSION,
  TAKE_CONTROL_CAPABILITY,
  type LiveViewQuality,
  type LiveViewSurface,
  type LiveViewRequest,
} from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * Live view, cloud side (owner decision D44, task liv-2; the worker side is liv-1). An admin watches the browser of any
 * account of a dealership they can see, from the dashboard's Browsers page. Watch-only: nothing is sent to the browser,
 * and nothing about the account, its jobs, approvals, limits or pauses changes because someone watches.
 *
 * Views live only in this process's memory (one cloud process per database, like the remote sign-in links). A view is:
 *   PENDING  an admin asked for it and holds a single-use ticket (60 seconds) for the viewer socket;
 *   OPEN     the viewer socket is connected; only now is the view listed in the box's heartbeat response (live_views),
 *            so the worker never captures pictures nobody looks at;
 *   ENDED    gone; its place in the limits is free at once.
 * Every view that opened is audited twice, LIVE_VIEW_STARTED and LIVE_VIEW_ENDED (staff user, account, quality and,
 * at the end, how long and why). Pictures are never stored, logged or audited, and nothing is written per picture.
 *
 * Admins only (platform_admin, tenant_admin). An operator sees the Browsers page without pictures and is refused a
 * ticket and the viewer socket. A STOPPED browser is answered "closed" by the cloud itself and nothing is asked of the
 * worker (the worker never launches a closed browser to show it either); a worker without LIVE_VIEW_CAPABILITY is
 * answered "unsupported". Docs: docs/ops/LIVE_VIEW.md.
 *
 * Take control (D44 part 2, task liv-3): from their own full view an admin may take control of the account's browser.
 * Allowed only while the account has no CLAIMED or SENDING job. It writes a durable hold (account_control_holds,
 * TAKE_CONTROL_STARTED); while the hold is active the cloud hands the account no job (jobs.ts claimJob), and the relay
 * forwards the admin's input to the worker. The hold ends on Give back, after 10 minutes without input or after 30
 * minutes at most (TAKE_CONTROL_ENDED with the reason); it is judged in SQL against now(), so it survives a cloud
 * restart. Nothing about jobs changes: no job is retried or resent, UNKNOWN stays UNKNOWN, and a queued job is simply
 * handed out after the hold ends, as after a pause.
 */

/** Limits on views at once, and the bandwidth one view and one box may use. Pending tickets count too. */
export const LIVE_VIEW_LIMITS = {
  /** Per box (device): thumbnails and full views at once, over all admins. */
  boxThumbnails: 8,
  boxFull: 2,
  /** Per staff user, over all boxes. */
  userThumbnails: 24,
  userFull: 2,
  /** How long a ticket lasts before its viewer socket must connect. */
  ticketSeconds: 60,
  /** How long an open view waits for the worker's stream before it ends (DEVICE_TIMEOUT). */
  deviceWaitSeconds: 60,
  /**
   * Bytes a view may pass on per second, with a burst. A picture over the budget is dropped, never queued. Each burst
   * holds at least one largest picture. The box budget is shared by all of one box's views.
   */
  bandwidth: {
    thumbnail: { bytesPerSecond: 64 * 1024, burstBytes: 256 * 1024 },
    full: { bytesPerSecond: 1536 * 1024, burstBytes: 2 * LIVE_VIEW_MAX_FRAME_BYTES },
    box: { bytesPerSecond: 4 * 1024 * 1024, burstBytes: 4 * LIVE_VIEW_MAX_FRAME_BYTES },
  },
} as const;

/** Take control: the hold ends after this long without input, and after this long at most. */
export const TAKE_CONTROL_LIMITS = {
  idleSeconds: 600,
  maxSeconds: 1800,
  /** The relay writes the hold's last input time at most this often (the idle end may come this much early). */
  touchSeconds: 15,
} as const;

/** True (in SQL) while the account of `alias` (a row with account_id) is held by an admin through take control. */
export function controlHeldSql(alias: string): string {
  return `EXISTS (SELECT 1 FROM account_control_holds h WHERE h.account_id = ${alias}.account_id AND h.ended_at IS NULL
      AND h.expires_at > now() AND h.last_input_at + make_interval(secs => h.idle_seconds) > now())`;
}

/** A box is online when its last heartbeat is this recent (as on the Devices page). */
const ONLINE_WITHIN_SECONDS = 60;
/** Job states that hold the account's one active job (busy). UNKNOWN is shown as the current job too, waiting for reconciliation. */
const BUSY_STATES = ['CLAIMED', 'SENDING'];
const CURRENT_JOB_STATES = ['CLAIMED', 'SENDING', 'UNKNOWN'];

/** Byte budget: `burst` bytes at once and `perSecond` on average. */
export class ByteBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = burst;
    this.last = now();
  }

  take(bytes: number): boolean {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond);
    this.last = now;
    if (this.tokens < bytes) return false;
    this.tokens -= bytes;
    return true;
  }
}

export type BrowserState = 'RUNNING' | 'STOPPED' | 'CRASHED';

/** One account on the Browsers page. */
export interface BrowserRow {
  accountId: string;
  tenantId: string;
  dealershipId: string;
  dealershipName: string;
  deviceId: string;
  deviceName: string;
  displayName: string;
  status: string;
  online: boolean;
  /** STOPPED when the box is offline or did not report the browser. */
  browser: BrowserState;
  busy: boolean;
  /** The worker can run live views (LIVE_VIEW_CAPABILITY in its last heartbeat). */
  capable: boolean;
  /** The worker can be given control (TAKE_CONTROL_CAPABILITY in its last heartbeat). */
  controlCapable: boolean;
  /** The worker can show the account's whole screen (LIVE_VIEW_SCREEN_CAPABILITY in its last heartbeat). */
  screenCapable: boolean;
  /** The active take-control hold, if an admin holds the account. */
  control: { holdId: string; staffUserId: string; expiresAt: string } | null;
  job: { jobId: string; kind: string; state: string } | null;
}

const BROWSER_SQL = `
SELECT a.account_id, a.tenant_id, a.dealership_id, a.device_id, a.display_name, a.status,
       dl.name AS dealership_name, d.name AS device_name, d.status AS device_status, d.last_heartbeat,
       EXTRACT(EPOCH FROM (now() - d.last_seen_at))::int AS seen_seconds_ago,
       j.job_id, j.kind AS job_kind, j.state AS job_state,
       h.hold_id, h.staff_user_id AS hold_staff_user_id, h.expires_at AS hold_expires_at
FROM accounts a
JOIN devices d ON d.device_id = a.device_id
JOIN dealerships dl ON dl.dealership_id = a.dealership_id
LEFT JOIN LATERAL (
  SELECT job_id, kind, state FROM jobs
  WHERE account_id = a.account_id AND state = ANY($3::text[])
  ORDER BY updated_at DESC, job_id LIMIT 1
) j ON true
LEFT JOIN LATERAL (
  SELECT hold_id, staff_user_id, expires_at FROM account_control_holds h
  WHERE h.account_id = a.account_id AND h.ended_at IS NULL
    AND h.expires_at > now() AND h.last_input_at + make_interval(secs => h.idle_seconds) > now()
  LIMIT 1
) h ON true
WHERE ($1::text IS NULL OR a.tenant_id = $1) AND ($2::text IS NULL OR a.account_id = $2)
ORDER BY dl.name, a.display_name, a.account_id`;

function toBrowserRow(row: Row): BrowserRow {
  const beat = (row['last_heartbeat'] ?? {}) as { accounts?: unknown; capabilities?: unknown };
  const seen = row['seen_seconds_ago'] === null || row['seen_seconds_ago'] === undefined ? null : Number(row['seen_seconds_ago']);
  const online = row['device_status'] === 'ACTIVE' && seen !== null && seen <= ONLINE_WITHIN_SECONDS;
  const reported = Array.isArray(beat.accounts)
    ? (beat.accounts as { account_id?: unknown; browser?: unknown }[]).find((a) => a && a.account_id === row['account_id'])
    : undefined;
  const browser: BrowserState = online && (reported?.browser === 'RUNNING' || reported?.browser === 'CRASHED') ? reported.browser : 'STOPPED';
  const capable = online && Array.isArray(beat.capabilities) && beat.capabilities.includes(LIVE_VIEW_CAPABILITY);
  const controlCapable = capable && (beat.capabilities as unknown[]).includes(TAKE_CONTROL_CAPABILITY);
  const screenCapable = capable && (beat.capabilities as unknown[]).includes(LIVE_VIEW_SCREEN_CAPABILITY);
  const jobState = row['job_state'] ? String(row['job_state']) : null;
  return {
    accountId: String(row['account_id']),
    tenantId: String(row['tenant_id']),
    dealershipId: String(row['dealership_id']),
    dealershipName: String(row['dealership_name']),
    deviceId: String(row['device_id']),
    deviceName: String(row['device_name']),
    displayName: String(row['display_name']),
    status: String(row['status']),
    online,
    browser,
    busy: jobState !== null && BUSY_STATES.includes(jobState),
    capable,
    controlCapable,
    screenCapable,
    control: row['hold_id']
      ? { holdId: String(row['hold_id']), staffUserId: String(row['hold_staff_user_id']), expiresAt: iso(row['hold_expires_at']) }
      : null,
    job: jobState ? { jobId: String(row['job_id']), kind: String(row['job_kind']), state: jobState } : null,
  };
}

/** Every account the staff member may see (their tenant; every tenant for a platform admin), with its browser. */
export async function browserRows(cloud: Cloud, staff: StaffPrincipal): Promise<BrowserRow[]> {
  const scope = staff.role === 'platform_admin' ? null : staff.tenantId;
  return (await cloud.db.query(BROWSER_SQL, [scope, null, CURRENT_JOB_STATES])).map(toBrowserRow);
}

/** One account's browser; 404 when it does not exist or belongs to another tenant. */
export async function browserRow(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<BrowserRow> {
  const row = await cloud.db.one(BROWSER_SQL, [null, accountId, CURRENT_JOB_STATES]);
  if (!row) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, row['tenant_id']);
  return toBrowserRow(row);
}

export function canWatch(staff: StaffPrincipal): boolean {
  return staff.role === 'platform_admin' || staff.role === 'tenant_admin';
}

export type LiveViewState = 'PENDING' | 'OPEN' | 'ENDED';

export interface LiveView {
  viewId: string;
  accountId: string;
  deviceId: string;
  tenantId: string;
  staffUserId: string;
  quality: LiveViewQuality;
  /** "screen": a full view of a worker that can show the whole screen (browser window and Chrome's dialogs). */
  surface: LiveViewSurface;
  state: LiveViewState;
  /** sha256 of the ticket; the ticket itself is never kept. Cleared once used. */
  ticketHash: string | null;
  ticketExpiresAt: number;
  /** Set when the viewer connected (LIVE_VIEW_STARTED). */
  startedAt: number | null;
}

export type LiveViewAnswer =
  | { state: 'ready'; view_id: string; ticket: string; expires_at: string; quality: LiveViewQuality }
  | { state: 'closed' }
  | { state: 'unsupported' };

export interface LiveViewHubOptions {
  /** The longest one view lasts, in seconds; never more than LIVE_VIEW_MAX_SECONDS (30 minutes). */
  maxSeconds?: number;
  ticketSeconds?: number;
  deviceWaitSeconds?: number;
  /** Take control: idle end and cap in seconds; never more than TAKE_CONTROL_LIMITS (10 and 30 minutes). */
  controlIdleSeconds?: number;
  controlMaxSeconds?: number;
  now?: () => number;
}

export type ControlEndReason = 'GIVE_BACK' | 'IDLE' | 'MAX_DURATION';

/** One active take-control hold. */
export interface ControlHold {
  holdId: string;
  tenantId: string;
  accountId: string;
  deviceId: string;
  staffUserId: string;
  viewId: string | null;
  startedAt: string;
  expiresAt: string;
  lastInputAt: string;
  idleSeconds: number;
}

/** Told to the relay when a hold starts (hold set) or ends (hold null, with the reason). */
export interface ControlChange {
  accountId: string;
  viewId: string | null;
  hold: ControlHold | null;
  reason?: ControlEndReason;
}

export type TakeControlAnswer = { state: 'held'; hold_id: string; expires_at: string; idle_seconds: number };

function toHold(row: Row): ControlHold {
  return {
    holdId: String(row['hold_id']),
    tenantId: String(row['tenant_id']),
    accountId: String(row['account_id']),
    deviceId: String(row['device_id']),
    staffUserId: String(row['staff_user_id']),
    viewId: row['view_id'] ? String(row['view_id']) : null,
    startedAt: iso(row['started_at']),
    expiresAt: iso(row['expires_at']),
    lastInputAt: iso(row['last_input_at']),
    idleSeconds: Number(row['idle_seconds']),
  };
}

const ACTIVE_HOLD_SQL = `SELECT * FROM account_control_holds
  WHERE account_id = $1 AND ended_at IS NULL AND expires_at > now() AND last_input_at + make_interval(secs => idle_seconds) > now()`;

function endAuditData(row: Row, reason: string, endedBy: string): Record<string, unknown> {
  return {
    hold_id: row['hold_id'],
    staff_user_id: row['staff_user_id'],
    account_id: row['account_id'],
    device_id: row['device_id'],
    view_id: row['view_id'] ?? null,
    reason,
    ended_by: endedBy,
    duration_s: Number(row['duration_s'] ?? 0),
  };
}

/**
 * Closes every hold that has lapsed (the cap: MAX_DURATION, else no input for the idle time: IDLE) and writes
 * TAKE_CONTROL_ENDED for each, in one transaction. Holds are judged by now() in the database, so this is right after a
 * cloud restart too. Returns the holds it closed.
 */
export async function endLapsedHolds(db: Db, accountId: string | null = null): Promise<{ hold: ControlHold; reason: ControlEndReason }[]> {
  return db.tx(async (tx) => {
    const rows = await tx.query(
      `UPDATE account_control_holds
          SET ended_at = now(), ended_by = 'system',
              end_reason = CASE WHEN expires_at <= now() THEN 'MAX_DURATION' ELSE 'IDLE' END
        WHERE ended_at IS NULL AND ($1::text IS NULL OR account_id = $1)
          AND (expires_at <= now() OR last_input_at + make_interval(secs => idle_seconds) <= now())
        RETURNING *, EXTRACT(EPOCH FROM (now() - started_at))::int AS duration_s`,
      [accountId],
    );
    const out: { hold: ControlHold; reason: ControlEndReason }[] = [];
    for (const row of rows) {
      const reason = row['end_reason'] as ControlEndReason;
      await audit(tx, {
        tenantId: String(row['tenant_id']),
        actorType: 'system',
        actorId: null,
        action: 'TAKE_CONTROL_ENDED',
        target: String(row['account_id']),
        data: endAuditData(row, reason, 'system'),
      });
      out.push({ hold: toHold(row), reason });
    }
    return out;
  });
}

export class LiveViewHub {
  readonly maxSeconds: number;
  readonly ticketSeconds: number;
  readonly deviceWaitSeconds: number;
  readonly controlIdleSeconds: number;
  readonly controlMaxSeconds: number;
  private readonly views = new Map<string, LiveView>();
  private readonly now: () => number;
  private controlListener: ((change: ControlChange) => void) | null = null;

  constructor(
    private readonly cloud: Cloud,
    private readonly logger: Logger,
    opts: LiveViewHubOptions = {},
  ) {
    this.maxSeconds = Math.max(1, Math.min(LIVE_VIEW_MAX_SECONDS, Math.floor(opts.maxSeconds ?? LIVE_VIEW_MAX_SECONDS)));
    this.ticketSeconds = opts.ticketSeconds ?? LIVE_VIEW_LIMITS.ticketSeconds;
    this.deviceWaitSeconds = opts.deviceWaitSeconds ?? LIVE_VIEW_LIMITS.deviceWaitSeconds;
    const clamp = (value: number | undefined, max: number) => Math.max(1, Math.min(max, Math.floor(value ?? max)));
    this.controlIdleSeconds = clamp(opts.controlIdleSeconds, TAKE_CONTROL_LIMITS.idleSeconds);
    this.controlMaxSeconds = clamp(opts.controlMaxSeconds, TAKE_CONTROL_LIMITS.maxSeconds);
    this.now = opts.now ?? Date.now;
  }

  /**
   * An admin asks to watch an account's browser. Refused: operators (403), another tenant's account (404), over a
   * limit (429). A browser that is not running is answered "closed" and a worker without live view "unsupported";
   * neither creates a view.
   */
  async request(staff: StaffPrincipal, accountId: string, quality: LiveViewQuality): Promise<LiveViewAnswer> {
    if (!canWatch(staff)) throw new HttpError(403, 'LIVE_VIEW_ADMINS_ONLY', 'Live pictures are for admins only.');
    const row = await browserRow(this.cloud, staff, accountId);
    if (row.browser !== 'RUNNING') return { state: 'closed' };
    if (!row.capable) return { state: 'unsupported' };
    this.dropExpiredTickets();
    const live = [...this.views.values()];
    const onBox = live.filter((v) => v.deviceId === row.deviceId && v.quality === quality).length;
    const mine = live.filter((v) => v.staffUserId === staff.userId && v.quality === quality).length;
    const full = quality === 'full';
    if (onBox >= (full ? LIVE_VIEW_LIMITS.boxFull : LIVE_VIEW_LIMITS.boxThumbnails)) {
      throw new HttpError(429, 'LIVE_VIEW_BOX_LIMIT', full ? 'Two people already watch full views on this box.' : 'This box already shows as many pictures as it may.');
    }
    if (mine >= (full ? LIVE_VIEW_LIMITS.userFull : LIVE_VIEW_LIMITS.userThumbnails)) {
      throw new HttpError(429, 'LIVE_VIEW_USER_LIMIT', full ? 'Close one of your full views first.' : 'You are already watching as many pictures as you may.');
    }
    const ticket = randomToken();
    const view: LiveView = {
      viewId: `lv_${randomBytes(16).toString('hex')}`,
      accountId: row.accountId,
      deviceId: row.deviceId,
      tenantId: row.tenantId,
      staffUserId: staff.userId,
      quality,
      surface: full && row.screenCapable ? 'screen' : 'page',
      state: 'PENDING',
      ticketHash: sha256Hex(ticket),
      ticketExpiresAt: this.now() + this.ticketSeconds * 1000,
      startedAt: null,
    };
    this.views.set(view.viewId, view);
    return { state: 'ready', view_id: view.viewId, ticket, expires_at: new Date(view.ticketExpiresAt).toISOString(), quality };
  }

  /**
   * The viewer socket presents its ticket. Single use, only for the staff member it was issued to, only before it
   * expires. A wrong user or ticket does not burn it. On success the view opens and LIVE_VIEW_STARTED is written.
   */
  async redeem(staff: StaffPrincipal, viewId: string, ticket: string): Promise<LiveView> {
    this.dropExpiredTickets();
    const view = this.views.get(viewId);
    const ok =
      view !== undefined &&
      view.state === 'PENDING' &&
      view.ticketHash !== null &&
      view.staffUserId === staff.userId &&
      ticket.length > 0 &&
      sha256Hex(ticket) === view.ticketHash;
    if (!ok) throw new HttpError(401, 'INVALID_TICKET');
    view.ticketHash = null;
    view.state = 'OPEN';
    view.startedAt = this.now();
    try {
      await audit(this.cloud.db, {
        tenantId: view.tenantId,
        actorType: 'staff',
        actorId: view.staffUserId,
        action: 'LIVE_VIEW_STARTED',
        target: view.accountId,
        data: this.auditData(view),
      });
    } catch (err) {
      // Not audited, not shown.
      this.views.delete(view.viewId);
      view.state = 'ENDED';
      throw err;
    }
    return view;
  }

  get(viewId: string): LiveView | undefined {
    return this.views.get(viewId);
  }

  /** The open views a box should stream, for its heartbeat response. */
  requestsForDevice(deviceId: string): LiveViewRequest[] {
    const out: LiveViewRequest[] = [];
    for (const view of this.views.values()) {
      if (view.deviceId !== deviceId || view.state !== 'OPEN') continue;
      out.push({ view_id: view.viewId, account_id: view.accountId, quality: view.quality, live_view_version: LIVE_VIEW_VERSION, max_seconds: this.maxSeconds, ...(view.surface === 'screen' ? { surface: 'screen' as const } : {}) });
    }
    return out;
  }

  /** Ends a view; its place in the limits is free at once. LIVE_VIEW_ENDED is written for a view that started. Idempotent. */
  end(viewId: string, reason: string): Promise<void> {
    const view = this.views.get(viewId);
    if (!view || view.state === 'ENDED') return Promise.resolve();
    const started = view.state === 'OPEN';
    view.state = 'ENDED';
    this.views.delete(viewId);
    if (!started || view.startedAt === null) return Promise.resolve();
    const durationS = Math.max(0, Math.round((this.now() - view.startedAt) / 1000));
    return audit(this.cloud.db, {
      tenantId: view.tenantId,
      actorType: 'staff',
      actorId: view.staffUserId,
      action: 'LIVE_VIEW_ENDED',
      target: view.accountId,
      data: { ...this.auditData(view), duration_s: durationS, reason },
    }).catch((err) => this.logger.log('error', 'live view end not audited', { view_id: viewId, error: String(err) }));
  }

  /** Open views, for the relay's sign-out sweep. */
  openViews(): LiveView[] {
    return [...this.views.values()].filter((v) => v.state === 'OPEN');
  }

  /** Ends every view (cloud shutting down). */
  async endAll(reason: string): Promise<void> {
    await Promise.all([...this.views.keys()].map((id) => this.end(id, reason)));
  }

  /** The relay listens here for holds that start and end. One listener. */
  onControlChange(listener: ((change: ControlChange) => void) | null): void {
    this.controlListener = listener;
  }

  /**
   * An admin takes control of an account's browser from their own open full view. Refused: operators (403), another
   * tenant's account (404), not from the admin's own open full view of this account (409 TAKE_CONTROL_NEEDS_FULL_VIEW),
   * a worker without TAKE_CONTROL_CAPABILITY (409 TAKE_CONTROL_UNSUPPORTED), a CLAIMED or SENDING job for the account
   * (409 TAKE_CONTROL_JOB_RUNNING) or another admin's hold (409 TAKE_CONTROL_HELD). The admin's own active hold is
   * moved to this view (a reopened viewer), not started again.
   *
   * The account row is locked FOR UPDATE before the job check; claimJob takes a key-share lock on it and skips a locked
   * account, so a job is either claimed first (and seen here) or not claimed while the hold is written.
   */
  async takeControl(staff: StaffPrincipal, accountId: string, viewId: string): Promise<TakeControlAnswer> {
    if (!canWatch(staff)) throw new HttpError(403, 'TAKE_CONTROL_ADMINS_ONLY', 'Take control is for admins only.');
    const row = await browserRow(this.cloud, staff, accountId);
    const view = this.views.get(viewId);
    if (!view || view.state !== 'OPEN' || view.staffUserId !== staff.userId || view.accountId !== row.accountId || view.quality !== 'full') {
      throw new HttpError(409, 'TAKE_CONTROL_NEEDS_FULL_VIEW', 'Open the full live view of this browser first.');
    }
    if (!row.controlCapable) throw new HttpError(409, 'TAKE_CONTROL_UNSUPPORTED', 'This box cannot be given control yet; update its worker.');
    let result: { hold: ControlHold; lapsed: { hold: ControlHold; reason: ControlEndReason }[] };
    try {
      result = await this.cloud.db.tx(async (tx) => {
        await tx.one('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [row.accountId]);
        const lapsed = await endLapsedHolds(tx, row.accountId);
        const running = await tx.one(`SELECT job_id FROM jobs WHERE account_id = $1 AND state IN ('CLAIMED', 'SENDING') LIMIT 1`, [row.accountId]);
        if (running) throw new HttpError(409, 'TAKE_CONTROL_JOB_RUNNING', 'A job is running for this account. Take control waits for the job to finish.');
        const open = await tx.one(`${ACTIVE_HOLD_SQL} FOR UPDATE`, [row.accountId]);
        if (open) {
          if (open['staff_user_id'] !== staff.userId) throw new HttpError(409, 'TAKE_CONTROL_HELD', 'Another admin has control of this browser.');
          const moved = await tx.one('UPDATE account_control_holds SET view_id = $2, last_input_at = now() WHERE hold_id = $1 RETURNING *', [open['hold_id'], viewId]);
          return { hold: toHold(moved!), lapsed };
        }
        const inserted = await tx.one(
          `INSERT INTO account_control_holds
             (hold_id, tenant_id, dealership_id, account_id, device_id, staff_user_id, view_id, expires_at, idle_seconds)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), $9)
           RETURNING *`,
          [`hold_${randomBytes(12).toString('hex')}`, row.tenantId, row.dealershipId, row.accountId, row.deviceId, staff.userId, viewId, this.controlMaxSeconds, this.controlIdleSeconds],
        );
        const hold = toHold(inserted!);
        await audit(tx, {
          tenantId: row.tenantId,
          actorType: 'staff',
          actorId: staff.userId,
          action: 'TAKE_CONTROL_STARTED',
          target: row.accountId,
          data: {
            hold_id: hold.holdId,
            staff_user_id: staff.userId,
            account_id: row.accountId,
            device_id: row.deviceId,
            view_id: viewId,
            idle_seconds: hold.idleSeconds,
            expires_at: hold.expiresAt,
          },
        });
        return { hold, lapsed };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'TAKE_CONTROL_HELD', 'Another admin has control of this browser.');
      throw err;
    }
    for (const end of result.lapsed) this.notify({ accountId: end.hold.accountId, viewId: end.hold.viewId, hold: null, reason: end.reason });
    const hold = result.hold;
    this.notify({ accountId: hold.accountId, viewId: hold.viewId, hold });
    return { state: 'held', hold_id: hold.holdId, expires_at: hold.expiresAt, idle_seconds: hold.idleSeconds };
  }

  /** Give back: ends the account's hold (GIVE_BACK). Any admin who can see the account may. Nothing about jobs changes. */
  async giveBack(staff: StaffPrincipal, accountId: string): Promise<{ state: 'released' | 'none' }> {
    if (!canWatch(staff)) throw new HttpError(403, 'TAKE_CONTROL_ADMINS_ONLY', 'Take control is for admins only.');
    const row = await browserRow(this.cloud, staff, accountId);
    const ended = await this.cloud.db.tx(async (tx) => {
      const lapsed = await endLapsedHolds(tx, row.accountId);
      const closed = await tx.one(
        `UPDATE account_control_holds SET ended_at = now(), end_reason = 'GIVE_BACK', ended_by = $2
          WHERE account_id = $1 AND ended_at IS NULL
          RETURNING *, EXTRACT(EPOCH FROM (now() - started_at))::int AS duration_s`,
        [row.accountId, staff.userId],
      );
      if (closed) {
        await audit(tx, {
          tenantId: row.tenantId,
          actorType: 'staff',
          actorId: staff.userId,
          action: 'TAKE_CONTROL_ENDED',
          target: row.accountId,
          data: endAuditData(closed, 'GIVE_BACK', staff.userId),
        });
      }
      return { lapsed, closed: closed ? toHold(closed) : null };
    });
    for (const end of ended.lapsed) this.notify({ accountId: end.hold.accountId, viewId: end.hold.viewId, hold: null, reason: end.reason });
    if (ended.closed) this.notify({ accountId: ended.closed.accountId, viewId: ended.closed.viewId, hold: null, reason: 'GIVE_BACK' });
    return { state: ended.closed ? 'released' : 'none' };
  }

  /** The account's active hold, or null. */
  async activeHold(accountId: string): Promise<ControlHold | null> {
    const row = await this.cloud.db.one(ACTIVE_HOLD_SQL, [accountId]);
    return row ? toHold(row) : null;
  }

  /** Moves an admin's own active hold to a reopened full view of theirs. Null when there is none to move. */
  async rebindHold(view: LiveView): Promise<ControlHold | null> {
    if (view.quality !== 'full' || view.state !== 'OPEN') return null;
    const row = await this.cloud.db.one(
      `UPDATE account_control_holds SET view_id = $3
        WHERE account_id = $1 AND staff_user_id = $2 AND ended_at IS NULL
          AND expires_at > now() AND last_input_at + make_interval(secs => idle_seconds) > now()
        RETURNING *`,
      [view.accountId, view.staffUserId, view.viewId],
    );
    return row ? toHold(row) : null;
  }

  /** Input arrived during control: the hold's idle clock restarts. False when the hold is no longer active. */
  async touch(holdId: string): Promise<boolean> {
    const row = await this.cloud.db.one(
      `UPDATE account_control_holds SET last_input_at = now()
        WHERE hold_id = $1 AND ended_at IS NULL AND expires_at > now() AND last_input_at + make_interval(secs => idle_seconds) > now()
        RETURNING hold_id`,
      [holdId],
    );
    return row !== undefined;
  }

  /** Closes lapsed holds (IDLE, MAX_DURATION) and tells the relay. Run by the relay's timers and sweep. */
  async endLapsedHolds(): Promise<number> {
    const ended = await endLapsedHolds(this.cloud.db);
    for (const end of ended) this.notify({ accountId: end.hold.accountId, viewId: end.hold.viewId, hold: null, reason: end.reason });
    return ended.length;
  }

  private notify(change: ControlChange): void {
    try {
      this.controlListener?.(change);
    } catch (err) {
      this.logger.log('error', 'take control change not passed on', { account_id: change.accountId, error: String(err) });
    }
  }

  private dropExpiredTickets(): void {
    const now = this.now();
    for (const view of this.views.values()) {
      if (view.state === 'PENDING' && view.ticketExpiresAt <= now) {
        view.state = 'ENDED';
        this.views.delete(view.viewId);
      }
    }
  }

  private auditData(view: LiveView): Record<string, unknown> {
    return { view_id: view.viewId, staff_user_id: view.staffUserId, account_id: view.accountId, device_id: view.deviceId, quality: view.quality };
  }
}

const hubs = new WeakMap<Cloud, LiveViewHub>();

export function attachLiveViews(cloud: Cloud, hub: LiveViewHub): void {
  hubs.set(cloud, hub);
}

export function detachLiveViews(cloud: Cloud, hub: LiveViewHub): void {
  if (hubs.get(cloud) === hub) hubs.delete(cloud);
}

export function liveViewHub(cloud: Cloud): LiveViewHub | undefined {
  return hubs.get(cloud);
}

/** For the heartbeat response: the views this box should stream now. Empty without a running hub. */
export function liveViewRequestsForDevice(cloud: Cloud, device: DevicePrincipal): LiveViewRequest[] {
  return hubs.get(cloud)?.requestsForDevice(device.deviceId) ?? [];
}
