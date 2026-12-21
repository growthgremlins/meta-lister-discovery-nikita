// The lead-to-GHL boundary (task ghl-2; contract version 1). The only way a lead reaches GHL: requestLeadSync queues
// the lead's sync on its dealership's link, getLeadSyncStatus reads it back. Neither touches the inbox code or the
// leads table; they read leads, accounts, vehicles, listings and messages and write only ghl_lead_sync (and, through
// the ledger, ghl_operations).
//
// The program rules, checked here in this order before anything is written:
//   - the tenant and dealership own the lead (anything else answers 404);
//   - the platform wall (pilot-leads.ts): a lead of a testmarket account; or, only while the cloud runs with
//     META_LISTER_GHL_PILOT_LEADS=enabled (ghl-14), a lead of a facebook_marketplace account on the pil-4a pilot list
//     that is READY and belongs to the lead's own tenant and dealership. Every other lead is refused on every link,
//     whatever its mode, and nothing is written. No link mode opens the wall, and none may be added;
//   - the dealership has a link; a production link never takes a lead (SYNTHETIC_ONLY is for operator subjects);
//   - GHL is enabled, the link is ACTIVE and its write mode is TESTMARKET;
//   - the lead is not NEEDS_REVIEW;
//   - the link maps the lead-ref field, the pipeline and the "new lead" stage (else NEEDS_CONFIGURATION, nothing sent);
//   - the lead has a phone or an email (else NEEDS_CONTACT_INFO; nothing is ever invented).
// Requests dedupe by request id and by lead: a repeated request returns the current status and prepares nothing new.
import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { listingTitle } from '../services/vehicles.js';
import { facebookPostingOnSql } from '../services/facebook-posting.js';
import { platformWallAdmits } from './pilot-leads.js';
import { assertTenantAccess, audit, iso, notFound, parseOr400 } from '../services/util.js';
import { advanceLead, E164, EMAIL, normalizeEmail } from './contacts.js';
import type { LinkRow } from './links.js';
import { recordStageEvent } from './opportunities.js';

export const GHL_CONTRACT_VERSION = 1 as const;

export type LeadSyncTrigger = 'MANUAL' | 'ENGAGED' | 'BOOKING';

export type LeadSyncActor = { type: 'staff'; staff: StaffPrincipal } | { type: 'system'; id: string };

const Provenance = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), messageId: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal('staff') }).strict(),
]);

const ContactFacts = z
  .object({
    displayName: z.string().trim().min(1).max(200).optional(),
    phoneE164: z.string().regex(E164, 'phoneE164 must be E.164, such as +15555550123').optional(),
    email: z.string().trim().max(254).regex(EMAIL, 'email is not an address').optional(),
    provenance: Provenance,
  })
  .strict()
  .refine((c) => c.displayName !== undefined || c.phoneE164 !== undefined || c.email !== undefined, { message: 'contact needs at least one fact' });

const Id = z.string().min(1).max(100);

export const LeadSyncRequestSchema = z
  .object({
    contractVersion: z.literal(GHL_CONTRACT_VERSION).optional(),
    tenantId: Id,
    dealershipId: Id,
    leadId: Id,
    trigger: z.enum(['MANUAL', 'ENGAGED', 'BOOKING']),
    contact: ContactFacts.optional(),
    requestId: z.string().min(1).max(120),
  })
  .strict();
export type LeadSyncRequest = z.input<typeof LeadSyncRequestSchema>;

export const LeadRefSchema = z.object({ contractVersion: z.literal(GHL_CONTRACT_VERSION).optional(), tenantId: Id, dealershipId: Id, leadId: Id }).strict();
export type LeadRef = z.input<typeof LeadRefSchema>;

export type LeadSyncResult = { contractVersion: 1; leadId: string } & (
  | { status: 'QUEUED'; waiting?: string }
  | { status: 'SYNCED'; contactId: string; opportunityId: string; staffOwned?: boolean }
  | { status: 'NEEDS_CONTACT_INFO'; missing: string[] }
  | { status: 'NEEDS_CONFIGURATION'; missing: string[] }
  | { status: 'DISABLED'; reason: string }
  | { status: 'REFUSED_ENVIRONMENT'; reason: string }
  | { status: 'UNKNOWN'; reason?: string }
  | { status: 'FAILED'; reason: string }
  | { status: 'NOT_REQUESTED' }
);

/** A read-only view of a lead for GHL work (spec 8.3). Contact facts are the ones staff or the buyer supplied. */
export interface GhlLeadView {
  contractVersion: 1;
  tenantId: string;
  dealershipId: string;
  leadId: string;
  accountId: string;
  platform: string;
  listingId: string | null;
  externalListingId: string | null;
  listingUrl: string | null;
  vehicle: { vehicleId: string; title: string; stockNumber: string | null; vin: string | null } | null;
  buyerHandle: string | null;
  externalThreadId: string;
  contact: { displayName: string | null; phoneE164: string | null; email: string | null; provenance: 'message' | 'staff' | null; suppliedAt: string | null } | null;
  leadStatus: string;
  ghl: LeadSyncResult;
}

export interface LeadRow {
  lead_id: string;
  tenant_id: string;
  dealership_id: string;
  account_id: string;
  external_thread_id: string;
  external_listing_id: string | null;
  listing_id: string | null;
  vehicle_id: string | null;
  buyer_handle: string | null;
  status: string;
  platform: string;
  /** The lead's account status (READY, NEEDS_ATTENTION, ...): the pilot door of the platform wall needs READY. */
  account_status: string;
  /** The account's Facebook posting switch (D47): the pilot door of the platform wall needs it on. */
  facebook_posting: boolean;
}

interface SyncRow {
  lead_id: string;
  link_id: string;
  status: string;
  buyer_display_name: string | null;
  buyer_phone_e164: string | null;
  buyer_email: string | null;
  source_message_id: string | null;
  contact_facts_by: string | null;
  contact_facts_at: unknown;
  facts_request_id: string | null;
  sync_request_id: string | null;
  last_error_code: string | null;
  ghl_contact_id: string | null;
  ghl_opportunity_id: string | null;
  details: Record<string, unknown>;
}

export const actorAudit = (actor: LeadSyncActor) =>
  actor.type === 'staff' ? { actorType: 'staff', actorId: actor.staff.userId } : { actorType: 'system', actorId: actor.id.slice(0, 100) };

export async function loadLead(db: Db, actor: LeadSyncActor, ref: { tenantId: string; dealershipId: string; leadId: string }): Promise<LeadRow> {
  if (actor.type === 'staff') assertTenantAccess(actor.staff, ref.tenantId);
  const lead = await db.one<LeadRow>(
    `SELECT l.lead_id, l.tenant_id, l.dealership_id, l.account_id, l.external_thread_id, l.external_listing_id, l.listing_id,
            l.vehicle_id, l.buyer_handle, l.status, a.platform, a.status AS account_status,
            ${facebookPostingOnSql('a')} AS facebook_posting
       FROM leads l JOIN accounts a ON a.account_id = l.account_id AND a.dealership_id = l.dealership_id AND a.tenant_id = l.tenant_id
      WHERE l.lead_id = $1 AND l.tenant_id = $2 AND l.dealership_id = $3`,
    [ref.leadId, ref.tenantId, ref.dealershipId],
  );
  if (!lead) throw notFound();
  return lead;
}

export async function dealershipLink(db: Db, lead: Pick<LeadRow, 'tenant_id' | 'dealership_id'>): Promise<LinkRow | null> {
  return (
    (await db.one<LinkRow>(`SELECT * FROM ghl_location_links WHERE tenant_id = $1 AND dealership_id = $2 AND state <> 'DISABLED' ORDER BY created_at DESC LIMIT 1`, [
      lead.tenant_id,
      lead.dealership_id,
    ])) ?? null
  );
}

/** The account facts the platform wall reads, from a lead loaded through its own tenant and dealership. */
export const wallAccount = (lead: LeadRow) => ({ platform: lead.platform, account_id: lead.account_id, account_status: lead.account_status, facebook_posting: lead.facebook_posting });

const base = (leadId: string) => ({ contractVersion: GHL_CONTRACT_VERSION, leadId });

/** The link fields a lead sync needs; missing ones make the lead NEEDS_CONFIGURATION and nothing is sent. */
export function missingLeadConfig(link: LinkRow): string[] {
  return [
    ...(!link.lead_ref_custom_field_id ? ['lead_ref_custom_field_id'] : []),
    ...(!link.pipeline_id ? ['pipeline_id'] : []),
    ...(!link.stage_new_lead_id ? ['stage_new_lead_id'] : []),
  ];
}

/**
 * The checks every lead request passes before anything is written: the platform wall, the link, the program rules
 * and the lead status. A refusal result, or the link to use.
 */
function gate(cloud: Cloud, lead: LeadRow, link: LinkRow | null): LeadSyncResult | LinkRow {
  // The platform wall: no real Marketplace lead goes to GHL, on any link, in any mode, except a listed READY Facebook
  // pilot lead while META_LISTER_GHL_PILOT_LEADS=enabled (pilot-leads.ts). The link checks below still apply to it.
  if (platformWallAdmits(cloud, wallAccount(lead)) === null) return { ...base(lead.lead_id), status: 'REFUSED_ENVIRONMENT', reason: 'PLATFORM_NOT_TESTMARKET' };
  if (!link) return { ...base(lead.lead_id), status: 'NEEDS_CONFIGURATION', missing: ['ghl_link'] };
  if (link.environment !== 'sandbox') return { ...base(lead.lead_id), status: 'REFUSED_ENVIRONMENT', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' };
  if (!cloud.ghl) return { ...base(lead.lead_id), status: 'DISABLED', reason: 'GHL_DISABLED' };
  if (link.state !== 'ACTIVE') return { ...base(lead.lead_id), status: 'DISABLED', reason: 'LINK_NOT_ACTIVE' };
  if (link.write_mode !== 'TESTMARKET') return { ...base(lead.lead_id), status: 'DISABLED', reason: `WRITE_MODE_${link.write_mode}` };
  return link;
}

/** The result a lead sync row stands for. */
export function resultOf(row: SyncRow | null, leadId: string): LeadSyncResult {
  const b = base(leadId);
  if (!row) return { ...b, status: 'NOT_REQUESTED' };
  const missing = Array.isArray(row.details?.['missing']) ? (row.details['missing'] as unknown[]).filter((m): m is string => typeof m === 'string') : [];
  switch (row.status) {
    case 'SYNCED':
    case 'STAFF_OWNED':
      if (row.ghl_contact_id && row.ghl_opportunity_id) {
        return { ...b, status: 'SYNCED', contactId: row.ghl_contact_id, opportunityId: row.ghl_opportunity_id, ...(row.status === 'STAFF_OWNED' ? { staffOwned: true } : {}) };
      }
      return { ...b, status: 'QUEUED' };
    case 'QUEUED':
    case 'IN_PROGRESS':
      return { ...b, status: 'QUEUED', ...(row.last_error_code ? { waiting: row.last_error_code } : {}) };
    case 'NEEDS_CONTACT_INFO':
      return { ...b, status: 'NEEDS_CONTACT_INFO', missing: missing.length > 0 ? missing : ['phone_or_email'] };
    case 'NEEDS_CONFIGURATION':
      return { ...b, status: 'NEEDS_CONFIGURATION', missing };
    case 'UNKNOWN':
      return { ...b, status: 'UNKNOWN', ...(row.last_error_code ? { reason: row.last_error_code } : {}) };
    case 'FAILED':
      return { ...b, status: 'FAILED', reason: row.last_error_code ?? 'FAILED' };
    default:
      return { ...b, status: 'NOT_REQUESTED' };
  }
}

/**
 * A NEEDS_REVIEW lead whose conversation was paused only because a booking found no GHL contact (the old booking order,
 * before #361): the contact sync that pause asked for must not be refused because of it.
 */
async function pausedOnlyForContact(db: Db, lead: LeadRow): Promise<boolean> {
  const last = await db.one<{ action: string; data: { reason?: unknown } }>(
    `SELECT action, data FROM audit_events WHERE tenant_id = $1 AND target = $2
       AND action IN ('ASSISTANT_CONVERSATION_PAUSED', 'ASSISTANT_CONVERSATION_RESUMED')
     ORDER BY at DESC, audit_id DESC LIMIT 1`,
    [lead.tenant_id, lead.lead_id],
  );
  return last?.action === 'ASSISTANT_CONVERSATION_PAUSED' && last.data?.reason === 'BOOKING_NEEDS_CONTACT_INFO';
}

/**
 * The lead's contact create that is waiting to be sent (PREPARED) on its dealership's link, for a caller that drives it
 * within its own turn (#361: the conversation books right after the buyer's phone arrives). Null when there is none.
 */
export async function pendingLeadContactOp(cloud: Cloud, actor: LeadSyncActor, ref: { tenantId: string; dealershipId: string; leadId: string }): Promise<string | null> {
  const lead = await loadLead(cloud.db, actor, ref);
  const link = await dealershipLink(cloud.db, lead);
  if (!link) return null;
  const op = await cloud.db.one<{ ghl_op_id: string }>(
    `SELECT ghl_op_id FROM ghl_operations WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND kind = 'CONTACT_CREATE'
        AND subject_kind = 'LEAD' AND subject_ref = $4 AND state = 'PREPARED' ORDER BY created_at DESC LIMIT 1`,
    [lead.tenant_id, lead.dealership_id, link.link_id, lead.lead_id],
  );
  return op?.ghl_op_id ?? null;
}

/**
 * Queues the sync of one lead to its dealership's GHL link (contract version 1). Never sends anything itself: the
 * ledger runner does, after its reconcile-first read.
 */
export async function requestLeadSync(cloud: Cloud, actor: LeadSyncActor, input: unknown): Promise<LeadSyncResult> {
  const req = parseOr400(LeadSyncRequestSchema, input);
  const lead = await loadLead(cloud.db, actor, req);
  const gated = gate(cloud, lead, await dealershipLink(cloud.db, lead));
  if (!('link_id' in gated)) {
    await audit(cloud.db, { tenantId: lead.tenant_id, ...actorAudit(actor), action: 'GHL_LEAD_SYNC_REFUSED', target: lead.lead_id, data: { trigger: req.trigger, status: gated.status, reason: 'reason' in gated ? gated.reason : undefined } });
    return gated;
  }
  const link = gated;
  if (lead.status === 'NEEDS_REVIEW' && !(await pausedOnlyForContact(cloud.db, lead))) return { ...base(lead.lead_id), status: 'FAILED', reason: 'LEAD_NEEDS_REVIEW' };
  if (req.contact?.provenance.kind === 'staff' && actor.type !== 'staff') throw new HttpError(400, 'INVALID_PROVENANCE', 'staff provenance needs a staff caller');
  if (req.contact?.provenance.kind === 'message') {
    const msg = await cloud.db.one<{ message_id: string }>(
      `SELECT message_id FROM messages WHERE message_id = $1 AND tenant_id = $2 AND dealership_id = $3 AND account_id = $4
          AND external_thread_id = $5 AND direction = 'IN'`,
      [req.contact.provenance.messageId, lead.tenant_id, lead.dealership_id, lead.account_id, lead.external_thread_id],
    );
    if (!msg) throw new HttpError(400, 'INVALID_PROVENANCE', "the provenance message is not a buyer message of this lead's thread");
  }

  return cloud.db.tx(async (tx) => {
    await tx.query(
      `INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (lead_id, link_id) DO NOTHING`,
      [lead.lead_id, link.link_id, lead.tenant_id, lead.dealership_id, link.ghl_location_id, link.environment],
    );
    let row = (await tx.one<SyncRow>('SELECT * FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2 FOR UPDATE', [lead.lead_id, link.link_id]))!;
    // Dedupe by request id: the same request again changes nothing.
    if (row.sync_request_id === req.requestId) return resultOf(row, lead.lead_id);

    const changes: string[] = [];
    if (req.contact && row.facts_request_id !== req.requestId) {
      const c = req.contact;
      await tx.query(
        `UPDATE ghl_lead_sync SET buyer_display_name = $3, buyer_phone_e164 = $4, buyer_email = $5, source_message_id = $6,
                contact_facts_by = $7, contact_facts_at = now(), facts_request_id = $8, updated_at = now()
          WHERE lead_id = $1 AND link_id = $2`,
        [
          lead.lead_id,
          link.link_id,
          c.displayName ?? null,
          c.phoneE164 ?? null,
          c.email ? normalizeEmail(c.email) : null,
          c.provenance.kind === 'message' ? c.provenance.messageId : null,
          c.provenance.kind === 'staff' && actor.type === 'staff' ? actor.staff.userId : null,
          req.requestId,
        ],
      );
      changes.push(...(c.displayName ? ['display_name'] : []), ...(c.phoneE164 ? ['phone'] : []), ...(c.email ? ['email'] : []));
    }

    const missing = missingLeadConfig(link);
    const facts = (await tx.one<SyncRow>('SELECT * FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.lead_id, link.link_id]))!;
    const final = facts.status === 'SYNCED' || facts.status === 'STAFF_OWNED';
    const status = missing.length > 0 ? 'NEEDS_CONFIGURATION' : !facts.buyer_phone_e164 && !facts.buyer_email && !facts.ghl_contact_id ? 'NEEDS_CONTACT_INFO' : 'QUEUED';
    const details = status === 'NEEDS_CONFIGURATION' ? { missing } : status === 'NEEDS_CONTACT_INFO' ? { missing: ['phone_or_email'] } : { missing: [] };
    await tx.query(
      `UPDATE ghl_lead_sync SET status = $3, sync_request_id = $4, requested_by = $5, requested_at = now(),
              last_error_code = CASE WHEN $3 = 'QUEUED' THEN last_error_code ELSE NULL END,
              details = details || $6::jsonb || CASE WHEN $7::text = 'ENGAGED' THEN jsonb_build_object('engaged_trigger_at', now()) ELSE '{}'::jsonb END,
              updated_at = now()
        WHERE lead_id = $1 AND link_id = $2`,
      [lead.lead_id, link.link_id, final && status === 'QUEUED' ? facts.status : status, req.requestId, actor.type === 'staff' ? actor.staff.userId : null, JSON.stringify(details), req.trigger],
    );
    if (status === 'QUEUED') {
      if (req.trigger === 'ENGAGED') await recordStageEvent(tx, link, lead.lead_id, 'ENGAGED', `engaged:${req.requestId}`);
      await advanceLead(tx, cloud, link, lead.lead_id);
    }
    row = (await tx.one<SyncRow>('SELECT * FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.lead_id, link.link_id]))!;
    const result = resultOf(row, lead.lead_id);
    await audit(tx, {
      tenantId: lead.tenant_id,
      ...actorAudit(actor),
      action: 'GHL_LEAD_SYNC_REQUESTED',
      target: lead.lead_id,
      data: {
        trigger: req.trigger,
        link_id: link.link_id,
        status: result.status,
        facts_set: changes,
        ...(platformWallAdmits(cloud, wallAccount(lead)) === 'pilot' ? { platform_wall: 'PILOT_ACCOUNT' } : {}),
      },
    });
    return result;
  });
}

/** The lead's GHL view: attribution, the supplied contact facts and the sync status (contract version 1). */
export async function getLeadSyncStatus(cloud: Cloud, actor: LeadSyncActor, input: unknown): Promise<GhlLeadView> {
  const ref = parseOr400(LeadRefSchema, input);
  const lead = await loadLead(cloud.db, actor, ref);
  const link = await dealershipLink(cloud.db, lead);
  const row = link ? ((await cloud.db.one<SyncRow>('SELECT * FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.lead_id, link.link_id])) ?? null) : null;
  const gated = gate(cloud, lead, link);
  const ghl = platformWallAdmits(cloud, wallAccount(lead)) === null || !link || link.environment !== 'sandbox' ? (gated as LeadSyncResult) : resultOf(row, lead.lead_id);
  const v = lead.vehicle_id
    ? await cloud.db.one<Record<string, unknown>>('SELECT vehicle_id, year, make, model, trim, stock_number, vin FROM vehicles WHERE vehicle_id = $1 AND dealership_id = $2', [lead.vehicle_id, lead.dealership_id])
    : undefined;
  const li = lead.listing_id
    ? await cloud.db.one<{ external_url: string | null }>('SELECT external_url FROM listings WHERE listing_id = $1 AND dealership_id = $2', [lead.listing_id, lead.dealership_id])
    : undefined;
  return {
    contractVersion: GHL_CONTRACT_VERSION,
    tenantId: lead.tenant_id,
    dealershipId: lead.dealership_id,
    leadId: lead.lead_id,
    accountId: lead.account_id,
    platform: lead.platform,
    listingId: lead.listing_id,
    externalListingId: lead.external_listing_id,
    listingUrl: li?.external_url ?? null,
    vehicle: v
      ? { vehicleId: String(v['vehicle_id']), title: listingTitle(v), stockNumber: (v['stock_number'] as string | null) ?? null, vin: (v['vin'] as string | null) ?? null }
      : null,
    buyerHandle: lead.buyer_handle,
    externalThreadId: lead.external_thread_id,
    contact:
      row && (row.buyer_display_name || row.buyer_phone_e164 || row.buyer_email)
        ? {
            displayName: row.buyer_display_name,
            phoneE164: row.buyer_phone_e164,
            email: row.buyer_email,
            provenance: row.source_message_id ? 'message' : row.contact_facts_by ? 'staff' : null,
            suppliedAt: row.contact_facts_at ? iso(row.contact_facts_at) : null,
          }
        : null,
    leadStatus: lead.status,
    ghl,
  };
}

// ---- Booking (task ghl-3; contract version 1). Implemented in booking.ts. SIMULATED, testmarket only. ----

/** One bookable time: the stable id, ISO start and end with their own offsets, and display text in the location zone. */
export interface GhlSlot {
  slotId: string;
  start: string;
  end: string;
  display: string;
}

export type GhlBookingErrorCode =
  | 'NOT_CONFIGURED'
  | 'DISABLED'
  | 'LOCATION_MISMATCH'
  | 'TIMEZONE_MISMATCH'
  | 'SLOT_NOT_AVAILABLE'
  | 'SLOT_TAKEN'
  | 'NEEDS_CONTACT_INFO'
  | 'ALREADY_BOOKED'
  | 'IN_PROGRESS'
  | 'BOOKING_UNKNOWN'
  | 'PROVIDER_UNAVAILABLE'
  | 'REJECTED';

export interface GhlBookingError {
  contractVersion: 1;
  ok: false;
  error: { code: GhlBookingErrorCode; reason?: string; attention?: string; retryable?: boolean };
}

export interface GhlAvailabilityRequest {
  tenantId: string;
  dealershipId: string;
  leadId?: string;
  locationId?: string;
}
export type GhlAvailabilityResult = { contractVersion: 1; ok: true; timezone: string; slots: GhlSlot[] } | GhlBookingError;

export interface GhlSlotCheckRequest {
  tenantId: string;
  dealershipId: string;
  slotStart: string;
  /** The lead whose account's mapped calendar is checked (ghl-13); the link calendar when absent or unmapped. */
  leadId?: string;
}
export type GhlSlotCheckResult =
  | { contractVersion: 1; ok: true; status: 'AVAILABLE'; slot: GhlSlot }
  | { contractVersion: 1; ok: true; status: 'NOT_AVAILABLE'; alternatives: GhlSlot[] }
  | GhlBookingError;

export interface GhlBookingRequest {
  tenantId: string;
  dealershipId: string;
  leadId: string;
  slotStart: string;
  requestId: string;
  approvedBy: 'ai' | 'operator';
  approvalRef: string;
  /** The buyer message that agreed to this slot (ghl-13), recorded in the appointment's details. */
  agreementMessageId?: string;
}
export type GhlBookingResult =
  | {
      contractVersion: 1;
      ok: true;
      status: 'BOOKED';
      verified: true;
      slot: GhlSlot;
      matchBasis: string;
      /** false only when the real GHL host booked it (LIVE GHL); a simulator or the localhost fake is true. */
      simulated: boolean;
      appointmentId: string;
      ghlEventId: string;
    }
  | GhlBookingError;

export type GhlBookingState = 'REQUESTED' | 'BOOKING' | 'BOOKED' | 'SLOT_TAKEN' | 'FAILED' | 'UNKNOWN' | 'CANCELLED' | 'CLOSED';

export interface GhlBookingStatus {
  contractVersion: 1;
  bookings: { appointmentId: string; leadId: string | null; state: GhlBookingState; verified: boolean; ghlEventId: string | null; requestId: string; slot: GhlSlot; failureCode: string | null }[];
}

/** A cancel names its tenant like every other request, so a system actor is held to it as well as staff. */
export interface GhlCancelRequest {
  tenantId: string;
  dealershipId: string;
  ghlEventId: string;
}
export type GhlCancelResult = { contractVersion: 1; ok: true; status: 'CANCELLED'; appointmentId: string } | GhlBookingError;
