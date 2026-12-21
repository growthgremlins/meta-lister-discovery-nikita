import { bearerToken, HttpError, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { parseLatencyDays, replyLatencies } from '../services/reply-latency.js';
import { exportReplyTraining, trainingDownloadHeaders, trainingJsonl } from '../services/reply-training.js';
import { authenticateStaff } from '../services/tenancy.js';

/*
 * #471, the Dreidas admin's reply figures over the staff JSON API (bearer token):
 * - GET /v1/admin/reply-training/export?tenant_id=…[&dealership_id=…]: the redacted training export as a JSONL download
 *   (services/reply-training.ts). Platform admin only; refuses without a tenant; audited; nothing stored on disk.
 * - GET /v1/admin/reply-latencies[?tenant_id=…][&account_id=…][&days=…]: the reply latency figures per account and day
 *   (services/reply-latency.ts). Platform admin only.
 */
export function replyTrainingRoutes(router: Router, cloud: Cloud): void {
  const platformAdmin = (handler: (ctx: RouteContext, staff: StaffPrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const staff = token ? await authenticateStaff(cloud, token) : null;
    if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    await handler(ctx, staff);
  };

  router.get('/v1/admin/reply-training/export', platformAdmin(async (ctx, staff) => {
    const q = ctx.url.searchParams;
    const exp = await exportReplyTraining(cloud, staff, { tenantId: q.get('tenant_id'), dealershipId: q.get('dealership_id') });
    const body = trainingJsonl(exp);
    ctx.res.writeHead(200, trainingDownloadHeaders(exp, body));
    ctx.res.end(body);
  }));

  router.get('/v1/admin/reply-latencies', platformAdmin(async (ctx, staff) => {
    const q = ctx.url.searchParams;
    sendJson(ctx.res, 200, await replyLatencies(cloud, staff, { tenantId: q.get('tenant_id'), accountId: q.get('account_id'), days: parseLatencyDays(q.get('days')) }));
  }));
}
