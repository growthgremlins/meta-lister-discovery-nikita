import { z } from 'zod';
import { bearerToken, HttpError, readJson, Router, sendJson, type RouteContext } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { assistantConfigRoutes } from '../assistant/config/api.js';
import { assistantFieldsRoutes } from './assistant-fields-api.js';
import { ghlRoutes } from './ghl-api.js';
import { inventoryRoutes } from './inventory-api.js';
import { createAccount, listAccounts, newAccountReplyMode, setAccountReady } from '../services/accounts.js';
import { getAccountCities, setAccountCities } from '../services/account-locations.js';
import { createPairingCode, revokeDevice } from '../services/devices.js';
import { deviceStatsHistory, parseHistoryDays } from '../services/device-stats.js';
import { sessionCheckResult, startSessionCheck } from '../services/enrollment.js';
import { listLeads, MAX_REPLY_LENGTH, previewReply, requestReplySend } from '../services/inbox.js';
import {
  getJob,
  listJobs,
  previewListingWork,
  requestInboxSync,
  requestListingCreate,
  requestListingRetire,
  requestListingUpdate,
  requestReconcile,
} from '../services/jobs.js';
import { APPROVAL_KINDS, approvePilotWork, MAX_APPROVAL_MINUTES } from '../services/pilot-gate.js';
import { getFacebookPosting, setFacebookPosting } from '../services/facebook-posting.js';
import { setReplyMode } from '../services/reply-drafts.js';
import { cancelQueuedReply, markReplyNotSent } from '../services/reply-cancel.js';
import { addFacebookGroup, listFacebookGroups, removeFacebookGroup, renameFacebookGroup } from '../services/facebook-groups.js';
import { assignPilotVehicle, endPilotAssignment, getPilotPolicy, setPilotPolicy, setPilotUnattended, startWarmUp } from '../services/pilot-policy.js';
import { attemptStaffLogin, authenticateStaff, createStaffUser, createTenantByStaff, endStaffToken } from '../services/tenancy.js';
import { clientAddress } from '../dashboard/session.js';
import { assertTenantAccess, notFound, parseOr400 } from '../services/util.js';
import { createVehicle, DescriptionShaSchema, listVehicles, SourceUrlSchema, updateVehicle } from '../services/vehicles.js';
import { listVehicleSales, markVehicleSold, sendSoldFollowUps, undoVehicleSale } from '../services/vehicle-sales.js';
import { testmarketAddressProblem } from '../../shared/test-hosts.js';
import { SESSION_STATES } from '../../shared/protocol.js';
import { onboardingRoutes } from './onboarding-api.js';
import { replyTrainingRoutes } from './reply-training-api.js';
import { createDealershipChecked } from '../services/onboarding.js';

const ReplyText = z.string().min(1).max(MAX_REPLY_LENGTH);
/** pilot-preview (task pil-3): what to build the exact payload of. Creates no operation and no job. */
const PilotPreviewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CREATE_LISTING'), account_id: z.string().min(1), vehicle_id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('UPDATE_LISTING'), listing_id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('RETIRE_LISTING'), listing_id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('SEND_REPLY'), lead_id: z.string().min(1), text: ReplyText }).strict(),
]);
const PilotApprovalSchema = z
  .object({
    account_id: z.string().min(1),
    kind: z.enum(APPROVAL_KINDS),
    payload_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    minutes: z.number().int().min(1).max(MAX_APPROVAL_MINUTES).optional(),
  })
  .strict();
/** pil-4a: vehicle assignments and the unattended pilot policy. The limits themselves are checked in pilot-policy.ts. */
const PilotAssignSchema = z
  .object({ account_id: z.string().min(1), vehicle_id: z.string().min(1), note: z.string().optional(), allow_duplicate: z.boolean().optional() })
  .strict();
const PilotNoteSchema = z.object({ note: z.string().optional() }).strict();
const PilotUnattendedOnSchema = z.object({ acceptance_ref: z.string().max(300) }).strict();
const PilotUnattendedOffSchema = z.object({ reason: z.string().max(300) }).strict();
/** D48: Start warm-up; skip_phase_1 drops the two no-posting days of the default ramp. */
const PilotStartWarmUpSchema = z.object({ skip_phase_1: z.boolean().optional() }).strict();
/** D47: the Facebook posting switch of one account. */
const FacebookPostingSchema = z.object({ enabled: z.boolean() }).strict();
/** D53: how an account answers buyers (OFF, REVIEW on the dashboard Replies page, or AUTO). */
const ReplyModeSchema = z.object({ mode: z.enum(['OFF', 'REVIEW', 'AUTO']) }).strict();

const LoginSchema = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) });
const AccountSchema = z
  .object({
    device_id: z.string().min(1),
    display_name: z.string().min(1).max(80),
    platform: z.string().min(1),
    platform_base_url: z.string().url().nullable().optional(),
    external_handle: z.string().max(120).nullable().optional(),
    auto_reply: z.boolean().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.platform !== 'testmarket' || !input.platform_base_url) return;
    const problem = testmarketAddressProblem(input.platform_base_url);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['platform_base_url'], message: `a testmarket account's web address ${problem}` });
  });
const VehicleSchema = z.object({
  dealership_id: z.string().min(1),
  vin: z.string(),
  stock_number: z.string(),
  year: z.number().int(),
  make: z.string(),
  model: z.string(),
  trim: z.string().optional(),
  mileage: z.number().int(),
  price_cents: z.number().int(),
  description: z.string().optional(),
  photos: z.array(z.object({ content_type: z.string(), data_base64: z.string().max(14_000_000) })).max(20).optional(),
  source_url: SourceUrlSchema.nullable().optional(),
  store_description_sha256: DescriptionShaSchema.nullable().optional(),
});
const VehiclePatchBody = z.object({
  price_cents: z.number().int().optional(),
  mileage: z.number().int().optional(),
  description: z.string().optional(),
  trim: z.string().optional(),
  status: z.enum(['IN_STOCK', 'SOLD']).optional(),
  source_url: SourceUrlSchema.nullable().optional(),
  store_description_sha256: DescriptionShaSchema.nullable().optional(),
  /** Checked by updateVehicle (pattern, 1..10 ascending, both or neither). */
  bg_scene: z.string().nullable().optional(),
  bg_photo_indexes: z.array(z.number()).nullable().optional(),
});

const SessionCheckBody = z.object({ wait_seconds: z.number().int().min(0).max(90).optional() }).strict();
const SESSION_CHECK_POLL_MS = 250;

/** The session check's answer for the admin API: the session's state, what the box saw, and the account's status now. */
function sessionCheckAnswer(row: Record<string, unknown>) {
  const reason = (row['end_reason'] as string | null) ?? null;
  const seen = row['state'] === 'COMPLETED' ? 'LOGGED_IN' : (SESSION_STATES as readonly string[]).includes(reason ?? '') ? reason : null;
  return {
    enrollment_id: row['enrollment_id'],
    state: row['state'],
    reason,
    session_state: seen,
    account_status: row['account_status'],
    account_status_reason: row['account_status_reason'] ?? null,
  };
}

// buyer_name is any JSON value here: markVehicleSold checks it, so a refusal never echoes the name (zod would not either,
// but one check in one place is simpler).
const MarkSoldBody = z
  .object({ buyer_name: z.unknown(), buyer_lead_id: z.string().min(1).max(80).optional(), account_id: z.string().min(1).max(80).optional() })
  .strict();

/** Operator/dashboard JSON API. Everything is scoped to the signed-in staff member's tenant. */
export function adminRoutes(router: Router, cloud: Cloud): void {
  const staffOnly = (handler: (ctx: RouteContext, staff: StaffPrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const staff = token ? await authenticateStaff(cloud, token) : null;
    if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    await handler(ctx, staff);
  };
  const body = async <S extends z.ZodTypeAny>(ctx: RouteContext, schema: S, limit?: number) => parseOr400(schema, await readJson(ctx.req, limit));
  const param = (ctx: RouteContext, name: string) => ctx.params[name]!;
  onboardingRoutes(router, cloud); // dealerships list, account lifecycle, pairing codes, device rename, diagnostics
  replyTrainingRoutes(router, cloud); // #471: the redacted reply training export and the reply latency figures (platform admin)

  router.post('/v1/admin/login', async (ctx: RouteContext) => {
    const input = await body(ctx, LoginSchema);
    // Same limits as the dashboard sign-in (dsh-1a). Unknown email and wrong password give the same 401.
    const session = await attemptStaffLogin(cloud, { email: input.email, password: input.password, address: clientAddress(ctx.req, cloud.config.trustProxy) });
    if (!session.ok && session.reason === 'WRONG') throw new HttpError(401, 'WRONG_EMAIL_OR_PASSWORD');
    if (!session.ok) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts. Wait and try again.');
    if (session.stage !== 'FULL') {
      // No API token for a half session: a one-time password is changed on the dashboard first (dsh-1a); a user with
      // two-step sign-in, or one who must still set it up, signs in on the dashboard (dsh-1b: the API has no code step).
      await endStaffToken(cloud, session.token);
      if (session.stage === 'PASSWORD') throw new HttpError(403, 'PASSWORD_CHANGE_REQUIRED', 'Sign in on the dashboard and choose your own password first.');
      if (session.stage === 'CODE') throw new HttpError(403, 'SECOND_FACTOR_REQUIRED', 'This user has two-step sign-in: sign in on the dashboard.');
      throw new HttpError(403, 'ENROLMENT_REQUIRED', 'Two-step sign-in is required: set it up on the dashboard first.');
    }
    sendJson(ctx.res, 200, { token: session.token, expires_at: session.expires_at, role: session.principal.role, tenant_id: session.principal.tenantId });
  });

  router.post('/v1/admin/tenants', staffOnly(async (ctx, staff) => {
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    sendJson(ctx.res, 201, await createTenantByStaff(cloud, staff, (await body(ctx, z.object({ name: z.string().min(1).max(120) }))).name));
  }));

  router.post('/v1/admin/dealerships', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.object({ tenant_id: z.string().min(1), name: z.string().min(1).max(120), timezone: z.string().max(64).optional() }));
    sendJson(ctx.res, 201, await createDealershipChecked(cloud, staff, { tenantId: input.tenant_id, name: input.name, timezone: input.timezone }));
  }));

  router.post('/v1/admin/staff', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.object({ tenant_id: z.string().min(1), email: z.string().email(), role: z.enum(['tenant_admin', 'operator']), password: z.string().min(10).max(200) }));
    assertTenantAccess(staff, input.tenant_id);
    if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
    sendJson(ctx.res, 201, await createStaffUser(cloud, { tenantId: input.tenant_id, email: input.email, role: input.role, password: input.password }));
  }));

  router.post('/v1/admin/pairing-codes', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.object({ dealership_id: z.string().min(1), device_name: z.string().min(1).max(80) }));
    sendJson(ctx.res, 201, await createPairingCode(cloud, staff, { dealershipId: input.dealership_id, deviceName: input.device_name }));
  }));

  router.get('/v1/admin/devices', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await cloud.db.query(
      `SELECT device_id, tenant_id, dealership_id, name, status, agent_version, protocol_version, last_seen_at, last_heartbeat, paired_at
       FROM devices WHERE ($1::text IS NULL OR tenant_id = $1) ORDER BY paired_at`,
      [staff.role === 'platform_admin' ? null : staff.tenantId],
    ));
  }));

  // Memory and load samples of one box for the sizing analysis (dev-box-capacity-history): admins of that tenant and platform admins.
  router.get('/v1/admin/devices/:deviceId/stats', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await deviceStatsHistory(cloud, staff, param(ctx, 'deviceId'), parseHistoryDays(ctx.url.searchParams.get('days'))));
  }));

  router.post('/v1/admin/devices/:deviceId/revoke', staffOnly(async (ctx, staff) => {
    // Tenant first (another tenant's box answers 404, like none), then admins only; revokeDevice answers 409
    // ALREADY_REVOKED under its lock for a box that is already off.
    const device = await cloud.db.one('SELECT tenant_id FROM devices WHERE device_id = $1', [param(ctx, 'deviceId')]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(staff, device['tenant_id']);
    if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
    await revokeDevice(cloud, staff, param(ctx, 'deviceId'));
    sendJson(ctx.res, 200, { revoked: true });
  }));

  router.post('/v1/admin/accounts', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, AccountSchema);
    sendJson(ctx.res, 201, await createAccount(cloud, staff, {
      deviceId: input.device_id,
      displayName: input.display_name,
      platform: input.platform,
      platformBaseUrl: input.platform_base_url,
      externalHandle: input.external_handle,
      autoReply: input.auto_reply,
      replyMode: newAccountReplyMode(input.platform),
    }));
  }));

  router.get('/v1/admin/accounts', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listAccounts(cloud, staff))));
  router.post('/v1/admin/accounts/:accountId/ready', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await setAccountReady(cloud, staff, param(ctx, 'accountId')))));
  // Session check (task sgn-1): admins only (startSessionCheck refuses operators after the tenant check, so another
  // tenant's account answers 404 like none). Waits up to wait_seconds (default 60) for the box's answer: 200 once the
  // check ended, 202 while it is still open (ask again: the same check comes back).
  router.post('/v1/admin/accounts/:accountId/session-check', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, SessionCheckBody);
    const { enrollment } = await startSessionCheck(cloud, staff, param(ctx, 'accountId'));
    const id = String(enrollment['enrollment_id']);
    const deadline = Date.now() + (input.wait_seconds ?? 60) * 1000;
    let row = await sessionCheckResult(cloud, staff, id);
    while ((row['state'] === 'REQUESTED' || row['state'] === 'ACTIVE') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SESSION_CHECK_POLL_MS));
      row = await sessionCheckResult(cloud, staff, id);
    }
    const open = row['state'] === 'REQUESTED' || row['state'] === 'ACTIVE';
    sendJson(ctx.res, open ? 202 : 200, sessionCheckAnswer(row));
  }));
  router.post('/v1/admin/accounts/:accountId/sync-inbox', staffOnly(async (ctx, staff) => {
    const r = await requestInboxSync(cloud, staff, param(ctx, 'accountId'));
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.post('/v1/admin/vehicles', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, VehicleSchema, 100_000_000);
    sendJson(ctx.res, 201, await createVehicle(cloud, staff, {
      dealershipId: input.dealership_id,
      vin: input.vin,
      stockNumber: input.stock_number,
      year: input.year,
      make: input.make,
      model: input.model,
      trim: input.trim,
      mileage: input.mileage,
      priceCents: input.price_cents,
      description: input.description,
      sourceUrl: input.source_url,
      storeDescriptionSha256: input.store_description_sha256,
      photos: (input.photos ?? []).map((p) => ({ contentType: p.content_type, bytes: Buffer.from(p.data_base64, 'base64') })),
    }));
  }));

  router.patch('/v1/admin/vehicles/:vehicleId', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, VehiclePatchBody);
    sendJson(ctx.res, 200, await updateVehicle(cloud, staff, param(ctx, 'vehicleId'), {
      priceCents: input.price_cents,
      mileage: input.mileage,
      description: input.description,
      trim: input.trim,
      status: input.status,
      sourceUrl: input.source_url,
      storeDescriptionSha256: input.store_description_sha256,
      bgScene: input.bg_scene,
      bgPhotoIndexes: input.bg_photo_indexes,
    }));
  }));

  router.get('/v1/admin/vehicles', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listVehicles(cloud, staff))));

  // Sold vehicles (task sold-1, D56/D57). The buyer name is checked by the service, whose errors never repeat it; it is
  // personal data and is never logged (the request log has no bodies).
  router.post('/v1/admin/vehicles/:vehicleId/mark-sold', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, MarkSoldBody, 10_000);
    const r = await markVehicleSold(cloud, staff, {
      vehicleId: param(ctx, 'vehicleId'),
      buyerName: input.buyer_name,
      buyerLeadId: input.buyer_lead_id ?? null,
      accountId: input.account_id ?? null,
    });
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.get('/v1/admin/sales', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await listVehicleSales(cloud, staff, { dealershipId: ctx.url.searchParams.get('dealership_id') ?? undefined }));
  }));

  router.post('/v1/admin/sales/:saleId/undo', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await undoVehicleSale(cloud, staff, param(ctx, 'saleId')));
  }));

  router.post('/v1/admin/sales/:saleId/send-follow-ups', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await sendSoldFollowUps(cloud, staff, param(ctx, 'saleId')));
  }));

  router.post('/v1/admin/listings', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.object({ account_id: z.string().min(1), vehicle_id: z.string().min(1) }));
    const r = await requestListingCreate(cloud, staff, { accountId: input.account_id, vehicleId: input.vehicle_id });
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.post('/v1/admin/listings/:listingId/update', staffOnly(async (ctx, staff) => {
    const r = await requestListingUpdate(cloud, staff, param(ctx, 'listingId'));
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.post('/v1/admin/listings/:listingId/retire', staffOnly(async (ctx, staff) => {
    const r = await requestListingRetire(cloud, staff, param(ctx, 'listingId'));
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.get('/v1/admin/listings', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await cloud.db.query('SELECT * FROM listings WHERE ($1::text IS NULL OR tenant_id = $1) ORDER BY created_at', [
      staff.role === 'platform_admin' ? null : staff.tenantId,
    ]));
  }));

  router.get('/v1/admin/jobs', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await listJobs(cloud, staff, {
      state: ctx.url.searchParams.get('state') ?? undefined,
      accountId: ctx.url.searchParams.get('account_id') ?? undefined,
    }));
  }));

  router.get('/v1/admin/jobs/:jobId', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await getJob(cloud, staff, param(ctx, 'jobId')))));
  router.post('/v1/admin/jobs/:jobId/reconcile', staffOnly(async (ctx, staff) => {
    const r = await requestReconcile(cloud, staff, param(ctx, 'jobId'));
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));
  // Issue #380, "Don't send": cancels one QUEUED SEND_REPLY job and its operation, audited (REPLY_CANCELLED_BY_STAFF).
  // Any other state or kind is a 409 and changes nothing (reply-cancel.ts).
  router.post('/v1/admin/jobs/:jobId/cancel', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await cancelQueuedReply(cloud, staff, param(ctx, 'jobId')));
  }));
  // #374 (owner option A), "It wasn't sent": closes one UNKNOWN SEND_REPLY job as not sent, with evidence from the inbox
  // reads since; any other state, or a chat that shows our reply, is a 409 and changes nothing (reply-cancel.ts).
  router.post('/v1/admin/jobs/:jobId/not-sent', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await markReplyNotSent(cloud, staff, param(ctx, 'jobId')));
  }));

  router.get('/v1/admin/leads', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listLeads(cloud, staff))));

  // A reply staff write by hand. On the Facebook pilot account it needs an approval of its exact payload (pil-3).
  router.post('/v1/admin/leads/:leadId/reply', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.object({ text: ReplyText }).strict());
    const r = await requestReplySend(cloud, staff, { leadId: param(ctx, 'leadId'), text: input.text });
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  // The Facebook pilot gate (pil-3, docs/ops/PILOT_FACEBOOK_GATE.md): tenant admins only, audited without message text.
  router.post('/v1/admin/pilot/preview', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotPreviewSchema);
    const preview =
      input.kind === 'CREATE_LISTING'
        ? await previewListingWork(cloud, staff, { kind: input.kind, accountId: input.account_id, vehicleId: input.vehicle_id })
        : input.kind === 'SEND_REPLY'
          ? await previewReply(cloud, staff, { leadId: input.lead_id, text: input.text })
          : await previewListingWork(cloud, staff, { kind: input.kind, listingId: input.listing_id });
    sendJson(ctx.res, 200, preview);
  }));

  router.post('/v1/admin/pilot/approvals', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotApprovalSchema);
    const approval = await approvePilotWork(cloud, staff, {
      accountId: input.account_id,
      kind: input.kind,
      payloadSha256: input.payload_sha256,
      ...(input.minutes === undefined ? {} : { minutes: input.minutes }),
    });
    sendJson(ctx.res, 201, approval);
  }));

  // Several pilot accounts (pil-4a, D40): which account lists which vehicle, and the per-account policy. Tenant admins;
  // allow_duplicate and turning UNATTENDED on are for platform admins. Every change is audited.
  router.post('/v1/admin/pilot/assignments', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotAssignSchema);
    const r = await assignPilotVehicle(cloud, staff, {
      accountId: input.account_id,
      vehicleId: input.vehicle_id,
      ...(input.note === undefined ? {} : { note: input.note }),
      ...(input.allow_duplicate === undefined ? {} : { allowDuplicate: input.allow_duplicate }),
    });
    sendJson(ctx.res, r.created ? 201 : 200, r);
  }));

  router.post('/v1/admin/pilot/assignments/:assignmentId/end', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotNoteSchema);
    const ended = await endPilotAssignment(cloud, staff, { assignmentId: param(ctx, 'assignmentId'), ...(input.note === undefined ? {} : { note: input.note }) });
    sendJson(ctx.res, 200, ended);
  }));

  router.get('/v1/admin/pilot/policies/:accountId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getPilotPolicy(cloud, staff, param(ctx, 'accountId')));
  }));

  router.patch('/v1/admin/pilot/policies/:accountId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await setPilotPolicy(cloud, staff, param(ctx, 'accountId'), await readJson(ctx.req)));
  }));

  router.post('/v1/admin/pilot/policies/:accountId/unattended-on', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotUnattendedOnSchema);
    sendJson(ctx.res, 200, await setPilotUnattended(cloud, staff, param(ctx, 'accountId'), { on: true, acceptanceRef: input.acceptance_ref }));
  }));

  router.post('/v1/admin/pilot/policies/:accountId/unattended-off', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotUnattendedOffSchema);
    sendJson(ctx.res, 200, await setPilotUnattended(cloud, staff, param(ctx, 'accountId'), { on: false, reason: input.reason }));
  }));

  // D47/D48: Start warm-up (the same core as the dashboard button): platform admins only, fills the D48 defaults where
  // nothing is saved; skip_phase_1 uses the ramp without the two no-posting days.
  router.post('/v1/admin/pilot/policies/:accountId/start-warm-up', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, PilotStartWarmUpSchema);
    sendJson(ctx.res, 200, await startWarmUp(cloud, staff, param(ctx, 'accountId'), { skipPhase1: input.skip_phase_1 === true }));
  }));

  // The Facebook posting switch per account (D47, facebook-posting.ts): platform admins only, read and set; another
  // tenant's account is a 404, a testmarket account a 409, and every change is audited (FACEBOOK_POSTING_ENABLED/_DISABLED).
  router.get('/v1/admin/accounts/:accountId/facebook-posting', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getFacebookPosting(cloud, staff, param(ctx, 'accountId')));
  }));

  router.post('/v1/admin/accounts/:accountId/facebook-posting', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, FacebookPostingSchema);
    sendJson(ctx.res, 200, await setFacebookPosting(cloud, staff, param(ctx, 'accountId'), input.enabled));
  }));

  // The reply mode per account (D53, reply-drafts.ts): tenant admins only, the same core as the dashboard's Replies
  // column; another tenant's account is a 404 and every change is audited (ACCOUNT_REPLY_MODE_SET, from and to).
  router.post('/v1/admin/accounts/:accountId/reply-mode', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ReplyModeSchema);
    sendJson(ctx.res, 200, await setReplyMode(cloud, staff, param(ctx, 'accountId'), input.mode));
  }));

  // Cities per account (cty-1, D46): any staff member of the tenant reads; admins replace the list (checked in
  // account-locations.ts, audited). Body: { cities: [{ label, active? }] }, at most 20, order kept.
  router.get('/v1/admin/accounts/:accountId/cities', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getAccountCities(cloud, staff, param(ctx, 'accountId')));
  }));

  router.add('PUT', '/v1/admin/accounts/:accountId/cities', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await setAccountCities(cloud, staff, param(ctx, 'accountId'), await readJson(ctx.req)));
  }));
  // The dealership's Facebook groups for warm-up Phase 1 (D49, facebook-groups.ts): any staff member of the tenant
  // reads; a platform admin or the tenant's tenant_admin adds ({ url, name? }), renames ({ name }) and removes
  // (deactivates). Another tenant, or a group under another dealership's path, is 404 NOT_FOUND; changes are audited.
  router.get('/v1/admin/dealerships/:dealershipId/facebook-groups', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, { groups: await listFacebookGroups(cloud, staff, param(ctx, 'dealershipId')) });
  }));

  router.post('/v1/admin/dealerships/:dealershipId/facebook-groups', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 201, await addFacebookGroup(cloud, staff, param(ctx, 'dealershipId'), await readJson(ctx.req)));
  }));

  router.patch('/v1/admin/dealerships/:dealershipId/facebook-groups/:groupId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await renameFacebookGroup(cloud, staff, param(ctx, 'groupId'), await readJson(ctx.req), param(ctx, 'dealershipId')));
  }));

  router.post('/v1/admin/dealerships/:dealershipId/facebook-groups/:groupId/remove', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await removeFacebookGroup(cloud, staff, param(ctx, 'groupId'), param(ctx, 'dealershipId')));
  }));
  inventoryRoutes(router, cloud, { staffOnly, body });
  ghlRoutes(router, cloud, { staffOnly, body });
  assistantConfigRoutes(router, cloud, { staffOnly, body }); // /v1/admin/assistant-config (ai-4, registered by ai-4b)
  assistantFieldsRoutes(router, cloud, { staffOnly, body }); // /v1/admin/assistant-fields (ai-7, D52)
}
