import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { buildSoldFollowUp } from '../assistant/runtime/sold-follow-up.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { activePause } from './controls.js';
import { listingPlannerPrincipal, withSystemPilot } from './jobs.js';
import { planVehicle } from './listing-planner/planner.js';
import { insideWindows, localTime, policyWindows } from './pilot-policy.js';
import { newestThreadMessage, pausedConversation, sendDraftInTx, WAITING_STATES } from './reply-drafts.js';
import { assertTenantAccess, audit, notFound, retryOnUniqueRace } from './util.js';
import { listingTitle } from './vehicles.js';

/*
 * Mark sold (task sold-1-mark-sold-cloud, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md). SIMULATED
 * and testmarket in tests: nothing here reaches Facebook; it records rows and asks for jobs the box runs later.
 *
 *  - markVehicleSold: any staff user of the tenant records the sale (vehicle_sales, migration 0043): the vehicle turns
 *    SOLD, so the planner and auto-assign drop it, and the inventory sync keeps it SOLD while the website still shows
 *    it (applySyncedVehicleChanges). One active sale per vehicle: a second call returns the first sale. The listing's
 *    retire is asked for only by running the planner's own step for the vehicle (planVehicle, exactly as a planner run
 *    or a plan approval does): its RETIRE plan passes every gate (on a Facebook pilot account it waits for the pil-3
 *    approval). No job is written here.
 *  - In the same transaction, every other conversation about the vehicle (its leads, or leads of any of its listings,
 *    on any account of the dealership) gets one SOLD_FOLLOW_UP draft waiting on the Replies page: never the buyer's
 *    own, never a paused one, never one with no message. The text names one or two similar IN_STOCK vehicles, or only
 *    that it sold (assistant/runtime/sold-follow-up.ts). A waiting ordinary draft of that conversation turns STALE so
 *    the buyer gets one message, not two.
 *  - sendSoldFollowUps (Send all, admins): one SEND_REPLY job per draft through the one-click send path (sendDraftInTx:
 *    the pil-3 approval of the exact payload, consumed by its job), paced by the account's replies_per_hour over the
 *    last hour and its active hours. Drafts past the limit wait for the next press. Nothing is ever sent by itself,
 *    whatever the account's reply mode (AUTO too); an OFF account's drafts are refused.
 *  - undoVehicleSale: the same day (dealership time), restores IN_STOCK, skips the unsent follow-ups (SALE_UNDONE) and
 *    is recorded (undone_at, undone_by, VEHICLE_SALE_UNDONE). Sent follow-ups stay sent.
 *
 * The buyer's name as staff typed it is personal data: it lives in vehicle_sales.buyer_name only. It is never in a log,
 * an audit entry, an error message, a job payload or a message to another buyer (the follow-up checks refuse a text
 * that names it). Audit entries carry ids only.
 */

/** Longest buyer name staff may type (the column CHECK). */
export const MAX_BUYER_NAME = 120;
/** The hourly limit Send all uses on an account without a pilot reply limit (testmarket accounts). */
export const DEFAULT_FOLLOW_UPS_PER_HOUR = 5;

const isAdminRole = (staff: StaffPrincipal) => staff.role === 'platform_admin' || staff.role === 'tenant_admin';

/** The name as stored: spaces collapsed, 1..120 characters. The refusal never repeats it. */
export function buyerNameToStore(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'BAD_BUYER_NAME', 'the buyer name is required');
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean === '' || clean.length > MAX_BUYER_NAME) throw new HttpError(400, 'BAD_BUYER_NAME', `the buyer name must be 1 to ${MAX_BUYER_NAME} characters`);
  return clean;
}

export interface RetireRequest {
  /** RETIRE plans the planner queued as jobs (only when every gate allowed it). */
  queued: string[];
  /** RETIRE plans waiting (HELD: for example the pil-3 approval of a Facebook pilot account). */
  held: string[];
  /** Why the planner did not run now (it runs again on its schedule): WORK_PAUSED or PLANNER_ERROR; else null. */
  later: 'WORK_PAUSED' | 'PLANNER_ERROR' | null;
}

export interface MarkSoldResult {
  created: boolean;
  sale: Row;
  retire: RetireRequest;
  /** SOLD_FOLLOW_UP drafts of this sale. */
  follow_ups: number;
}

/** Runs the planner's own step for the vehicle (as a planner run would), so a retire passes every gate. Never throws. */
async function planAfterSale(cloud: Cloud, dealershipId: string, vehicleId: string, now: Date): Promise<RetireRequest> {
  try {
    return await retryOnUniqueRace(() =>
      cloud.db.tx(async (tx) => {
        const dealership = (await tx.one('SELECT * FROM dealerships WHERE dealership_id = $1', [dealershipId]))!;
        if ((await activePause(tx, dealership['tenant_id'], dealershipId)) !== null) return { queued: [], held: [], later: 'WORK_PAUSED' as const };
        const system = await withSystemPilot(cloud, listingPlannerPrincipal(dealership['tenant_id'], dealershipId), () => now, tx);
        const outcome = await planVehicle(tx, system, dealership, vehicleId, now);
        const retires = async (ids: string[]) =>
          ids.length === 0
            ? []
            : (await tx.query<{ plan_id: string }>("SELECT plan_id FROM listing_plans WHERE plan_id = ANY($1::text[]) AND intent = 'RETIRE' ORDER BY plan_id", [ids])).map((p) => p.plan_id);
        const held = await tx.query<{ plan_id: string }>(
          "SELECT plan_id FROM listing_plans WHERE vehicle_id = $1 AND intent = 'RETIRE' AND state = 'HELD' ORDER BY plan_id",
          [vehicleId],
        );
        return { queued: await retires(outcome.queued), held: held.map((p) => p.plan_id), later: null };
      }),
    );
  } catch {
    // The sale is recorded; the planner's next run asks for the retire. No detail is logged here (ids are in the sale).
    return { queued: [], held: [], later: 'PLANNER_ERROR' };
  }
}

/** The listing a sale is about: the vehicle's open listing, else its newest one. */
async function listingOf(tx: Db, vehicleId: string): Promise<Row | undefined> {
  return tx.one(
    `SELECT listing_id, account_id FROM listings WHERE vehicle_id = $1
     ORDER BY (status IN ('LIVE', 'PENDING_CREATE', 'RETIRING', 'UNKNOWN')) DESC, created_at DESC, listing_id DESC LIMIT 1`,
    [vehicleId],
  );
}

/**
 * Drafts one SOLD_FOLLOW_UP per other conversation about the sold vehicle. Called inside the sale's transaction.
 * Returns how many were drafted.
 */
async function draftFollowUps(tx: Db, sale: Row, vehicle: Row, buyerName: string): Promise<number> {
  const leads = await tx.query(
    `SELECT l.* FROM leads l
     WHERE l.tenant_id = $1 AND l.dealership_id = $2
       AND (l.vehicle_id = $3 OR l.listing_id IN (SELECT listing_id FROM listings WHERE vehicle_id = $3))
       AND ($4::text IS NULL OR l.lead_id <> $4)
       -- A conversation already told about an earlier (undone) sale of this vehicle is not told twice.
       AND NOT EXISTS (SELECT 1 FROM reply_drafts r JOIN vehicle_sales s ON s.sale_id = r.sale_id
                       WHERE r.lead_id = l.lead_id AND r.kind = 'SOLD_FOLLOW_UP' AND r.state = 'SENT' AND s.vehicle_id = $3)
     ORDER BY l.created_at, l.lead_id`,
    [sale['tenant_id'], sale['dealership_id'], sale['vehicle_id'], sale['buyer_lead_id']],
  );
  let drafted = 0;
  for (const lead of leads) {
    if (await pausedConversation(tx, lead)) continue;
    const anchor = await newestThreadMessage(tx, lead['account_id'], lead['external_thread_id']);
    if (!anchor) continue;
    const draft = await buildSoldFollowUp(tx, { sold: vehicle, lead, buyerName });
    const row = await tx.one(
      `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id,
                                 state, text, reason_code, kind, sale_id, anchor_external_message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'SOLD_FOLLOW_UP', $11, $12)
       ON CONFLICT DO NOTHING RETURNING draft_id`,
      [
        newId('rdr'),
        lead['tenant_id'],
        lead['dealership_id'],
        lead['account_id'],
        lead['lead_id'],
        lead['external_thread_id'],
        `sold:${sale['sale_id']}:${lead['lead_id']}`,
        draft.failure ? 'FAILED' : 'PENDING',
        draft.failure ? null : draft.text,
        draft.failure ? draft.failure.name : null,
        sale['sale_id'],
        anchor,
      ],
    );
    if (!row) continue;
    drafted++;
    // One message per buyer: an ordinary reply still waiting for this conversation no longer fits (the vehicle sold).
    await tx.query(`UPDATE reply_drafts SET state = 'STALE', updated_at = now() WHERE lead_id = $1 AND kind = 'REPLY' AND state = ANY($2::text[])`, [
      lead['lead_id'],
      [...WAITING_STATES],
    ]);
  }
  return drafted;
}

/** Records the sale of a vehicle once (see the file comment). */
export async function markVehicleSold(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { vehicleId: string; buyerName: unknown; buyerLeadId?: string | null | undefined; accountId?: string | null | undefined },
  now: Date = new Date(),
): Promise<MarkSoldResult> {
  const buyerName = buyerNameToStore(input.buyerName);
  const recorded = await retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      const vehicle = await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [input.vehicleId]);
      if (!vehicle) throw notFound('NO_SUCH_VEHICLE');
      assertTenantAccess(staff, vehicle['tenant_id']);
      const existing = await tx.one('SELECT * FROM vehicle_sales WHERE vehicle_id = $1 AND undone_at IS NULL', [input.vehicleId]);
      if (existing) {
        const n = await tx.one("SELECT count(*)::int AS n FROM reply_drafts WHERE sale_id = $1 AND kind = 'SOLD_FOLLOW_UP'", [existing['sale_id']]);
        return { created: false, sale: existing, follow_ups: Number(n?.['n'] ?? 0) };
      }
      let buyerLead: Row | undefined;
      if (input.buyerLeadId) {
        buyerLead = await tx.one('SELECT lead_id, account_id FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND dealership_id = $3', [
          input.buyerLeadId,
          vehicle['tenant_id'],
          vehicle['dealership_id'],
        ]);
        if (!buyerLead) throw new HttpError(400, 'BAD_BUYER_LEAD', 'the buyer conversation is not one of this dealership');
      }
      const listing = await listingOf(tx, input.vehicleId);
      let accountId: string | null = listing?.['account_id'] ?? buyerLead?.['account_id'] ?? null;
      if (input.accountId) {
        const account = await tx.one('SELECT account_id FROM accounts WHERE account_id = $1 AND tenant_id = $2 AND dealership_id = $3', [
          input.accountId,
          vehicle['tenant_id'],
          vehicle['dealership_id'],
        ]);
        if (!account) throw new HttpError(400, 'BAD_ACCOUNT', 'the salesperson account is not one of this dealership');
        accountId = account['account_id'];
      }
      const sale = (await tx.one(
        `INSERT INTO vehicle_sales (sale_id, tenant_id, dealership_id, vehicle_id, listing_id, account_id, buyer_name, buyer_lead_id, recorded_by, sold_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          newId('sal'),
          vehicle['tenant_id'],
          vehicle['dealership_id'],
          input.vehicleId,
          listing?.['listing_id'] ?? null,
          accountId,
          buyerName,
          buyerLead?.['lead_id'] ?? null,
          staff.userId,
          now.toISOString(),
        ],
      ))!;
      await tx.query("UPDATE vehicles SET status = 'SOLD', version = version + 1, updated_at = now() WHERE vehicle_id = $1", [input.vehicleId]);
      const followUps = await draftFollowUps(tx, sale, vehicle, buyerName);
      await audit(tx, {
        tenantId: vehicle['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'VEHICLE_MARKED_SOLD',
        target: sale['sale_id'],
        data: {
          sale_id: sale['sale_id'],
          vehicle_id: input.vehicleId,
          dealership_id: vehicle['dealership_id'],
          listing_id: sale['listing_id'],
          account_id: accountId,
          buyer_lead_id: sale['buyer_lead_id'],
          previous_status: vehicle['status'],
          follow_ups: followUps,
        },
      });
      return { created: true, sale, follow_ups: followUps };
    }),
  );
  const retire = await planAfterSale(cloud, recorded.sale['dealership_id'], input.vehicleId, now);
  return { ...recorded, retire };
}

/** Undoes a sale recorded today (dealership time): IN_STOCK again, unsent follow-ups skipped, recorded. */
export async function undoVehicleSale(
  cloud: Cloud,
  staff: StaffPrincipal,
  saleId: string,
  now: Date = new Date(),
): Promise<{ sale_id: string; vehicle_id: string; follow_ups_skipped: number; retire: RetireRequest }> {
  const done = await cloud.db.tx(async (tx) => {
    const peek = await tx.one('SELECT tenant_id, vehicle_id FROM vehicle_sales WHERE sale_id = $1', [saleId]);
    if (!peek) throw notFound('NO_SUCH_SALE');
    assertTenantAccess(staff, peek['tenant_id']);
    // Lock order as in markVehicleSold: the vehicle, then the sale.
    const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [peek['vehicle_id']]))!;
    const sale = (await tx.one('SELECT * FROM vehicle_sales WHERE sale_id = $1 FOR UPDATE', [saleId]))!;
    if (sale['undone_at'] !== null) throw new HttpError(409, 'SALE_ALREADY_UNDONE');
    const dealership = (await tx.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [sale['dealership_id']]))!;
    const tz = String(dealership['timezone'] ?? 'America/Chicago');
    if (localTime(new Date(sale['sold_at']), tz).day !== localTime(now, tz).day) throw new HttpError(409, 'UNDO_TOO_LATE', 'a sale can be undone only on the day it was recorded');
    await tx.query('UPDATE vehicle_sales SET undone_at = $2, undone_by = $3 WHERE sale_id = $1', [saleId, now.toISOString(), staff.userId]);
    if (vehicle['status'] === 'SOLD') {
      await tx.query("UPDATE vehicles SET status = 'IN_STOCK', version = version + 1, updated_at = now() WHERE vehicle_id = $1", [vehicle['vehicle_id']]);
    }
    // decided_by names a staff user (a foreign key); an undo from a salesperson's Sold page device (sold-2) leaves it
    // empty, and the device is named in vehicle_sales.undone_by and the Sold page's own audit entry.
    const skipped = await tx.query(
      `UPDATE reply_drafts SET state = 'SKIPPED', reason_code = 'SALE_UNDONE', decided_by = (SELECT user_id FROM staff_users WHERE user_id = $2), decided_at = now(), updated_at = now()
       WHERE sale_id = $1 AND state = ANY($3::text[]) RETURNING draft_id`,
      [saleId, staff.userId, [...WAITING_STATES]],
    );
    await audit(tx, {
      tenantId: sale['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'VEHICLE_SALE_UNDONE',
      target: saleId,
      data: { sale_id: saleId, vehicle_id: sale['vehicle_id'], dealership_id: sale['dealership_id'], follow_ups_skipped: skipped.length },
    });
    return { sale_id: saleId, vehicle_id: sale['vehicle_id'] as string, dealership_id: sale['dealership_id'] as string, follow_ups_skipped: skipped.length };
  });
  // The planner settles the vehicle's plans again (a waiting retire is no longer wanted), through its own gates.
  const retire = await planAfterSale(cloud, done.dealership_id, done.vehicle_id, now);
  return { sale_id: done.sale_id, vehicle_id: done.vehicle_id, follow_ups_skipped: done.follow_ups_skipped, retire };
}

export interface VehicleSale {
  sale_id: string;
  tenant_id: string;
  dealership_id: string;
  vehicle_id: string;
  vehicle_title: string;
  stock_number: string | null;
  listing_id: string | null;
  account_id: string | null;
  /** The salesperson: the selling account's display name. */
  salesperson: string | null;
  /** As staff typed it; shown to staff only, never to other buyers. */
  buyer_name: string;
  buyer_lead_id: string | null;
  recorded_by: string;
  recorded_by_email: string | null;
  sold_at: string;
  undone_at: string | null;
  follow_ups_waiting: number;
  follow_ups_sent: number;
}

const isoOrNull = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** The sales of the staff user's tenant (one dealership when given), newest first, at most 200. */
export async function listVehicleSales(cloud: Cloud, staff: StaffPrincipal, filter: { dealershipId?: string | undefined }): Promise<VehicleSale[]> {
  if (filter.dealershipId) {
    const dealership = await cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [filter.dealershipId]);
    if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
    assertTenantAccess(staff, dealership['tenant_id']);
  }
  const rows = await cloud.db.query(
    `SELECT s.*, v.year, v.make, v.model, v.trim, v.stock_number, a.display_name AS salesperson, u.email AS recorded_by_email,
            (SELECT count(*)::int FROM reply_drafts r WHERE r.sale_id = s.sale_id AND r.state = ANY($3::text[])) AS follow_ups_waiting,
            (SELECT count(*)::int FROM reply_drafts r WHERE r.sale_id = s.sale_id AND r.state = 'SENT') AS follow_ups_sent
     FROM vehicle_sales s
     JOIN vehicles v ON v.vehicle_id = s.vehicle_id
     LEFT JOIN accounts a ON a.account_id = s.account_id
     LEFT JOIN staff_users u ON u.user_id = s.recorded_by
     WHERE ($1::text IS NULL OR s.tenant_id = $1) AND ($2::text IS NULL OR s.dealership_id = $2)
     ORDER BY s.sold_at DESC, s.sale_id DESC LIMIT 200`,
    [staff.role === 'platform_admin' ? null : staff.tenantId, filter.dealershipId ?? null, [...WAITING_STATES]],
  );
  return rows.map((r) => ({
    sale_id: r['sale_id'],
    tenant_id: r['tenant_id'],
    dealership_id: r['dealership_id'],
    vehicle_id: r['vehicle_id'],
    vehicle_title: listingTitle(r),
    stock_number: r['stock_number'] ?? null,
    listing_id: r['listing_id'] ?? null,
    account_id: r['account_id'] ?? null,
    salesperson: r['salesperson'] ?? null,
    buyer_name: r['buyer_name'],
    buyer_lead_id: r['buyer_lead_id'] ?? null,
    recorded_by: r['recorded_by'],
    recorded_by_email: r['recorded_by_email'] ?? null,
    sold_at: isoOrNull(r['sold_at'])!,
    undone_at: isoOrNull(r['undone_at']),
    follow_ups_waiting: Number(r['follow_ups_waiting']),
    follow_ups_sent: Number(r['follow_ups_sent']),
  }));
}

export interface SendAllResult {
  sale_id: string;
  sent: { draft_id: string; job_id: string }[];
  /** Drafts left waiting because the account's hourly reply limit is used up or it is outside its active hours. */
  waiting_for_limit: number;
  /** Drafts whose conversation got a newer message: written again and left for a person to look at. */
  redrafted: number;
  refused: { draft_id: string; code: string }[];
}

/** What an account may still send now: its replies_per_hour minus the SEND_REPLY jobs of the last hour; 0 outside its hours. */
async function replyRoom(db: Db, accountId: string, now: Date): Promise<{ mode: string; room: number }> {
  const row = (await db.one(
    `SELECT a.reply_mode, dl.timezone, pp.account_id AS has_policy, pp.replies_per_hour, pp.active_windows, pp.active_from_minute, pp.active_to_minute,
            (SELECT count(*)::int FROM jobs j WHERE j.account_id = a.account_id AND j.kind = 'SEND_REPLY' AND j.created_at > now() - interval '1 hour') AS last_hour
     FROM accounts a JOIN dealerships dl ON dl.dealership_id = a.dealership_id
     LEFT JOIN pilot_policies pp ON pp.account_id = a.account_id
     WHERE a.account_id = $1`,
    [accountId],
  ))!;
  const perHour = row['has_policy'] && Number(row['replies_per_hour']) > 0 ? Number(row['replies_per_hour']) : DEFAULT_FOLLOW_UPS_PER_HOUR;
  // D61: replies follow no posting window (the hourly number still applies).
  return { mode: row['reply_mode'], room: Math.max(0, perHour - Number(row['last_hour'])) };
}

/**
 * Send all for one sale (admins of its tenant): each waiting follow-up through the one-click send path, one job per
 * draft, each in its own transaction, within each account's hourly reply limit. A press after the limit sends nothing
 * more and says how many wait.
 */
export async function sendSoldFollowUps(cloud: Cloud, staff: StaffPrincipal, saleId: string, now: Date = new Date()): Promise<SendAllResult> {
  const sale = await cloud.db.one('SELECT sale_id, tenant_id, undone_at FROM vehicle_sales WHERE sale_id = $1', [saleId]);
  if (!sale) throw notFound('NO_SUCH_SALE');
  assertTenantAccess(staff, sale['tenant_id']);
  if (!isAdminRole(staff)) throw new HttpError(403, 'ADMIN_ONLY');
  if (sale['undone_at'] !== null) throw new HttpError(409, 'SALE_UNDONE');
  const drafts = await cloud.db.query(
    "SELECT draft_id, account_id FROM reply_drafts WHERE sale_id = $1 AND kind = 'SOLD_FOLLOW_UP' AND state = ANY($2::text[]) ORDER BY created_at, draft_id",
    [saleId, [...WAITING_STATES]],
  );
  const result: SendAllResult = { sale_id: saleId, sent: [], waiting_for_limit: 0, redrafted: 0, refused: [] };
  const rooms = new Map<string, { mode: string; room: number }>();
  for (const d of drafts) {
    const accountId = d['account_id'] as string;
    let room = rooms.get(accountId);
    if (!room) {
      room = await replyRoom(cloud.db, accountId, now);
      rooms.set(accountId, room);
    }
    // An OFF account goes on to the send path, which refuses it (REVIEW_OFF); it uses no room.
    if (room.mode !== 'OFF' && room.room <= 0) {
      result.waiting_for_limit++;
      continue;
    }
    try {
      const outcome = await cloud.db.tx((tx) => sendDraftInTx(tx, cloud, staff, d['draft_id'], null));
      if (outcome.kind === 'redrafted') {
        result.redrafted++;
        continue;
      }
      // Only a hand-written reply to a booking proposal (#482) ends 'stale'; the stored follow-up text never does.
      if (outcome.kind === 'stale') {
        result.refused.push({ draft_id: d['draft_id'], code: 'DRAFT_STALE' });
        continue;
      }
      result.sent.push({ draft_id: outcome.draft_id, job_id: outcome.job_id });
      if (outcome.created) room.room--;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      result.refused.push({ draft_id: d['draft_id'], code: err.code });
    }
  }
  return result;
}
