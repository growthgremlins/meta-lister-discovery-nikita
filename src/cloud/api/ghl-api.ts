import { z } from 'zod';
import { HttpError, readBody, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import { openAttentionFor } from '../ghl/attention.js';
import { getLeadSyncStatus, requestLeadSync } from '../ghl/contracts.js';
import { credentialsOf, linkScope, setCredential } from '../ghl/credentials.js';
import { AccessToken, isWellFormedToken } from '../ghl/crypto.js';
import { listOps, resolveUnknownOp, type OpState } from '../ghl/ledger.js';
import { createLink, disableLink, linkView, listLinks, loadLinkFor, pauseLink, requireAdmin, resumeLink, updateLink, type LinkPatch } from '../ghl/links.js';
import { verifyLink } from '../ghl/verify.js';
import { checkBookingAgain, listNeedsAction, retrySalespersonText, setNotifyLink } from '../ghl/after-booking.js';
import { listSalespersonRoutes, routePublicView, setSalespersonRoute, setSalespersonRouteEnabled } from '../ghl/routes.js';
import { availability, bookAppointment, cancelAppointment, checkSlot, getBookingStatus, getGhlStatus } from '../ghl/booking.js';
import { parseRequestedInstant } from '../ghl/booking-ops.js';
import type { GhlBookingError } from '../ghl/contracts.js';
import { GhlRunner } from '../ghl/runner.js';
import { notFound } from '../services/util.js';
import type { StaffPrincipal } from '../context.js';
import type { AdminRouteHelpers } from './inventory-api.js';

const GhlId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, 'a GHL id: letters, digits, _ and -');
const NullableId = GhlId.nullable().optional();

const LinkBody = z
  .object({
    dealership_id: z.string().min(1).max(100),
    ghl_location_id: GhlId,
    environment: z.enum(['sandbox', 'production']),
  })
  .strict();

/** A salesperson route (#362). setSalespersonRoute checks and normalizes every field again. */
const RouteBody = z
  .object({
    salesperson_name: z.string().min(1).max(120),
    calendar_id: GhlId,
    ghl_user_id: NullableId,
    appointment_minutes: z.number().int().optional(),
    notify_phone_e164: z.string().max(40).nullable().optional(),
    notify_consent: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

const LinkPatchBody = z
  .object({
    environment: z.enum(['sandbox', 'production']).optional(),
    write_mode: z.enum(['OFF', 'SYNTHETIC_ONLY', 'TESTMARKET']).optional(),
    auto_sync_trigger: z.enum(['NONE', 'ENGAGED']).optional(),
    pipeline_id: NullableId,
    stage_new_lead_id: NullableId,
    stage_engaged_id: NullableId,
    stage_appointment_booked_id: NullableId,
    stage_appointment_completed_id: NullableId,
    calendar_id: NullableId,
    lead_ref_custom_field_id: NullableId,
    opportunity_custom_field_ids: z.record(z.string().regex(/^[a-z_]{1,40}$/), GhlId).optional(),
    appointment_status_on_create: z.enum(['new', 'confirmed']).optional(),
  })
  .strict();

const LeadSyncBody = z
  .object({
    request_id: z.string().min(1).max(120),
    contact: z
      .object({
        display_name: z.string().optional(),
        phone_e164: z.string().optional(),
        email: z.string().optional(),
        provenance: z.union([z.object({ kind: z.literal('staff') }).strict(), z.object({ kind: z.literal('message'), message_id: z.string() }).strict()]),
      })
      .strict()
      .optional(),
  })
  .strict();

const OP_STATES = ['PREPARED', 'SENT', 'ACKNOWLEDGED', 'UNKNOWN', 'CONFIRMED', 'REJECTED', 'DIVERGED', 'CANCELLED'] as const;
const ResolveBody = z.object({ action: z.enum(['confirm_absent', 'abandon']), note: z.string().max(300).optional() }).strict();

const PauseBody = z.object({ reason: z.string().min(1).max(500) }).strict();
const NotifyLinkBody = z.object({ link_id: z.string().min(1).max(100).nullable() }).strict();
const Empty = z.object({}).strict();

/** A slot start as availability gives it: ISO 8601 with Z or an offset (a zone-less time, a date alone or epoch digits is a 400). */
const SlotStart = z
  .string()
  .max(40)
  .refine((v) => parseRequestedInstant(v) !== null, 'an ISO 8601 time with Z or an offset, such as 2026-11-16T09:00:00-06:00');
const SlotCheckBody = z.object({ slot_start: SlotStart }).strict();
const BookingBody = z
  .object({
    request_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/, 'a request id: letters, digits, _ . : and -'),
    slot_start: SlotStart,
    approval_ref: z.string().trim().min(1).max(200),
  })
  .strict();

/** HTTP status of a booking answer: 200 done, 202 still open, 503 GHL unreadable, 422 refused, 409 anything else. */
function bookingStatusCode(r: { ok: true } | GhlBookingError): number {
  if (r.ok) return 200;
  const code = r.error.code;
  if (code === 'BOOKING_UNKNOWN' || code === 'IN_PROGRESS') return 202;
  if (code === 'PROVIDER_UNAVAILABLE') return 503;
  if (code === 'REJECTED') return 422;
  return 409;
}

const TOKEN_BODY_LIMIT = 8192;
const MALFORMED = 'send {"token": "<private integration token>"}: one string of 10 to 2000 visible characters';

/**
 * The token from a PUT body, parsed by hand so that no error can echo it: every failure has the same fixed message,
 * and the raw bytes are zeroed once parsed.
 */
async function tokenFromBody(ctx: RouteContext): Promise<AccessToken> {
  const raw = await readBody(ctx.req, TOKEN_BODY_LIMIT);
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new HttpError(400, 'GHL_TOKEN_MALFORMED', MALFORMED);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'GHL_TOKEN_MALFORMED', MALFORMED);
    const keys = Object.keys(parsed);
    const value = (parsed as Record<string, unknown>)['token'];
    if (keys.length !== 1 || keys[0] !== 'token' || !isWellFormedToken(value)) throw new HttpError(400, 'GHL_TOKEN_MALFORMED', MALFORMED);
    return new AccessToken(value);
  } finally {
    raw.fill(0);
  }
}

/** The dealership's tenant, if the staff member may see it; otherwise 404 (the same answer as for none). */
async function dealershipTenant(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<string> {
  const row = await cloud.db.one<{ tenant_id: string }>(
    'SELECT tenant_id FROM dealerships WHERE dealership_id = $1 AND ($2::text IS NULL OR tenant_id = $2)',
    [dealershipId, staff.role === 'platform_admin' ? null : staff.tenantId],
  );
  if (!row) throw notFound();
  return row.tenant_id;
}

function query(ctx: RouteContext, name: string): string | undefined {
  const value = ctx.url.searchParams.get(name);
  return value === null || value === '' ? undefined : value;
}

/**
 * Admin JSON API for GHL location links (task ghl-1), under /v1/admin/ghl. Links: create (admins), list, get (with
 * credential status and open attention items), change (admins; a write mode other than OFF needs a platform_admin),
 * pause (any staff), resume and disable (admins), verify, and put or rotate the token (PUT .../credential, admins; the
 * token is never echoed). Another tenant's link answers 404.
 *
 * Lead sync (task ghl-2): POST .../dealerships/:dealershipId/leads/:leadId/sync requests a MANUAL sync (any staff,
 * operators included), GET reads the lead's GHL view; GET .../links/:linkId/operations lists the ledger (?state=), and
 * POST .../operations/:opId/resolve answers an UNKNOWN operation (admins): confirm_absent or abandon.
 *
 * After a verified booking (issue #363): GET /v1/admin/ghl/needs-action (?dealership_id=) lists what needs a person;
 * POST .../texts/:opId/retry re-arms a failed salesperson text once; POST .../operations/:opId/check makes an UNKNOWN
 * booking's read due now; PUT .../dealerships/:dealershipId/notify-link { link_id | null } names the link the
 * dealership's texts go through. All but the list are admins only.
 */
export function ghlRoutes(router: Router, cloud: Cloud, { staffOnly, body }: AdminRouteHelpers): void {
  const param = (ctx: RouteContext, name: string) => ctx.params[name]!;

  router.post('/v1/admin/ghl/links', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 201, await createLink(cloud, staff, await body(ctx, LinkBody)));
  }));

  router.get('/v1/admin/ghl/links', staffOnly(async (ctx, staff) => {
    const dealershipId = query(ctx, 'dealership_id');
    sendJson(ctx.res, 200, await listLinks(cloud, staff, dealershipId === undefined ? {} : { dealershipId }));
  }));

  router.get('/v1/admin/ghl/links/:linkId', staffOnly(async (ctx, staff) => {
    const link = await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
    sendJson(ctx.res, 200, {
      ...linkView(link),
      ghl_enabled: Boolean(cloud.ghl),
      target: cloud.ghl?.target ?? null,
      last_verification: link.last_verification,
      credentials: await credentialsOf(cloud.db, link),
      attention: await openAttentionFor(cloud.db, linkScope(link)),
    });
  }));

  router.patch('/v1/admin/ghl/links/:linkId', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, LinkPatchBody);
    sendJson(ctx.res, 200, await updateLink(cloud, staff, param(ctx, 'linkId'), input as LinkPatch));
  }));

  router.post('/v1/admin/ghl/links/:linkId/pause', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PauseBody);
    sendJson(ctx.res, 200, await pauseLink(cloud, staff, param(ctx, 'linkId'), input.reason));
  }));

  router.post('/v1/admin/ghl/links/:linkId/resume', staffOnly(async (ctx, staff) => {
    await body(ctx, Empty);
    sendJson(ctx.res, 200, await resumeLink(cloud, staff, param(ctx, 'linkId')));
  }));

  router.post('/v1/admin/ghl/links/:linkId/disable', staffOnly(async (ctx, staff) => {
    await body(ctx, Empty);
    sendJson(ctx.res, 200, await disableLink(cloud, staff, param(ctx, 'linkId')));
  }));

  router.post('/v1/admin/ghl/links/:linkId/verify', staffOnly(async (ctx, staff) => {
    await body(ctx, Empty);
    sendJson(ctx.res, 200, await verifyLink(cloud, staff, param(ctx, 'linkId')));
  }));

  // Router has no put() helper; add() takes any method.
  router.add('PUT', '/v1/admin/ghl/links/:linkId/credential', staffOnly(async (ctx, staff) => {
    // Who may see the link is checked before the body is read, so a stranger's token is never even parsed.
    await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
    const token = await tokenFromBody(ctx);
    sendJson(ctx.res, 200, await setCredential(cloud, staff, param(ctx, 'linkId'), token));
  }));

  // Salesperson routes (#362): any staff member who may see the link lists them; admins set, turn off and turn on.
  // The link is checked before the body is read; the notification phone is answered masked.
  router.get('/v1/admin/ghl/links/:linkId/salesperson-routes', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, { routes: (await listSalespersonRoutes(cloud.db, staff, param(ctx, 'linkId'))).map(routePublicView) });
  }));

  router.add('PUT', '/v1/admin/ghl/links/:linkId/salesperson-routes/:accountId', staffOnly(async (ctx, staff) => {
    await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
    requireAdmin(staff);
    const input = await body(ctx, RouteBody);
    sendJson(ctx.res, 200, routePublicView(await setSalespersonRoute(cloud, staff, param(ctx, 'linkId'), param(ctx, 'accountId'), input)));
  }));

  for (const [verb, enabled] of [['disable', false], ['enable', true]] as const) {
    router.post(`/v1/admin/ghl/links/:linkId/salesperson-routes/:accountId/${verb}`, staffOnly(async (ctx, staff) => {
      await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
      await body(ctx, Empty);
      sendJson(ctx.res, 200, routePublicView(await setSalespersonRouteEnabled(cloud, staff, param(ctx, 'linkId'), param(ctx, 'accountId'), enabled)));
    }));
  }

  router.post('/v1/admin/ghl/dealerships/:dealershipId/leads/:leadId/sync', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    const input = await body(ctx, LeadSyncBody);
    const c = input.contact;
    const result = await requestLeadSync(cloud, { type: 'staff', staff }, {
      tenantId,
      dealershipId,
      leadId: param(ctx, 'leadId'),
      trigger: 'MANUAL',
      requestId: input.request_id,
      ...(c
        ? {
            contact: {
              ...(c.display_name !== undefined ? { displayName: c.display_name } : {}),
              ...(c.phone_e164 !== undefined ? { phoneE164: c.phone_e164 } : {}),
              ...(c.email !== undefined ? { email: c.email } : {}),
              provenance: c.provenance.kind === 'message' ? { kind: 'message', messageId: c.provenance.message_id } : { kind: 'staff' },
            },
          }
        : {}),
    });
    sendJson(ctx.res, 200, result);
  }));

  router.get('/v1/admin/ghl/dealerships/:dealershipId/leads/:leadId/sync', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    sendJson(ctx.res, 200, await getLeadSyncStatus(cloud, { type: 'staff', staff }, { tenantId, dealershipId, leadId: param(ctx, 'leadId') }));
  }));

  router.get('/v1/admin/ghl/links/:linkId/operations', staffOnly(async (ctx, staff) => {
    const link = await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
    const state = query(ctx, 'state');
    if (state !== undefined && !(OP_STATES as readonly string[]).includes(state)) throw new HttpError(400, 'INVALID_INPUT', `state is one of ${OP_STATES.join(', ')}`);
    sendJson(ctx.res, 200, { operations: await listOps(cloud.db, link, state as OpState | undefined) });
  }));

  router.post('/v1/admin/ghl/links/:linkId/operations/:opId/resolve', staffOnly(async (ctx, staff) => {
    const link = await loadLinkFor(cloud.db, staff, param(ctx, 'linkId'));
    requireAdmin(staff);
    const input = await body(ctx, ResolveBody);
    sendJson(ctx.res, 200, await resolveUnknownOp(cloud.db, staff, link, param(ctx, 'opId'), input.action, input.note));
  }));

  // ---- after a verified booking (issue #363): needs action, the salesperson text, the notify link ----
  router.get('/v1/admin/ghl/needs-action', staffOnly(async (ctx, staff) => {
    const dealershipId = query(ctx, 'dealership_id');
    if (dealershipId) await dealershipTenant(cloud, staff, dealershipId);
    sendJson(ctx.res, 200, { items: await listNeedsAction(cloud, staff, dealershipId ? { dealershipId } : {}) });
  }));

  router.post('/v1/admin/ghl/texts/:opId/retry', staffOnly(async (ctx, staff) => {
    await body(ctx, Empty);
    sendJson(ctx.res, 200, await retrySalespersonText(cloud, staff, param(ctx, 'opId')));
  }));

  router.post('/v1/admin/ghl/operations/:opId/check', staffOnly(async (ctx, staff) => {
    await body(ctx, Empty);
    await checkBookingAgain(cloud, staff, param(ctx, 'opId'));
    sendJson(ctx.res, 202, { op_id: param(ctx, 'opId'), check: 'SCHEDULED' });
  }));

  router.add('PUT', '/v1/admin/ghl/dealerships/:dealershipId/notify-link', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, NotifyLinkBody);
    sendJson(ctx.res, 200, await setNotifyLink(cloud, staff, param(ctx, 'dealershipId'), input.link_id));
  }));

  // ---- booking (task ghl-3); SIMULATED, testmarket only ----
  router.get('/v1/admin/ghl/dealerships/:dealershipId/availability', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    const leadId = query(ctx, 'lead_id');
    const r = await availability(cloud, { type: 'staff', staff }, { tenantId, dealershipId, ...(leadId ? { leadId } : {}) });
    sendJson(ctx.res, bookingStatusCode(r), r);
  }));

  router.post('/v1/admin/ghl/dealerships/:dealershipId/slots/check', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    const input = await body(ctx, SlotCheckBody);
    const r = await checkSlot(cloud, { type: 'staff', staff }, { tenantId, dealershipId, slotStart: input.slot_start });
    sendJson(ctx.res, bookingStatusCode(r), r);
  }));

  router.post('/v1/admin/ghl/dealerships/:dealershipId/leads/:leadId/bookings', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    const input = await body(ctx, BookingBody);
    const r = await bookAppointment(
      cloud,
      { type: 'staff', staff },
      { tenantId, dealershipId, leadId: param(ctx, 'leadId'), slotStart: input.slot_start, requestId: input.request_id, approvedBy: 'operator', approvalRef: input.approval_ref },
      { runner: new GhlRunner(cloud) },
    );
    sendJson(ctx.res, bookingStatusCode(r), r);
  }));

  router.get('/v1/admin/ghl/dealerships/:dealershipId/bookings', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    const requestId = query(ctx, 'request_id');
    const leadId = query(ctx, 'lead_id');
    if (!requestId && !leadId) throw new HttpError(400, 'INVALID_INPUT', 'request_id or lead_id is required');
    sendJson(ctx.res, 200, await getBookingStatus(cloud, { type: 'staff', staff }, { tenantId, dealershipId, ...(leadId ? { leadId } : {}), ...(requestId ? { requestId } : {}) }));
  }));

  router.get('/v1/admin/ghl/dealerships/:dealershipId/status', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    await dealershipTenant(cloud, staff, dealershipId);
    sendJson(ctx.res, 200, await getGhlStatus(cloud, staff, dealershipId));
  }));

  router.post('/v1/admin/ghl/dealerships/:dealershipId/appointments/:ghlEventId/cancel', staffOnly(async (ctx, staff) => {
    const dealershipId = param(ctx, 'dealershipId');
    const tenantId = await dealershipTenant(cloud, staff, dealershipId);
    await body(ctx, Empty);
    const r = await cancelAppointment(cloud, { type: 'staff', staff }, { tenantId, dealershipId, ghlEventId: param(ctx, 'ghlEventId') }, { runner: new GhlRunner(cloud) });
    sendJson(ctx.res, bookingStatusCode(r), r);
  }));
}
