import { z } from 'zod';
import { bearerToken, HttpError, readJson, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { getControls, pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../services/controls.js';
import { dealershipDiagnostics } from '../services/diagnostics.js';
import { healthReport } from '../services/health.js';
import {
  listDealerships,
  listPairingCodes,
  listTenants,
  moveAccount,
  renameAccount,
  renameDevice,
  revokePairingCode,
  setAccountEnabled,
} from '../services/onboarding.js';
import { authenticateStaff } from '../services/tenancy.js';
import { parseOr400 } from '../services/util.js';

const RenameAccountSchema = z.object({
  display_name: z.string().min(1).max(80).optional(),
  external_handle: z.string().max(120).nullable().optional(),
});
const MoveAccountSchema = z.object({ device_id: z.string().min(1).max(64) });
const RenameDeviceSchema = z.object({ name: z.string().min(1).max(80) });
// A plain reason is required for every pause and resume; it is audited and shown to staff (never put a secret in it).
const ControlSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('PLATFORM'), reason: z.string().trim().min(1).max(500) }),
  z.object({ scope: z.literal('DEALERSHIP'), dealership_id: z.string().min(1).max(64), reason: z.string().trim().min(1).max(500) }),
]);

/**
 * Onboarding, account lifecycle and support diagnostics (issue #31). Registered from adminRoutes. Every service
 * checks the tenant, so another tenant's dealership, account, device or pairing code answers 404.
 */
export function onboardingRoutes(router: Router, cloud: Cloud): void {
  const staffOnly = (handler: (ctx: RouteContext, staff: StaffPrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const staff = token ? await authenticateStaff(cloud, token) : null;
    if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    await handler(ctx, staff);
  };
  const body = async <S extends z.ZodTypeAny>(ctx: RouteContext, schema: S) => parseOr400(schema, await readJson(ctx.req));
  const param = (ctx: RouteContext, name: string) => ctx.params[name]!;

  // A platform_admin sees every tenant; anyone else only its own (onb-1).
  router.get('/v1/admin/tenants', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listTenants(cloud, staff))));
  router.get('/v1/admin/dealerships', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await listDealerships(cloud, staff))));

  router.post('/v1/admin/accounts/:accountId/rename', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, RenameAccountSchema);
    sendJson(ctx.res, 200, await renameAccount(cloud, staff, param(ctx, 'accountId'), { displayName: input.display_name, externalHandle: input.external_handle }));
  }));
  router.post('/v1/admin/accounts/:accountId/disable', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await setAccountEnabled(cloud, staff, param(ctx, 'accountId'), false));
  }));
  router.post('/v1/admin/accounts/:accountId/enable', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await setAccountEnabled(cloud, staff, param(ctx, 'accountId'), true));
  }));
  router.post('/v1/admin/accounts/:accountId/move', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, MoveAccountSchema);
    sendJson(ctx.res, 200, await moveAccount(cloud, staff, param(ctx, 'accountId'), input.device_id));
  }));

  router.get('/v1/admin/pairing-codes', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await listPairingCodes(cloud, staff, ctx.url.searchParams.get('dealership_id') || undefined));
  }));
  router.post('/v1/admin/pairing-codes/:ref/revoke', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await revokePairingCode(cloud, staff, param(ctx, 'ref')))));

  router.post('/v1/admin/devices/:deviceId/rename', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, RenameDeviceSchema);
    sendJson(ctx.res, 200, await renameDevice(cloud, staff, param(ctx, 'deviceId'), input.name));
  }));

  // obs-1: read-only health rollup; tenant staff see their own dealerships, the platform admin sees all.
  router.get('/v1/admin/health', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await healthReport(cloud, staff))));

  /*
   * Work controls (ops-3, services/controls.ts): pause and resume unsafe work for one dealership or the platform. The
   * platform pause does not stop the GHL runner (GHL links have their own pause); every response says so in ghl_runner.
   */
  router.get('/v1/admin/controls', staffOnly(async (ctx, staff) => sendJson(ctx.res, 200, await getControls(cloud, staff))));
  router.post('/v1/admin/controls/pause', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ControlSchema);
    sendJson(ctx.res, 200, input.scope === 'PLATFORM'
      ? await pausePlatform(cloud, staff, input.reason)
      : await pauseDealership(cloud, staff, input.dealership_id, input.reason));
  }));
  router.post('/v1/admin/controls/resume', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ControlSchema);
    sendJson(ctx.res, 200, input.scope === 'PLATFORM'
      ? await resumePlatform(cloud, staff, input.reason)
      : await resumeDealership(cloud, staff, input.dealership_id, input.reason));
  }));

  router.get('/v1/admin/diagnostics/dealerships/:dealershipId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await dealershipDiagnostics(cloud, staff, param(ctx, 'dealershipId')));
  }));
}
