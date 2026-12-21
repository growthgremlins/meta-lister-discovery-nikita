import type { z } from 'zod';
import { bearerToken, HttpError, readJson, Router, sendJson, type RouteContext } from '../../shared/http.js';
import {
  AgentChallengeRequestSchema,
  AgentKeyRequestSchema,
  AgentPollRequestSchema,
  AgentTokenRequestSchema,
  FetchResultSchema,
  INVENTORY_ROUTES,
  MAX_FETCH_BODY_BYTES,
  POLL_WAIT_MS,
} from '../../shared/inventory-protocol.js';
import type { Cloud, DevicePrincipal } from '../context.js';
import type { BoxFetchBroker } from '../services/box-fetch.js';
import { authenticateAgent, issueAgentChallenge, issueAgentToken, recordAgentPoll, registerAgentKey, type AgentPrincipal } from '../services/device-agents.js';
import { authenticateDevice } from '../services/devices.js';
import { parseOr400 } from '../services/util.js';

/*
 * Routes of the box's inventory agent (contract: src/shared/inventory-protocol.ts; INVENTORY_ROUTES names the paths).
 *
 * Two identities, never mixed:
 * - agent-key is called by the worker with its device token (the existing device sign-in);
 * - challenge and token are the agent's own sign-in with its own key;
 * - poll and result take the agent token only. A device token is refused here, and an agent token is refused by every
 *   other device route, because each kind is looked up in its own table.
 *
 * The protocol version header of the device API is not asked for: these routes are an addition to it and the contract
 * leaves PROTOCOL_VERSION unchanged, so a client that sends the header and one that does not are both served.
 */

const SMALL_BODY = 16_384;
/** A fetch result carries the page as base64 (4 bytes per 3) plus a little JSON around it. */
export const RESULT_BODY_LIMIT = Math.ceil(MAX_FETCH_BODY_BYTES / 3) * 4 + 65_536;

export interface DeviceInventoryRouteOptions {
  /** How long a poll waits for a request. Default POLL_WAIT_MS; tests shorten it. */
  pollWaitMs?: number;
}

export function deviceInventoryRoutes(router: Router, cloud: Cloud, broker: BoxFetchBroker, options: DeviceInventoryRouteOptions = {}): void {
  const pollWaitMs = options.pollWaitMs ?? POLL_WAIT_MS;
  const body = async <S extends z.ZodTypeAny>(ctx: RouteContext, schema: S, limit = SMALL_BODY) => parseOr400(schema, await readJson(ctx.req, limit));
  const asDevice = (handler: (ctx: RouteContext, device: DevicePrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const device = token ? await authenticateDevice(cloud, token) : null;
    if (!device) throw new HttpError(401, 'DEVICE_AUTH_REQUIRED');
    await handler(ctx, device);
  };
  const asAgent = (handler: (ctx: RouteContext, agent: AgentPrincipal) => unknown) => async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const agent = token ? await authenticateAgent(cloud.db, token) : null;
    if (!agent) throw new HttpError(401, 'AGENT_AUTH_REQUIRED');
    await handler(ctx, agent);
  };

  router.post(INVENTORY_ROUTES.agentKey, asDevice(async (ctx, device) => {
    const input = await body(ctx, AgentKeyRequestSchema);
    sendJson(ctx.res, 200, await registerAgentKey(cloud.db, device, input.public_key_pem));
  }));

  router.post(INVENTORY_ROUTES.challenge, async (ctx) => {
    sendJson(ctx.res, 200, await issueAgentChallenge(cloud.db, (await body(ctx, AgentChallengeRequestSchema)).device_id));
  });

  router.post(INVENTORY_ROUTES.token, async (ctx) => {
    const input = await body(ctx, AgentTokenRequestSchema);
    sendJson(ctx.res, 200, await issueAgentToken(cloud.db, { deviceId: input.device_id, nonce: input.nonce, signature: input.signature }));
  });

  router.post(INVENTORY_ROUTES.poll, asAgent(async (ctx, agent) => {
    const report = await body(ctx, AgentPollRequestSchema);
    await recordAgentPoll(cloud.db, agent, report);
    // A poll whose connection closes while it waits leaves the queue, so no request is handed to nobody.
    const gone = new AbortController();
    const onClose = () => {
      if (!ctx.res.writableEnded) gone.abort();
    };
    ctx.res.on('close', onClose);
    let request;
    try {
      request = await broker.take(agent.deviceId, pollWaitMs, gone.signal);
    } finally {
      ctx.res.off('close', onClose);
    }
    if (request === null) {
      ctx.res.writeHead(204, { 'cache-control': 'no-store' });
      ctx.res.end();
      return;
    }
    sendJson(ctx.res, 200, { request });
  }));

  router.post(INVENTORY_ROUTES.result, asAgent(async (ctx, agent) => {
    const result = await body(ctx, FetchResultSchema, RESULT_BODY_LIMIT);
    // Unknown, already given up, or another device's request: all the same answer.
    if (!broker.complete(agent.deviceId, ctx.params['id']!, result)) throw new HttpError(404, 'NO_SUCH_FETCH_REQUEST');
    sendJson(ctx.res, 200, { ok: true });
  }));
}
