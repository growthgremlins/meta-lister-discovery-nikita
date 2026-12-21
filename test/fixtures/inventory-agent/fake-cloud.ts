import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomToken, verifyB64 } from '../../../src/shared/crypto.js';
import {
  AgentChallengeRequestSchema,
  AgentPollRequestSchema,
  AgentTokenRequestSchema,
  agentChallengeText,
  FetchResultSchema,
  INVENTORY_ROUTES,
  type FetchRequest,
  type FetchResultBody,
} from '../../../src/shared/inventory-protocol.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../../src/shared/protocol.js';

/*
 * An in-process stand-in for the cloud's agent routes, on loopback. It follows the contract file: the protocol
 * header, strict request bodies, a one-use nonce, a real Ed25519 check of the signed challenge text against the
 * registered public key, bearer tokens that can expire or be revoked, a poll that answers 204 when nothing waits.
 */

export interface FakeCloud {
  url: string;
  deviceId: string;
  /** What the worker does on its start; null takes the registration away again. */
  registerKey(publicKeyPem: string | null): void;
  enqueue(request: FetchRequest): void;
  /** Every token issued so far stops working (the next call answers 401). */
  revokeTokens(): void;
  /** Lifetime of the tokens issued from now on. */
  tokenLifetimeMs: number;
  /** Request ids the result route answers 404 for. */
  forget: Set<string>;
  polls: { instance_id: string; version: string; capabilities: string[]; stats?: Record<string, unknown> }[];
  results: Map<string, FetchResultBody>;
  counts: { challenges: number; challengesRefused: number; tokens: number; tokensRefused: number; unauthorized: number; resultPosts: number };
  /** Bodies or headers that broke the contract; a correct agent leaves this empty. */
  violations: string[];
  waitForResult(id: string, timeoutMs?: number): Promise<FetchResultBody>;
  close(): Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

export async function startFakeCloud(deviceId = 'dev_test_box_1', pollWaitMs = 40): Promise<FakeCloud> {
  let publicKeyPem: string | null = null;
  const nonces = new Set<string>();
  const tokens = new Map<string, number>();
  const queue: FetchRequest[] = [];
  const waiters = new Map<string, (body: FetchResultBody) => void>();

  const cloud: FakeCloud = {
    url: '',
    deviceId,
    registerKey: (pem) => {
      publicKeyPem = pem;
      tokens.clear();
    },
    enqueue: (request) => void queue.push(request),
    revokeTokens: () => tokens.clear(),
    tokenLifetimeMs: 3_600_000,
    forget: new Set(),
    polls: [],
    results: new Map(),
    counts: { challenges: 0, challengesRefused: 0, tokens: 0, tokensRefused: 0, unauthorized: 0, resultPosts: 0 },
    violations: [],
    waitForResult: (id, timeoutMs = 30_000) =>
      new Promise<FetchResultBody>((resolve, reject) => {
        const have = cloud.results.get(id);
        if (have) return resolve(have);
        const timer = setTimeout(() => reject(new Error(`no result for ${id} within ${timeoutMs} ms`)), timeoutMs);
        waiters.set(id, (body) => {
          clearTimeout(timer);
          resolve(body);
        });
      }),
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) {
      res.writeHead(status).end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

  const authorized = (req: IncomingMessage): boolean => {
    const header = req.headers['authorization'] ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const expires = tokens.get(token);
    return expires !== undefined && expires > Date.now();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.headers[PROTOCOL_HEADER] !== String(PROTOCOL_VERSION)) {
      cloud.violations.push(`${path}: protocol header missing`);
      return send(res, 426, { error: 'UNSUPPORTED_PROTOCOL' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    const body = await readJson(req);

    if (path === INVENTORY_ROUTES.challenge) {
      cloud.counts.challenges += 1;
      const parsed = AgentChallengeRequestSchema.safeParse(body);
      if (!parsed.success) return cloud.violations.push('challenge: bad body'), send(res, 400, { error: 'BAD_REQUEST' });
      if (parsed.data.device_id !== deviceId || publicKeyPem === null) {
        cloud.counts.challengesRefused += 1;
        return send(res, 403, { error: 'AGENT_KEY_NOT_REGISTERED' });
      }
      const nonce = randomToken(24);
      nonces.add(nonce);
      return send(res, 200, { nonce, expires_at: new Date(Date.now() + 60_000).toISOString() });
    }

    if (path === INVENTORY_ROUTES.token) {
      cloud.counts.tokens += 1;
      const parsed = AgentTokenRequestSchema.safeParse(body);
      if (!parsed.success) return cloud.violations.push('token: bad body'), send(res, 400, { error: 'BAD_REQUEST' });
      const { device_id, nonce, signature } = parsed.data;
      const known = nonces.delete(nonce);
      if (!known || device_id !== deviceId || publicKeyPem === null || !verifyB64(publicKeyPem, agentChallengeText(device_id, nonce), signature)) {
        cloud.counts.tokensRefused += 1;
        return send(res, 401, { error: 'BAD_SIGNATURE' });
      }
      const token = randomToken(32);
      const expiresAt = Date.now() + cloud.tokenLifetimeMs;
      tokens.set(token, expiresAt);
      return send(res, 200, { token, expires_at: new Date(expiresAt).toISOString() });
    }

    if (!authorized(req)) {
      cloud.counts.unauthorized += 1;
      return send(res, 401, { error: 'UNAUTHORIZED' });
    }

    if (path === INVENTORY_ROUTES.poll) {
      const parsed = AgentPollRequestSchema.safeParse(body);
      if (!parsed.success) return cloud.violations.push(`poll: bad body ${parsed.error.message}`), send(res, 400, { error: 'BAD_REQUEST' });
      cloud.polls.push(parsed.data);
      if (queue.length === 0) await new Promise((resolve) => setTimeout(resolve, pollWaitMs));
      const request = queue.shift();
      return request ? send(res, 200, { request }) : send(res, 204);
    }

    const result = /^\/v1\/device\/inventory\/fetch\/([^/]+)\/result$/.exec(path);
    if (result) {
      cloud.counts.resultPosts += 1;
      const id = decodeURIComponent(result[1]!);
      const parsed = FetchResultSchema.safeParse(body);
      if (!parsed.success) return cloud.violations.push(`result: bad body ${parsed.error.message}`), send(res, 400, { error: 'BAD_REQUEST' });
      if (cloud.forget.has(id)) return send(res, 404, { error: 'NOT_FOUND' });
      cloud.results.set(id, parsed.data);
      waiters.get(id)?.(parsed.data);
      waiters.delete(id);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'NOT_FOUND' });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cloud.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return cloud;
}
