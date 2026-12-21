// The assistant service facade (task ai-1-assistant-contracts). One instance per principal; every call is scoped to the
// principal's tenant and dealership, and every object outside it answers NOT_FOUND, never another dealership's data.
//
// Writes go through the existing GHL services (ghl-2 lead sync, ghl-3 booking), which audit them under the system actor
// `assistant:<actor>:<ref>` and never call GHL inside a database transaction. This facade adds no write of its own.
// No HTTP route. The in-cloud conversation runtime reaches it only through the scoped conversation principal
// (principal.ts, ghl-13), which binds one conversation and requires the buyer's agreement for a booking.
import type { ZodTypeAny, output } from 'zod';
import type { Cloud } from '../context.js';
import { availability, cancelAppointment, checkSlot, drive, getBookingStatus, loadDealership } from '../ghl/booking.js';
import { parseRequestedInstant } from '../ghl/booking-ops.js';
import { bookAppointment } from '../ghl/booking.js';
import { getLeadSyncStatus, loadLead, pendingLeadContactOp, requestLeadSync, dealershipLink, type LeadSyncActor } from '../ghl/contracts.js';
import type { StageKey } from '../ghl/opportunities.js';
import { GhlRunner } from '../ghl/runner.js';
import { listingTitle } from '../services/vehicles.js';
import { iso } from '../services/util.js';
import { HttpError } from '../../shared/http.js';
import { oneLine } from './dealership-fields.js';
import {
  ASSISTANT_CONTRACT_VERSION,
  AssistantPrincipalSchema,
  AvailabilityRequestSchema,
  BookingRequestSchema,
  BookingStatusRequestSchema,
  CancelBookingRequestSchema,
  ContactSyncRequestSchema,
  ContactSyncStatusRequestSchema,
  InventoryLookupRequestSchema,
  LeadLookupRequestSchema,
  OpportunityStageRequestSchema,
  REQUESTABLE_STAGES,
  SlotCheckRequestSchema,
  type AssistantError,
  type AssistantErrorCode,
  type AssistantPrincipal,
  type AssistantVehicle,
  type AvailabilityRequest,
  type AvailabilityResult,
  type BookingRequest,
  type BookingResult,
  type BookingStatusRequest,
  type BookingStatusResult,
  type CancelBookingRequest,
  type CancelBookingResult,
  type ContactSyncRequest,
  type ContactSyncResult,
  type ContactSyncStatusRequest,
  type InventoryLookupRequest,
  type InventoryLookupResult,
  type LeadLookupRequest,
  type LeadLookupResult,
  type OpportunityStageRequest,
  type OpportunityStageResult,
  type SlotCheckRequest,
  type SlotCheckResult,
} from './contracts.js';

export interface AssistantService {
  readonly principal: AssistantPrincipal;
  lookupLead(req: LeadLookupRequest): Promise<LeadLookupResult>;
  lookupInventory(req: InventoryLookupRequest): Promise<InventoryLookupResult>;
  contactSyncStatus(req: ContactSyncStatusRequest): Promise<ContactSyncResult>;
  requestContactSync(req: ContactSyncRequest): Promise<ContactSyncResult>;
  requestOpportunityStage(req: OpportunityStageRequest): Promise<OpportunityStageResult>;
  availability(req: AvailabilityRequest): Promise<AvailabilityResult>;
  checkSlot(req: SlotCheckRequest): Promise<SlotCheckResult>;
  book(req: BookingRequest): Promise<BookingResult>;
  bookingStatus(req: BookingStatusRequest): Promise<BookingStatusResult>;
  cancelBooking(req: CancelBookingRequest): Promise<CancelBookingResult>;
}

export interface AssistantServiceOptions {
  /** The GHL runner that drives a booking or cancel to its verifying read; a fresh one per call when absent (as the API does). */
  runner?: GhlRunner;
  /** The clock for availability, slot check and booking (tests). */
  now?: () => number;
  /**
   * A booking must name the buyer message that agreed to the slot (agreement.messageId), else AGREEMENT_REQUIRED.
   * The conversation principal sets it (ghl-13); off by default, so the ai-1 behaviour is unchanged.
   */
  requireAgreement?: boolean;
}

const V = ASSISTANT_CONTRACT_VERSION;

export const assistantError = (code: AssistantErrorCode, message?: string): AssistantError => ({
  contractVersion: V,
  ok: false,
  error: message === undefined ? { code } : { code, message },
});

/** The GHL audit actor of a principal: a system actor, so the GHL services audit it and never treat it as staff. */
export const actorOf = (p: AssistantPrincipal): LeadSyncActor => ({ type: 'system', id: `assistant:${p.actor}:${p.ref}` });

class Refusal extends Error {
  constructor(readonly result: AssistantError) {
    super(result.error.code);
  }
}

function parse<S extends ZodTypeAny>(schema: S, input: unknown): output<S> {
  if (typeof input !== 'object' || input === null || (input as { contractVersion?: unknown }).contractVersion !== V) {
    throw new Refusal(assistantError('UNSUPPORTED_VERSION', `contractVersion must be ${V}`));
  }
  const r = schema.safeParse(input);
  if (!r.success) throw new Refusal(assistantError('INVALID_INPUT', r.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ')));
  return r.data;
}

const VEHICLE_COLUMNS = `v.vehicle_id, v.year, v.make, v.model, v.trim, v.vin, v.stock_number, v.price_cents, v.mileage, v.status,
  (SELECT li.external_url FROM listings li
    WHERE li.vehicle_id = v.vehicle_id AND li.tenant_id = v.tenant_id AND li.dealership_id = v.dealership_id
      AND li.status = 'LIVE' AND li.external_url IS NOT NULL
    ORDER BY li.updated_at DESC, li.listing_id LIMIT 1) AS listing_url,
  (SELECT o.normalized FROM inventory_vehicle_state s
     JOIN inventory_observations o ON o.source_id = s.source_id AND o.source_key = s.source_key AND o.tenant_id = s.tenant_id
    WHERE s.vehicle_id = v.vehicle_id AND s.tenant_id = v.tenant_id AND s.dealership_id = v.dealership_id
    ORDER BY o.observed_at DESC, o.observation_id DESC LIMIT 1) AS inventory_normalized`;

/** A field of the vehicle's newest inventory record, only when it was read from the source (ai-7: never inferred). */
function observedField(normalized: unknown, name: string): unknown {
  if (typeof normalized !== 'object' || normalized === null) return null;
  const f = (normalized as Record<string, unknown>)[name];
  if (typeof f !== 'object' || f === null) return null;
  const field = f as { provenance?: unknown; value?: unknown };
  return field.provenance === 'observed' ? (field.value ?? null) : null;
}

function observedText(normalized: unknown, name: string): string | null {
  const v = observedField(normalized, name);
  if (typeof v !== 'string') return null;
  const line = oneLine(v);
  return line === '' ? null : line;
}

function observedCondition(normalized: unknown): 'NEW' | 'USED' | 'CERTIFIED' | null {
  const v = observedField(normalized, 'condition');
  return v === 'NEW' || v === 'USED' || v === 'CERTIFIED' ? v : null;
}

function vehicleOf(r: Record<string, unknown>): AssistantVehicle {
  return {
    vehicleId: String(r['vehicle_id']),
    title: listingTitle(r),
    year: Number(r['year']),
    make: String(r['make']),
    model: String(r['model']),
    trim: String(r['trim'] ?? ''),
    vin: String(r['vin']),
    stockNumber: String(r['stock_number']),
    priceCents: Number(r['price_cents']),
    mileage: r['mileage'] === null || r['mileage'] === undefined ? null : Number(r['mileage']),
    status: r['status'] === 'SOLD' ? 'SOLD' : 'IN_STOCK',
    listingUrl: (r['listing_url'] as string | null) ?? null,
    condition: observedCondition(r['inventory_normalized']),
    exteriorColor: observedText(r['inventory_normalized'], 'exteriorColor'),
    interiorColor: observedText(r['inventory_normalized'], 'interiorColor'),
  };
}

export function createAssistantService(cloud: Cloud, rawPrincipal: AssistantPrincipal, opts: AssistantServiceOptions = {}): AssistantService {
  const principal = AssistantPrincipalSchema.parse(rawPrincipal);
  const { tenantId, dealershipId } = principal;
  const actor = actorOf(principal);
  const db = cloud.db;
  const now = () => (opts.now ? opts.now() : Date.now());
  const runner = () => opts.runner ?? new GhlRunner(cloud);

  /** Every call: the version and input first, then the principal's dealership must be in its tenant. */
  async function call<S extends ZodTypeAny, R>(schema: S, input: unknown, body: (req: output<S>) => Promise<R>): Promise<R | AssistantError> {
    try {
      const req = parse(schema, input);
      await loadDealership(db, actor, tenantId, dealershipId);
      return await body(req);
    } catch (err) {
      if (err instanceof Refusal) return err.result;
      if (err instanceof HttpError && err.status === 404) return assistantError('NOT_FOUND');
      if (err instanceof HttpError && err.status === 400) return assistantError('INVALID_INPUT', err.code === 'INVALID_INPUT' ? err.message : err.code);
      throw err;
    }
  }

  const lead = (leadId: string) => loadLead(db, actor, { tenantId, dealershipId, leadId });

  async function vehicle(vehicleId: string): Promise<AssistantVehicle | null> {
    const r = await db.one<Record<string, unknown>>(`SELECT ${VEHICLE_COLUMNS} FROM vehicles v WHERE v.vehicle_id = $1 AND v.tenant_id = $2 AND v.dealership_id = $3`, [
      vehicleId,
      tenantId,
      dealershipId,
    ]);
    return r ? vehicleOf(r) : null;
  }

  return {
    principal,

    lookupLead: (input) =>
      call(LeadLookupRequestSchema, input, async (req) => {
        let leadId: string;
        if ('leadId' in req) leadId = req.leadId;
        else {
          const hit = await db.one<{ lead_id: string }>(
            'SELECT lead_id FROM leads WHERE tenant_id = $1 AND dealership_id = $2 AND account_id = $3 AND external_thread_id = $4',
            [tenantId, dealershipId, req.conversation.accountId, req.conversation.externalThreadId],
          );
          if (!hit) return assistantError('NOT_FOUND');
          leadId = hit.lead_id;
        }
        const row = await lead(leadId);
        const created = await db.one<{ created_at: unknown }>('SELECT created_at FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND dealership_id = $3', [leadId, tenantId, dealershipId]);
        const view = await getLeadSyncStatus(cloud, actor, { contractVersion: 1, tenantId, dealershipId, leadId });
        return {
          contractVersion: V,
          ok: true as const,
          lead: {
            leadId: row.lead_id,
            status: row.status,
            accountId: row.account_id,
            platform: row.platform,
            externalThreadId: row.external_thread_id,
            buyerHandle: row.buyer_handle,
            createdAt: iso(created!.created_at),
          },
          vehicle: row.vehicle_id ? await vehicle(row.vehicle_id) : null,
          attribution: { listingId: view.listingId, externalListingId: view.externalListingId, listingUrl: view.listingUrl, accountId: row.account_id, platform: row.platform },
          crm: view.ghl,
          contact: { hasPhone: Boolean(view.contact?.phoneE164), hasEmail: Boolean(view.contact?.email) },
        };
      }),

    lookupInventory: (input) =>
      call(InventoryLookupRequestSchema, input, async (req) => {
        if (req.vehicleId !== undefined) {
          const v = await vehicle(req.vehicleId);
          return v ? { contractVersion: V, ok: true as const, vehicles: [v], truncated: false } : assistantError('NOT_FOUND');
        }
        const f = req.filter ?? {};
        const rows = await db.query<Record<string, unknown>>(
          `SELECT ${VEHICLE_COLUMNS} FROM vehicles v
            WHERE v.tenant_id = $1 AND v.dealership_id = $2 AND v.status = 'IN_STOCK'
              AND ($3::text IS NULL OR lower(v.make) = lower($3)) AND ($4::text IS NULL OR lower(v.model) = lower($4))
              AND ($5::int IS NULL OR v.year >= $5) AND ($6::int IS NULL OR v.year <= $6)
              AND ($7::bigint IS NULL OR v.price_cents <= $7) AND ($8::int IS NULL OR v.mileage <= $8)
            ORDER BY v.price_cents, v.vehicle_id LIMIT $9`,
          [tenantId, dealershipId, f.make ?? null, f.model ?? null, f.yearMin ?? null, f.yearMax ?? null, f.maxPriceCents ?? null, f.maxMileage ?? null, req.limit + 1],
        );
        return { contractVersion: V, ok: true as const, vehicles: rows.slice(0, req.limit).map(vehicleOf), truncated: rows.length > req.limit };
      }),

    contactSyncStatus: (input) =>
      call(ContactSyncStatusRequestSchema, input, async (req) => {
        const view = await getLeadSyncStatus(cloud, actor, { contractVersion: 1, tenantId, dealershipId, leadId: req.leadId });
        return { contractVersion: V, ok: true as const, leadId: req.leadId, sync: view.ghl };
      }),

    requestContactSync: (input) =>
      call(ContactSyncRequestSchema, input, async (req) => {
        const c = req.contact;
        const sync = await requestLeadSync(cloud, actor, {
          contractVersion: 1,
          tenantId,
          dealershipId,
          leadId: req.leadId,
          trigger: 'MANUAL',
          requestId: req.requestId,
          ...(c
            ? {
                contact: {
                  ...(c.displayName !== undefined ? { displayName: c.displayName } : {}),
                  ...(c.phoneE164 !== undefined ? { phoneE164: c.phoneE164 } : {}),
                  ...(c.email !== undefined ? { email: c.email } : {}),
                  provenance: { kind: 'message', messageId: c.messageId },
                },
              }
            : {}),
        });
        // #361: drive the waiting contact create within the call, as bookAppointment drives its own operation; the
        // runner's reconcile-first read and every wall still apply. The status is read again afterwards.
        if (req.complete && sync.status === 'QUEUED') {
          const opId = await pendingLeadContactOp(cloud, actor, { tenantId, dealershipId, leadId: req.leadId });
          if (opId) {
            await drive(cloud, runner(), opId);
            const view = await getLeadSyncStatus(cloud, actor, { contractVersion: 1, tenantId, dealershipId, leadId: req.leadId });
            return { contractVersion: V, ok: true as const, leadId: req.leadId, sync: view.ghl };
          }
        }
        return { contractVersion: V, ok: true as const, leadId: req.leadId, sync };
      }),

    requestOpportunityStage: (input) =>
      call(OpportunityStageRequestSchema, input, async (req) => {
        const row = await lead(req.leadId);
        if (!REQUESTABLE_STAGES.includes(req.stage)) {
          return assistantError('STAGE_NOT_SUPPORTED', `only ${REQUESTABLE_STAGES.join(', ')} may be requested; booking stages follow GHL booking events`);
        }
        const sync = await requestLeadSync(cloud, actor, { contractVersion: 1, tenantId, dealershipId, leadId: row.lead_id, trigger: 'ENGAGED', requestId: req.requestId });
        const link = await dealershipLink(db, row);
        const s = link
          ? await db.one<{ details: Record<string, unknown> }>('SELECT details FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2 AND tenant_id = $3 AND dealership_id = $4', [
              row.lead_id,
              link.link_id,
              tenantId,
              dealershipId,
            ])
          : undefined;
        const reached = s ? ((s.details?.['reached_stage'] as StageKey | undefined) ?? 'NEW_LEAD') : null;
        return { contractVersion: V, ok: true as const, leadId: row.lead_id, stage: 'ENGAGED' as const, reachedStage: reached, sync };
      }),

    availability: (input) =>
      call(AvailabilityRequestSchema, input, (req) => availability(cloud, actor, { tenantId, dealershipId, ...(req.leadId ? { leadId: req.leadId } : {}) }, { now: now() })),

    checkSlot: (input) =>
      call(SlotCheckRequestSchema, input, (req) =>
        checkSlot(cloud, actor, { tenantId, dealershipId, slotStart: req.slotStart, ...(req.leadId !== undefined ? { leadId: req.leadId } : {}) }, { now: now() }),
      ),

    book: (input) =>
      call(BookingRequestSchema, input, async (req) => {
        if (opts.requireAgreement && !req.agreement) return assistantError('AGREEMENT_REQUIRED', 'a booking names the buyer message that agreed to this slot');
        let approvalRef = principal.ref;
        if (req.agreement) {
          // The agreement is a buyer message of the lead's own thread, and one agreement approves one slot only.
          const row = await lead(req.leadId);
          const msg = await db.one<{ message_id: string }>(
            "SELECT message_id FROM messages WHERE message_id = $1 AND tenant_id = $2 AND dealership_id = $3 AND account_id = $4 AND external_thread_id = $5 AND direction = 'IN'",
            [req.agreement.messageId, row.tenant_id, row.dealership_id, row.account_id, row.external_thread_id],
          );
          if (!msg) return assistantError('AGREEMENT_INVALID', "the agreement is not a buyer message of this lead's thread");
          approvalRef = `msg:${msg.message_id}`;
          const startMs = parseRequestedInstant(req.slotStart);
          if (startMs !== null) {
            const other = await db.one<{ appointment_id: string }>(
              'SELECT appointment_id FROM ghl_appointments WHERE tenant_id = $1 AND dealership_id = $2 AND lead_id = $3 AND approval_ref = $4 AND slot_start <> $5 LIMIT 1',
              [tenantId, dealershipId, row.lead_id, approvalRef, new Date(startMs).toISOString()],
            );
            if (other) return assistantError('AGREEMENT_SLOT_MISMATCH', 'this agreement approved another slot');
          }
        }
        return bookAppointment(
          cloud,
          actor,
          {
            tenantId,
            dealershipId,
            leadId: req.leadId,
            slotStart: req.slotStart,
            requestId: req.requestId,
            approvedBy: principal.actor,
            approvalRef,
            ...(req.agreement ? { agreementMessageId: req.agreement.messageId } : {}),
          },
          { runner: runner(), now: now() },
        );
      }),

    bookingStatus: (input) =>
      call(BookingStatusRequestSchema, input, async (req) => {
        if (req.leadId !== undefined) await lead(req.leadId);
        const status = await getBookingStatus(cloud, actor, {
          tenantId,
          dealershipId,
          ...(req.leadId !== undefined ? { leadId: req.leadId } : {}),
          ...(req.requestId !== undefined ? { requestId: req.requestId } : {}),
        });
        if (req.requestId !== undefined && status.bookings.length === 0) return assistantError('NOT_FOUND');
        return { ok: true as const, ...status };
      }),

    cancelBooking: (input) => call(CancelBookingRequestSchema, input, (req) => cancelAppointment(cloud, actor, { tenantId, dealershipId, ghlEventId: req.ghlEventId }, { runner: runner() })),
  };
}
