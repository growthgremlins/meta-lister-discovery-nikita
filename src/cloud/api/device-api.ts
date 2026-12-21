import { z } from 'zod';
import { bearerToken, HttpError, readJson, Router, sendBytes, sendJson, type RouteContext } from '../../shared/http.js';
import {
  CompletionReportSchema,
  HeartbeatSchema,
  INBOX_HINT_PATH,
  InboxHintSchema,
  InboxReportSchema,
  JobEventsSchema,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
} from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal } from '../context.js';
import { authenticateDevice, issueChallenge, issueDeviceToken, pairDevice, recordHeartbeat } from '../services/devices.js';
import { ingestInbox } from '../services/inbox.js';
import { requestHintedInboxSync } from '../services/reply-drafts.js';
import { liveViewRequestsForDevice } from '../services/live-view.js';
import { beginSend, claimJob, completeJob, recordEvents } from '../services/jobs.js';
import { parseOr400 } from '../services/util.js';
import { getPhotoForDevice } from '../services/vehicles.js';
import { ASSIST_MAX_BODY_BYTES, ASSIST_ROUTE, AssistRequestSchema } from '../../shared/operator-assist.js';
import type { OperatorAssist } from '../services/operator-assist.js';

const PairSchema = z.object({
  code: z.string().min(4).max(40),
  public_key_pem: z.string().min(1).max(2000),
  device_name: z.string().max(80).optional(),
  agent_version: z.string().max(64).optional(),
});
const ChallengeSchema = z.object({ device_id: z.string().min(1).max(64) });
const TokenSchema = z.object({ device_id: z.string().min(1).max(64), nonce: z.string().min(1).max(200), signature: z.string().min(1).max(400) });
const ClaimSchema = z.object({ available_account_ids: z.array(z.string().max(64)).max(50).optional() });
const AttemptSchema = z.object({ attempt_no: z.number().int().positive() });

/** Routes the dealership worker calls. Every one needs the protocol header; all but pairing and sign-in need a device token. */
export function deviceRoutes(router: Router, cloud: Cloud, extras: { operatorAssist?: OperatorAssist; inboxHints?: boolean } = {}): void {
  const versioned =
    (handler: (ctx: RouteContext) => unknown) =>
    async (ctx: RouteContext): Promise<void> => {
      if (ctx.req.headers[PROTOCOL_HEADER] !== String(PROTOCOL_VERSION)) throw new HttpError(426, 'UNSUPPORTED_PROTOCOL');
      await handler(ctx);
    };
  const authed = (handler: (ctx: RouteContext, device: DevicePrincipal) => unknown) =>
    versioned(async (ctx) => {
      const token = bearerToken(ctx.req);
      const device = token ? await authenticateDevice(cloud, token) : null;
      if (!device) throw new HttpError(401, 'DEVICE_AUTH_REQUIRED');
      await handler(ctx, device);
    });
  const body = async <S extends z.ZodTypeAny>(ctx: RouteContext, schema: S, limit?: number) => parseOr400(schema, await readJson(ctx.req, limit));

  router.post('/v1/device/pair', versioned(async (ctx) => {
    const input = await body(ctx, PairSchema);
    sendJson(ctx.res, 201, await pairDevice(cloud, { code: input.code, publicKeyPem: input.public_key_pem, deviceName: input.device_name, agentVersion: input.agent_version }));
  }));

  router.post('/v1/device/auth/challenge', versioned(async (ctx) => {
    sendJson(ctx.res, 200, await issueChallenge(cloud, (await body(ctx, ChallengeSchema)).device_id));
  }));

  router.post('/v1/device/auth/token', versioned(async (ctx) => {
    const input = await body(ctx, TokenSchema);
    sendJson(ctx.res, 200, await issueDeviceToken(cloud, { deviceId: input.device_id, nonce: input.nonce, signature: input.signature }));
  }));

  router.post('/v1/device/heartbeat', authed(async (ctx, device) => {
    const answer = await recordHeartbeat(cloud, device, await body(ctx, HeartbeatSchema));
    // Live views an admin is watching on this box (D44, liv-2); the key is absent when there are none, as before.
    const liveViews = liveViewRequestsForDevice(cloud, device);
    sendJson(ctx.res, 200, liveViews.length > 0 ? { ...answer, live_views: liveViews } : answer);
  }));

  router.post('/v1/device/jobs/claim', authed(async (ctx, device) => {
    const input = await body(ctx, ClaimSchema);
    sendJson(ctx.res, 200, { job: await claimJob(cloud, device, { availableAccountIds: input.available_account_ids }) });
  }));

  router.post('/v1/device/jobs/:jobId/begin-send', authed(async (ctx, device) => {
    const input = await body(ctx, AttemptSchema);
    sendJson(ctx.res, 200, await beginSend(cloud, device, ctx.params['jobId']!, input.attempt_no));
  }));

  router.post('/v1/device/jobs/:jobId/events', authed(async (ctx, device) => {
    sendJson(ctx.res, 200, await recordEvents(cloud, device, ctx.params['jobId']!, await body(ctx, JobEventsSchema)));
  }));

  router.post('/v1/device/jobs/:jobId/complete', authed(async (ctx, device) => {
    sendJson(ctx.res, 200, await completeJob(cloud, device, ctx.params['jobId']!, await body(ctx, CompletionReportSchema, 2_000_000)));
  }));

  router.post('/v1/device/inbox', authed(async (ctx, device) => {
    sendJson(ctx.res, 200, await ingestInbox(cloud, device, await body(ctx, InboxReportSchema, 5_000_000)));
  }));

  // The inbox hint (D69, reply-drafts.ts): the box saw a new message on an open page and asks for a read. Off: the
  // answer says so and the box asks again much later; an older cloud answers 404 and the box does the same.
  router.post(INBOX_HINT_PATH, authed(async (ctx, device) => {
    const input = await body(ctx, InboxHintSchema);
    sendJson(ctx.res, 200, extras.inboxHints ? await requestHintedInboxSync(cloud, device, input.account_id) : { queued: false, reason: 'OFF', retry_after_s: 600 });
  }));

  // The operator's AI fallback (D60, services/operator-assist.ts). Off: 404, and the box stops the job as before.
  router.post(ASSIST_ROUTE, authed(async (ctx, device) => {
    if (!extras.operatorAssist) throw new HttpError(404, 'ASSIST_OFF');
    const request = await body(ctx, AssistRequestSchema, ASSIST_MAX_BODY_BYTES);
    sendJson(ctx.res, 200, { action: await extras.operatorAssist.ask(cloud, device, request) });
  }));

  router.get('/v1/device/photos/:photoId', authed(async (ctx, device) => {
    const photo = await getPhotoForDevice(cloud, device, ctx.params['photoId']!);
    sendBytes(ctx.res, photo.contentType, photo.bytes);
  }));
}
