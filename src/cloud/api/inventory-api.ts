import { z } from 'zod';
import { HttpError, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { SOURCE_KINDS } from '../inventory/model.js';
import { previewOptionsOf, previewSource } from '../inventory/preview/index.js';
import { inventorySyncFor, setSourceSyncRules } from '../inventory/sync/index.js';
import {
  CANDIDATE_STATES,
  COLLECTORS,
  createInventorySource,
  disableInventorySource,
  getInventorySource,
  getSyncRun,
  listCandidates,
  listInventorySources,
  listObservations,
  listSyncRuns,
  pauseInventorySource,
  resumeInventorySource,
  updateInventorySource,
  type Collector,
} from '../services/inventory-sources.js';

/** The helpers adminRoutes already builds: staff sign-in and a checked JSON body. */
export interface AdminRouteHelpers {
  staffOnly(handler: (ctx: RouteContext, staff: StaffPrincipal) => unknown): (ctx: RouteContext) => Promise<void>;
  body<S extends z.ZodTypeAny>(ctx: RouteContext, schema: S, limit?: number): Promise<z.output<S>>;
}

const SourceBody = z
  .object({
    dealership_id: z.string().min(1),
    kind: z.enum(SOURCE_KINDS),
    name: z.string(),
    base_url: z.string(),
    authorization_note: z.string(),
    refresh_interval_minutes: z.number().int().optional(),
    config: z.record(z.unknown()).optional(),
    // Who reads the website: this cloud, or a box of the same dealership (the service checks the device).
    collector: z.enum(COLLECTORS).optional(),
    collector_device_id: z.string().min(1).max(100).nullable().optional(),
  })
  .strict();
const SourcePatchBody = z
  .object({
    name: z.string().optional(),
    base_url: z.string().optional(),
    authorization_note: z.string().optional(),
    refresh_interval_minutes: z.number().int().optional(),
    config: z.record(z.unknown()).optional(),
    collector: z.enum(COLLECTORS).optional(),
    collector_device_id: z.string().min(1).max(100).nullable().optional(),
  })
  .strict();

/** The collector fields of a body, passed on only when the caller sent them (an absent field changes nothing). */
function collectorOf(input: { collector?: Collector | undefined; collector_device_id?: string | null | undefined }) {
  return {
    ...(input.collector === undefined ? {} : { collector: input.collector }),
    ...(input.collector_device_id === undefined ? {} : { collector_device_id: input.collector_device_id }),
  };
}
const ResumeBody = z.object({ authorization_note: z.string().optional() }).strict();
const DisableBody = z.object({ reason: z.string().max(500).optional() }).strict();

function query(ctx: RouteContext, name: string): string | undefined {
  const value = ctx.url.searchParams.get(name);
  return value === null || value === '' ? undefined : value;
}

function limitParam(ctx: RouteContext): number | undefined {
  const raw = query(ctx, 'limit');
  if (raw === undefined) return undefined;
  if (!/^\d{1,4}$/.test(raw)) throw new HttpError(400, 'INVALID_INPUT', 'limit: a whole number');
  return Number(raw);
}

/**
 * Admin JSON API for inventory sources (D24), under /v1/admin/inventory. Sources: create, list, get, change (both take
 * `collector` 'CLOUD' | 'BOX' and `collector_device_id`, and every source answer carries them), pause,
 * resume, disable, change sync rules (admins), and run now (POST .../run: 202 with the run id; the run itself happens
 * in the cloud's inventory scheduler, 503 SYNC_NOT_RUNNING when this process has none, 409 SYNC_BUSY when it is at
 * its concurrency cap). Runs, observations and candidates: read only. Another tenant's source, run or candidate
 * filter answers 404.
 */
export function inventoryRoutes(router: Router, cloud: Cloud, { staffOnly, body }: AdminRouteHelpers): void {
  const param = (ctx: RouteContext, name: string) => ctx.params[name]!;

  router.post('/v1/admin/inventory/sources', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, SourceBody);
    const source = await createInventorySource(cloud, staff, {
      dealershipId: input.dealership_id,
      kind: input.kind,
      name: input.name,
      baseUrl: input.base_url,
      authorizationNote: input.authorization_note,
      ...(input.refresh_interval_minutes === undefined ? {} : { refreshIntervalMinutes: input.refresh_interval_minutes }),
      ...(input.config === undefined ? {} : { config: input.config }),
      ...collectorOf(input),
    });
    sendJson(ctx.res, 201, source);
  }));

  router.get('/v1/admin/inventory/sources', staffOnly(async (ctx, staff) => {
    const dealershipId = query(ctx, 'dealership_id');
    sendJson(ctx.res, 200, await listInventorySources(cloud, staff, dealershipId === undefined ? {} : { dealershipId }));
  }));

  router.get('/v1/admin/inventory/sources/:sourceId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getInventorySource(cloud, staff, param(ctx, 'sourceId')));
  }));

  router.patch('/v1/admin/inventory/sources/:sourceId', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, SourcePatchBody);
    const patch = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.base_url === undefined ? {} : { baseUrl: input.base_url }),
      ...(input.authorization_note === undefined ? {} : { authorizationNote: input.authorization_note }),
      ...(input.refresh_interval_minutes === undefined ? {} : { refreshIntervalMinutes: input.refresh_interval_minutes }),
      ...(input.config === undefined ? {} : { config: input.config }),
      ...collectorOf(input),
    };
    sendJson(ctx.res, 200, await updateInventorySource(cloud, staff, param(ctx, 'sourceId'), patch));
  }));

  router.post('/v1/admin/inventory/sources/:sourceId/pause', staffOnly(async (ctx, staff) => {
    await body(ctx, z.object({}).strict());
    sendJson(ctx.res, 200, await pauseInventorySource(cloud, staff, param(ctx, 'sourceId')));
  }));

  router.post('/v1/admin/inventory/sources/:sourceId/resume', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, ResumeBody);
    const options = input.authorization_note === undefined ? {} : { authorizationNote: input.authorization_note };
    sendJson(ctx.res, 200, await resumeInventorySource(cloud, staff, param(ctx, 'sourceId'), options));
  }));

  router.post('/v1/admin/inventory/sources/:sourceId/disable', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, DisableBody);
    sendJson(ctx.res, 200, await disableInventorySource(cloud, staff, param(ctx, 'sourceId'), input.reason));
  }));

  router.post('/v1/admin/inventory/sources/:sourceId/run', staffOnly(async (ctx, staff) => {
    await body(ctx, z.object({}).strict());
    const sourceId = param(ctx, 'sourceId');
    await getInventorySource(cloud, staff, sourceId);
    const scheduler = inventorySyncFor(cloud);
    if (!scheduler) throw new HttpError(503, 'SYNC_NOT_RUNNING', 'inventory sync is not running in this cloud process');
    const started = await scheduler.runNow(staff, sourceId);
    sendJson(ctx.res, 202, { run_id: started.runId });
  }));

  // The staff website test: probe and a bounded sample read with the sync's own fetcher; imports nothing.
  router.post('/v1/admin/inventory/sources/:sourceId/probe', staffOnly(async (ctx, staff) => {
    await body(ctx, z.object({}).strict());
    const sourceId = param(ctx, 'sourceId');
    await getInventorySource(cloud, staff, sourceId);
    const scheduler = inventorySyncFor(cloud);
    if (!scheduler) throw new HttpError(503, 'SYNC_NOT_RUNNING', 'inventory sync is not running in this cloud process');
    const preview = await previewSource(cloud, staff, sourceId, previewOptionsOf(scheduler));
    sendJson(ctx.res, 200, preview);
  }));

  // Router has no put() helper; add() takes any method.
  router.add('PUT', '/v1/admin/inventory/sources/:sourceId/sync-rules', staffOnly(async (ctx, staff) => {
    const input = await body(ctx, z.unknown());
    sendJson(ctx.res, 200, await setSourceSyncRules(cloud, staff, param(ctx, 'sourceId'), input));
  }));

  router.get('/v1/admin/inventory/runs', staffOnly(async (ctx, staff) => {
    const sourceId = query(ctx, 'source_id');
    const limit = limitParam(ctx);
    sendJson(ctx.res, 200, await listSyncRuns(cloud, staff, { ...(sourceId === undefined ? {} : { sourceId }), ...(limit === undefined ? {} : { limit }) }));
  }));

  router.get('/v1/admin/inventory/runs/:runId', staffOnly(async (ctx, staff) => {
    sendJson(ctx.res, 200, await getSyncRun(cloud, staff, param(ctx, 'runId')));
  }));

  router.get('/v1/admin/inventory/runs/:runId/observations', staffOnly(async (ctx, staff) => {
    const limit = limitParam(ctx);
    sendJson(ctx.res, 200, await listObservations(cloud, staff, param(ctx, 'runId'), limit === undefined ? {} : { limit }));
  }));

  router.get('/v1/admin/inventory/candidates', staffOnly(async (ctx, staff) => {
    const sourceId = query(ctx, 'source_id');
    const rawState = query(ctx, 'state');
    const state = rawState === undefined ? undefined : z.enum(CANDIDATE_STATES).safeParse(rawState);
    if (state && !state.success) throw new HttpError(400, 'INVALID_INPUT', `state: one of ${CANDIDATE_STATES.join(', ')}`);
    const limit = limitParam(ctx);
    sendJson(ctx.res, 200, await listCandidates(cloud, staff, {
      ...(sourceId === undefined ? {} : { sourceId }),
      ...(state ? { state: state.data } : {}),
      ...(limit === undefined ? {} : { limit }),
    }));
  }));
}
