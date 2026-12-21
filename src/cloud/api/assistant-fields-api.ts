// Admin JSON routes of the per-dealership assistant fields (task ai-7-dealership-fields, owner decision D52), used by
// `meta-lister-admin assistant-fields show|set`. Registered by adminRoutes (admin-api.ts) with its staffOnly and body
// helpers. Any staff member of the dealership's tenant reads them; only an admin sets or clears them. The store
// (src/cloud/assistant/dealership-fields.ts) validates every value and audits the changed keys, never the values.
// See docs/ops/ASSISTANT_FIELDS.md.
import { z } from 'zod';
import { sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { getDealershipFields, setDealershipFields } from '../assistant/dealership-fields.js';
import type { Cloud } from '../context.js';
import type { AdminRouteHelpers } from './inventory-api.js';

const PREFIX = '/v1/admin/assistant-fields';

/** The store checks each key and value itself; the body only has to be { set?: {...}, clear?: [...] }. */
const ChangeBody = z
  .object({
    set: z.record(z.unknown()).optional(),
    clear: z.array(z.unknown()).max(200).optional(),
  })
  .strict();

export function assistantFieldsRoutes(router: Router, cloud: Cloud, { staffOnly, body }: AdminRouteHelpers): void {
  const dealership = (ctx: RouteContext) => ctx.params['dealershipId']!;

  router.get(`${PREFIX}/:dealershipId`, staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getDealershipFields(cloud, staff, dealership(ctx)));
  }));

  router.patch(`${PREFIX}/:dealershipId`, staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ChangeBody, 64 * 1024);
    sendJson(ctx.res, 200, await setDealershipFields(cloud, staff, dealership(ctx), {
      ...(input.set === undefined ? {} : { set: input.set }),
      ...(input.clear === undefined ? {} : { clear: input.clear }),
    }));
  }));
}
