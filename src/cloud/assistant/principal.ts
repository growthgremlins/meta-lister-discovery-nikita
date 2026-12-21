// The scoped conversation principal (task ghl-13): what the in-cloud conversation runtime holds while it works one
// buyer conversation. It is bound to one tenant, one dealership and one conversation (the account and its external
// thread id, which resolve to one lead), and can make only the assistant facade's calls, for that lead only.
//
// - Opening it resolves the thread to its lead; another dealership, tenant, account or thread answers NOT_FOUND.
// - Every call names the bound lead or none (filled in); another lead, and any object of it, answers NOT_FOUND.
// - Any name outside the facade answers NOT_ALLOWED. The object is frozen and holds no Cloud, database or GHL client.
// - A booking needs the buyer message that agreed to the exact slot (requireAgreement); it becomes the approval
//   reference `msg:<messageId>`, and one agreement approves one slot.
// - Audited as the system actor `assistant:ai:conv:<leadId>` by the GHL services it calls.
// - Real-customer writes (D31): a write for a lead that is not testmarket answers REAL_TRAFFIC_DISABLED before any
//   read of GHL or any row, unless realCustomerWrites is on. Off by default; the conversation runtime sets it on
//   only with META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES=enabled (owner decision D66, 2026-12-04). Even on, the GHL
//   walls below (testmarket leads only, sandbox links only) still refuse: this task opens no real traffic.
//
// No HTTP route: the conversation runtime runs inside the cloud process and calls this in process. A route would need
// a service credential and its own authentication decision (docs/specs/ASSISTANT_CONTRACT.md); none is needed here.
import { z } from 'zod';
import type { Cloud } from '../context.js';
import { loadDealership } from '../ghl/booking.js';
import { actorAudit, loadLead } from '../ghl/contracts.js';
import type { GhlRunner } from '../ghl/runner.js';
import { audit } from '../services/util.js';
import { HttpError } from '../../shared/http.js';
import {
  type AssistantError,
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
  type LeadLookupResult,
  type OpportunityStageRequest,
  type OpportunityStageResult,
  type SlotCheckRequest,
  type SlotCheckResult,
} from './contracts.js';
import { actorOf, assistantError, createAssistantService, type AssistantService } from './service.js';

/** The facade calls a conversation principal can make; nothing else. */
export const CONVERSATION_CALLS = [
  'lookupLead',
  'lookupInventory',
  'contactSyncStatus',
  'requestContactSync',
  'requestOpportunityStage',
  'availability',
  'checkSlot',
  'book',
  'bookingStatus',
  'cancelBooking',
] as const;
export type ConversationCall = (typeof CONVERSATION_CALLS)[number];

/** The calls that write to GHL (through the ledger); the real-customer wall applies to them. */
const WRITE_CALLS: ReadonlySet<string> = new Set<ConversationCall>(['requestContactSync', 'requestOpportunityStage', 'book', 'cancelBooking']);

const ConversationBindingSchema = z
  .object({
    tenantId: z.string().min(1).max(100),
    dealershipId: z.string().min(1).max(100),
    accountId: z.string().min(1).max(100),
    externalThreadId: z.string().min(1).max(200),
  })
  .strict();
export type ConversationBinding = z.infer<typeof ConversationBindingSchema>;

export interface ConversationPrincipalOptions {
  runner?: GhlRunner;
  now?: () => number;
  /**
   * Real-customer writes (D31). Off unless explicitly true; with it off, a write for a lead whose account is not
   * testmarket is refused before anything else. Turning it on does not open real traffic: the GHL walls still refuse.
   */
  realCustomerWrites?: boolean;
}

/** A request with the lead id optional: the principal fills in its own lead. */
type Scoped<T> = T extends { leadId: string } ? Omit<T, 'leadId'> & { leadId?: string } : T;

export interface ConversationScope {
  readonly tenantId: string;
  readonly dealershipId: string;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly leadId: string;
}

type Result =
  | LeadLookupResult
  | InventoryLookupResult
  | ContactSyncResult
  | OpportunityStageResult
  | AvailabilityResult
  | SlotCheckResult
  | BookingResult
  | BookingStatusResult
  | CancelBookingResult;

export interface ConversationPrincipal {
  readonly scope: ConversationScope;
  /** The audit actor id the GHL services record: `assistant:ai:conv:<leadId>`. */
  readonly auditActor: string;
  lookupLead(req: { contractVersion: 1; leadId?: string }): Promise<LeadLookupResult>;
  lookupInventory(req: InventoryLookupRequest): Promise<InventoryLookupResult>;
  contactSyncStatus(req: Scoped<ContactSyncStatusRequest>): Promise<ContactSyncResult>;
  requestContactSync(req: Scoped<ContactSyncRequest>): Promise<ContactSyncResult>;
  requestOpportunityStage(req: Scoped<OpportunityStageRequest>): Promise<OpportunityStageResult>;
  availability(req: AvailabilityRequest): Promise<AvailabilityResult>;
  checkSlot(req: SlotCheckRequest): Promise<SlotCheckResult>;
  book(req: Scoped<BookingRequest>): Promise<BookingResult>;
  bookingStatus(req: BookingStatusRequest): Promise<BookingStatusResult>;
  cancelBooking(req: CancelBookingRequest): Promise<CancelBookingResult>;
  /** A facade call by name (a tool call of the runtime); any other name answers NOT_ALLOWED. */
  call(name: string, input: unknown): Promise<Result | AssistantError>;
}

/** Opens the principal for one conversation; NOT_FOUND unless the thread is a lead of that dealership and tenant. */
export async function openConversationPrincipal(
  cloud: Cloud,
  rawBinding: ConversationBinding,
  opts: ConversationPrincipalOptions = {},
): Promise<{ ok: true; principal: ConversationPrincipal } | AssistantError> {
  const parsed = ConversationBindingSchema.safeParse(rawBinding);
  if (!parsed.success) return assistantError('INVALID_INPUT', parsed.error.issues.map((i) => `${i.path.join('.') || 'binding'}: ${i.message}`).join('; '));
  const b = parsed.data;
  const db = cloud.db;
  try {
    await loadDealership(db, { type: 'system', id: 'assistant:open' }, b.tenantId, b.dealershipId);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return assistantError('NOT_FOUND');
    throw err;
  }
  const hit = await db.one<{ lead_id: string }>('SELECT lead_id FROM leads WHERE tenant_id = $1 AND dealership_id = $2 AND account_id = $3 AND external_thread_id = $4', [
    b.tenantId,
    b.dealershipId,
    b.accountId,
    b.externalThreadId,
  ]);
  if (!hit) return assistantError('NOT_FOUND');
  const leadId = hit.lead_id;

  const assistant = { tenantId: b.tenantId, dealershipId: b.dealershipId, actor: 'ai' as const, ref: `conv:${leadId}` };
  const actor = actorOf(assistant);
  const service: AssistantService = createAssistantService(cloud, assistant, {
    ...(opts.runner ? { runner: opts.runner } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    requireAgreement: true,
  });
  const realCustomerWrites = opts.realCustomerWrites === true;
  const scope: ConversationScope = Object.freeze({ ...b, leadId });

  /** The request with the bound lead filled in, or null when it names another lead. */
  const bound = (input: unknown): unknown | null => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
    const given = (input as { leadId?: unknown }).leadId;
    if (given !== undefined && given !== leadId) return null;
    return { ...input, leadId };
  };

  /** D31: a write for a lead that is not testmarket, with real-customer writes off, is refused and audited. */
  async function realTrafficRefusal(name: string): Promise<AssistantError | null> {
    if (realCustomerWrites || !WRITE_CALLS.has(name)) return null;
    const lead = await loadLead(db, actor, { tenantId: b.tenantId, dealershipId: b.dealershipId, leadId });
    if (lead.platform === 'testmarket') return null;
    await audit(db, { tenantId: b.tenantId, ...actorAudit(actor), action: 'ASSISTANT_REAL_TRAFFIC_REFUSED', target: leadId, data: { call: name, platform: lead.platform } });
    return assistantError('REAL_TRAFFIC_DISABLED', 'real-customer writes are off (D31)');
  }

  /** A cancel names an event of this lead's own bookings only. */
  async function ownsEvent(input: unknown): Promise<boolean> {
    const id = typeof input === 'object' && input !== null ? (input as { ghlEventId?: unknown }).ghlEventId : undefined;
    if (typeof id !== 'string') return true; // the facade's own input check answers
    const row = await db.one<{ appointment_id: string }>(
      'SELECT appointment_id FROM ghl_appointments WHERE ghl_event_id = $1 AND lead_id = $2 AND tenant_id = $3 AND dealership_id = $4 LIMIT 1',
      [id, leadId, b.tenantId, b.dealershipId],
    );
    return row !== undefined && row !== null;
  }

  async function run(name: ConversationCall, input: unknown): Promise<Result | AssistantError> {
    try {
      return await dispatch(name, input);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return assistantError('NOT_FOUND');
      throw err;
    }
  }

  async function dispatch(name: ConversationCall, input: unknown): Promise<Result | AssistantError> {
    const refused = await realTrafficRefusal(name);
    if (refused) return refused;
    switch (name) {
      case 'lookupInventory':
        return service.lookupInventory(input as InventoryLookupRequest);
      case 'cancelBooking':
        if (!(await ownsEvent(input))) return assistantError('NOT_FOUND');
        return service.cancelBooking(input as CancelBookingRequest);
      default: {
        const req = bound(input);
        if (req === null) return assistantError('NOT_FOUND');
        return (service[name] as (r: unknown) => Promise<Result>)(req);
      }
    }
  }

  const calls: Record<string, (input: unknown) => Promise<Result | AssistantError>> = {};
  for (const name of CONVERSATION_CALLS) calls[name] = (input: unknown) => run(name, input);
  const allowed: ReadonlySet<string> = new Set(CONVERSATION_CALLS);

  const principal = {
    scope,
    auditActor: actor.type === 'system' ? actor.id : '',
    ...calls,
    call: (name: string, input: unknown) => (typeof name === 'string' && allowed.has(name) ? run(name as ConversationCall, input) : Promise.resolve(assistantError('NOT_ALLOWED', 'not a call of this principal'))),
  } as unknown as ConversationPrincipal;
  return { ok: true, principal: Object.freeze(principal) };
}
