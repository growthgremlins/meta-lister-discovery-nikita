// The assistant service contracts, version 1 (task ai-1-assistant-contracts). The calls the future sales AI (or an
// operator acting through the same seam) makes against one dealership: lead, inventory, CRM contact sync,
// opportunity stage, availability, slot check, booking, booking status and cancellation.
//
// Cloud only, no HTTP route. The in-cloud conversation runtime calls it through the scoped conversation principal
// (principal.ts, task ghl-13); see docs/specs/ASSISTANT_CONTRACT.md. Results are testmarket only; the fake GHL answers
// SIMULATED.
//
// The booking calls reuse the ghl-3 types from src/cloud/ghl/contracts.ts unchanged (imported, never copied).
import { z } from 'zod';
import type {
  GhlAvailabilityResult,
  GhlBookingError,
  GhlBookingErrorCode,
  GhlBookingResult,
  GhlBookingState,
  GhlBookingStatus,
  GhlCancelResult,
  GhlSlot,
  GhlSlotCheckResult,
  LeadSyncResult,
} from '../ghl/contracts.js';
import type { StageKey } from '../ghl/opportunities.js';

export type {
  GhlAvailabilityResult,
  GhlBookingError,
  GhlBookingErrorCode,
  GhlBookingResult,
  GhlBookingState,
  GhlBookingStatus,
  GhlCancelResult,
  GhlSlot,
  GhlSlotCheckResult,
  LeadSyncResult,
  StageKey,
};

export const ASSISTANT_CONTRACT_VERSION = 1 as const;

const Id = z.string().min(1).max(100);
const RequestId = z.string().trim().min(1).max(120);
const Version = z.literal(ASSISTANT_CONTRACT_VERSION);

// ---- the principal ----

/**
 * Who is calling, explicit on every service: the tenant and dealership the call is scoped to, whether the AI or an
 * operator acts, and a reference (a conversation or session id) recorded as the approval reference of a booking and in
 * the audit actor. Every object outside this dealership answers NOT_FOUND.
 */
export const AssistantPrincipalSchema = z
  .object({
    tenantId: Id,
    dealershipId: Id,
    actor: z.enum(['ai', 'operator']),
    ref: z.string().trim().min(1).max(80),
  })
  .strict();
export type AssistantPrincipal = z.infer<typeof AssistantPrincipalSchema>;

// ---- errors ----

/** The assistant layer's own errors. The booking calls add the ghl-3 GhlBookingErrorCode union. */
export type AssistantErrorCode =
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_VERSION'
  | 'NOT_FOUND'
  | 'STAGE_NOT_SUPPORTED'
  /** The conversation principal has no such call (ghl-13). */
  | 'NOT_ALLOWED'
  /** A booking through the conversation principal names no buyer message that agreed to the slot (ghl-13). */
  | 'AGREEMENT_REQUIRED'
  /** The agreement message is not a buyer (IN) message of the lead's own thread (ghl-13). */
  | 'AGREEMENT_INVALID'
  /** The agreement message already approved a booking of another slot (ghl-13). */
  | 'AGREEMENT_SLOT_MISMATCH'
  /** A write for a lead that is not testmarket while real-customer writes are off (D31, ghl-13). */
  | 'REAL_TRAFFIC_DISABLED';

export interface AssistantError {
  contractVersion: 1;
  ok: false;
  error: { code: AssistantErrorCode; message?: string };
}

// ---- shared views ----

/** A vehicle as the assistant sees it: price in whole-dollar cents, mileage, key specs and its live listing URL. */
export interface AssistantVehicle {
  vehicleId: string;
  title: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  vin: string;
  stockNumber: string;
  priceCents: number;
  /** null: the dealership lists no mileage for this vehicle (a new vehicle). Never 0 in its place. */
  mileage: number | null;
  status: 'IN_STOCK' | 'SOLD';
  /** The newest LIVE listing's URL in this dealership, or null when none is live. */
  listingUrl: string | null;
  /** From the vehicle's newest inventory record, only when observed on the source (ai-7); null or absent when not on file. */
  condition?: 'NEW' | 'USED' | 'CERTIFIED' | null;
  exteriorColor?: string | null;
  interiorColor?: string | null;
}

// ---- 1. lead lookup ----

export const LeadLookupRequestSchema = z.union([
  z.object({ contractVersion: Version, leadId: Id }).strict(),
  z.object({ contractVersion: Version, conversation: z.object({ accountId: Id, externalThreadId: z.string().min(1).max(200) }).strict() }).strict(),
]);
export type LeadLookupRequest = z.infer<typeof LeadLookupRequestSchema>;

export type LeadLookupResult =
  | {
      contractVersion: 1;
      ok: true;
      lead: { leadId: string; status: string; accountId: string; platform: string; externalThreadId: string; buyerHandle: string | null; createdAt: string };
      vehicle: AssistantVehicle | null;
      attribution: { listingId: string | null; externalListingId: string | null; listingUrl: string | null; accountId: string; platform: string };
      /** The lead's GHL sync state (ghl-2). */
      crm: LeadSyncResult;
      /** Whether a phone or email is on file; the facts themselves are not returned (data minimisation). */
      contact: { hasPhone: boolean; hasEmail: boolean };
    }
  | AssistantError;

// ---- 2. inventory lookup ----

export const INVENTORY_MAX_LIMIT = 50;

export const InventoryFilterSchema = z
  .object({
    make: z.string().trim().min(1).max(60).optional(),
    model: z.string().trim().min(1).max(60).optional(),
    yearMin: z.number().int().min(1900).max(2100).optional(),
    yearMax: z.number().int().min(1900).max(2100).optional(),
    maxPriceCents: z.number().int().min(0).optional(),
    maxMileage: z.number().int().min(0).optional(),
  })
  .strict();

export const InventoryLookupRequestSchema = z
  .object({
    contractVersion: Version,
    /** One vehicle by id (any status, its own dealership only). Not combined with a filter. */
    vehicleId: Id.optional(),
    filter: InventoryFilterSchema.optional(),
    limit: z.number().int().min(1).max(INVENTORY_MAX_LIMIT).default(20),
  })
  .strict()
  .refine((r) => !(r.vehicleId !== undefined && r.filter !== undefined), { message: 'vehicleId and filter are exclusive' });
export type InventoryLookupRequest = z.input<typeof InventoryLookupRequestSchema>;

export type InventoryLookupResult = { contractVersion: 1; ok: true; vehicles: AssistantVehicle[]; truncated: boolean } | AssistantError;

// ---- 3. CRM contact sync status and request (the ghl-2 boundary) ----

export const ContactSyncStatusRequestSchema = z.object({ contractVersion: Version, leadId: Id }).strict();
export type ContactSyncStatusRequest = z.infer<typeof ContactSyncStatusRequestSchema>;

/**
 * Contact facts the assistant may supply. Each must come from a buyer message of the lead's own thread (messageId);
 * staff-supplied facts are an operator-console path, not this one.
 */
export const ContactSyncRequestSchema = z
  .object({
    contractVersion: Version,
    leadId: Id,
    requestId: RequestId,
    contact: z
      .object({
        displayName: z.string().optional(),
        phoneE164: z.string().optional(),
        email: z.string().optional(),
        messageId: z.string().min(1).max(100),
      })
      .strict()
      .optional(),
    /**
     * Complete the sync within this call (#361): when the lead's GHL contact create is waiting to be sent, drive it for a
     * few seconds (as a booking drives its own operation), so a booking can follow in the same turn.
     */
    complete: z.boolean().optional(),
  })
  .strict();
export type ContactSyncRequest = z.infer<typeof ContactSyncRequestSchema>;

export type ContactSyncResult = { contractVersion: 1; ok: true; leadId: string; sync: LeadSyncResult } | AssistantError;

// ---- 4. opportunity stage ----

/** The stage keys GHL knows. Only ENGAGED may be requested; the booking stages follow ghl-3 booking events. */
export const OPPORTUNITY_STAGES = ['NEW_LEAD', 'ENGAGED', 'APPOINTMENT_BOOKED', 'APPOINTMENT_COMPLETED'] as const satisfies readonly StageKey[];
export const REQUESTABLE_STAGES: readonly StageKey[] = ['ENGAGED'];

export const OpportunityStageRequestSchema = z.object({ contractVersion: Version, leadId: Id, stage: z.enum(OPPORTUNITY_STAGES), requestId: RequestId }).strict();
export type OpportunityStageRequest = z.infer<typeof OpportunityStageRequestSchema>;

export type OpportunityStageResult =
  | {
      contractVersion: 1;
      ok: true;
      leadId: string;
      stage: 'ENGAGED';
      /** The furthest stage recorded for the lead after the call, or null when GHL holds no row for it. */
      reachedStage: StageKey | null;
      sync: LeadSyncResult;
    }
  | AssistantError;

// ---- 5. availability, slot check, booking, status, cancellation (ghl-3 types) ----

export const AvailabilityRequestSchema = z.object({ contractVersion: Version, leadId: Id.optional() }).strict();
export type AvailabilityRequest = z.infer<typeof AvailabilityRequestSchema>;
export type AvailabilityResult = GhlAvailabilityResult | AssistantError;

/** leadId (optional): check on the calendar of the lead's account when one is mapped (ghl-13). */
export const SlotCheckRequestSchema = z.object({ contractVersion: Version, slotStart: z.string().min(1).max(64), leadId: Id.optional() }).strict();
export type SlotCheckRequest = z.infer<typeof SlotCheckRequestSchema>;
export type SlotCheckResult = GhlSlotCheckResult | AssistantError;

/**
 * approvedBy and approvalRef come from the principal, never from the request. agreement (ghl-13): the buyer message
 * (IN, the lead's own thread) that agreed to this exact slot; it becomes the approval reference `msg:<messageId>`.
 * The conversation principal requires it.
 */
export const BookingRequestSchema = z
  .object({
    contractVersion: Version,
    leadId: Id,
    slotStart: z.string().min(1).max(64),
    requestId: RequestId,
    agreement: z.object({ messageId: Id }).strict().optional(),
  })
  .strict();
export type BookingRequest = z.infer<typeof BookingRequestSchema>;
export type BookingResult = GhlBookingResult | AssistantError;

export const BookingStatusRequestSchema = z.object({ contractVersion: Version, leadId: Id.optional(), requestId: RequestId.optional() }).strict();
export type BookingStatusRequest = z.infer<typeof BookingStatusRequestSchema>;
export type BookingStatusResult = ({ ok: true } & GhlBookingStatus) | AssistantError;

export const CancelBookingRequestSchema = z.object({ contractVersion: Version, ghlEventId: Id }).strict();
export type CancelBookingRequest = z.infer<typeof CancelBookingRequestSchema>;
export type CancelBookingResult = GhlCancelResult | AssistantError;
