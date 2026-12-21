// Admin JSON routes of the assistant configuration (task ai-4-assistant-config-versions), used by
// `meta-lister-admin assistant-config ...`. Registered by adminRoutes (src/cloud/api/admin-api.ts, task ai-4b) with its
// staffOnly and body helpers. See docs/specs/ASSISTANT_CONFIG.md.
import { z } from 'zod';
import { HttpError, sendJson, type RouteContext, type Router } from '../../../shared/http.js';
import type { AdminRouteHelpers } from '../../api/inventory-api.js';
import type { Cloud } from '../../context.js';
import { effectiveConfigForStaff } from './resolve.js';
import { CONFIG_LIMITS } from './schema.js';
import { activateConfigVersion, createConfigDraft, diffConfigVersions, getConfigVersion, listConfigVersions, rollbackConfig } from './store.js';

const PREFIX = '/v1/admin/assistant-config';

const DraftBody = z
  .object({
    dealership_id: z.string().min(1).nullable().optional(),
    source: z.enum(['MANUAL', 'TRAINING_IMPORT']).optional(),
    source_ref: z.string().max(200).optional(),
    based_on_version_id: z.string().min(1).optional(),
    content: z.record(z.unknown()),
  })
  .strict();

const ReviewShape = {
  review_note: z.string().max(CONFIG_LIMITS.maxNoteChars),
  approved_by: z.string().max(120).optional(),
};
const ActivateBody = z.object(ReviewShape).strict();
/** expected_active_version_id: the version rolled back from; another one ACTIVE now means 409 and nothing moves. */
const RollbackBody = z
  .object({ dealership_id: z.string().min(1).nullable().optional(), expected_active_version_id: z.string().min(1).max(64), ...ReviewShape })
  .strict();

/** dealership_id from the query; absent or empty means the global configuration. */
const dealershipQuery = (ctx: RouteContext) => ctx.url.searchParams.get('dealership_id') || null;

export function assistantConfigRoutes(router: Router, cloud: Cloud, { staffOnly, body }: AdminRouteHelpers): void {
  const param = (ctx: RouteContext, name: string) => ctx.params[name]!;

  router.get(`${PREFIX}/versions`, staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, { versions: await listConfigVersions(cloud, staff, { dealershipId: dealershipQuery(ctx) }) });
  }));

  router.post(`${PREFIX}/versions`, staffOnly(async (ctx, staff) => {
    const input = await body(ctx, DraftBody, CONFIG_LIMITS.maxBodyBytes);
    const version = await createConfigDraft(cloud, staff, {
      dealershipId: input.dealership_id ?? null,
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.source_ref === undefined ? {} : { sourceRef: input.source_ref }),
      ...(input.based_on_version_id === undefined ? {} : { basedOnVersionId: input.based_on_version_id }),
      content: input.content,
    });
    sendJson(ctx.res, 201, version);
  }));

  router.get(`${PREFIX}/versions/:versionId`, staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getConfigVersion(cloud, staff, param(ctx, 'versionId')));
  }));

  router.get(`${PREFIX}/versions/:versionId/diff`, staffOnly(async (ctx, staff) => {
    const to = ctx.url.searchParams.get('to');
    if (!to) throw new HttpError(400, 'INVALID_INPUT', 'to: the version to compare with');
    sendJson(ctx.res, 200, await diffConfigVersions(cloud, staff, param(ctx, 'versionId'), to));
  }));

  router.post(`${PREFIX}/versions/:versionId/activate`, staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ActivateBody);
    const review = { reviewNote: input.review_note, ...(input.approved_by === undefined ? {} : { approvedBy: input.approved_by }) };
    sendJson(ctx.res, 200, await activateConfigVersion(cloud, staff, param(ctx, 'versionId'), review));
  }));

  router.post(`${PREFIX}/rollback`, staffOnly(async (ctx, staff) => {
    const input = await body(ctx, RollbackBody);
    sendJson(
      ctx.res,
      200,
      await rollbackConfig(cloud, staff, {
        dealershipId: input.dealership_id ?? null,
        expectedActiveVersionId: input.expected_active_version_id,
        reviewNote: input.review_note,
        ...(input.approved_by === undefined ? {} : { approvedBy: input.approved_by }),
      }),
    );
  }));

  router.get(`${PREFIX}/dealerships/:dealershipId/effective`, staffOnly(async (ctx, staff) => {
    const r = await effectiveConfigForStaff(cloud, staff, param(ctx, 'dealershipId'));
    if (!r.ok) throw r.code === 'NOT_FOUND' ? new HttpError(404, 'NO_SUCH_DEALERSHIP') : new HttpError(409, 'NOT_CONFIGURED', 'No global configuration is active yet.');
    sendJson(ctx.res, 200, r.config);
  }));
}
