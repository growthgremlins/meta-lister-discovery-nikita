import { z } from 'zod';

/*
 * The wire contract between the cloud and the box's inventory agent (meta-lister-inventory.service), 2026-12-01.
 *
 * The agent is a page fetcher, nothing more. The cloud runs the whole inventory pipeline (robots.txt rules, rate
 * limits, extraction, normalization, sync, preview); for a source whose collector is the box, each single request the
 * cloud's safe fetcher would make is handed to that dealership's box, which loads the address in its own ordinary
 * headed browser and returns the raw response. The agent keeps no inventory and makes no decision.
 *
 * Additive to the device API: PROTOCOL_VERSION is not changed. The agent has its own key and its own token; a device
 * token is never accepted on agent routes and an agent token is never accepted anywhere else.
 */

export const INVENTORY_AGENT_CAPABILITY = 'inventory_fetch_v1';
export const INVENTORY_AGENT_PURPOSE = 'inventory';

/** Routes, all under the device API. */
export const INVENTORY_ROUTES = {
  /** Worker (device token): registers the agent's Ed25519 public key. Idempotent; a new key drops the old tokens. */
  agentKey: '/v1/device/inventory/agent-key',
  /** Agent: asks for a nonce to sign. */
  challenge: '/v1/device/inventory/auth/challenge',
  /** Agent: exchanges the signed nonce for an agent token. */
  token: '/v1/device/inventory/auth/token',
  /** Agent (agent token): reports health and waits up to POLL_WAIT_MS for one fetch request. 204 when there is none. */
  poll: '/v1/device/inventory/fetch/poll',
  /** Agent (agent token): the outcome of one fetch request. `:id` is the request id. */
  result: '/v1/device/inventory/fetch/:id/result',
} as const;

export const POLL_WAIT_MS = 25_000;
/** Largest response body the agent returns (before base64). Larger bodies are an error, never truncated. */
export const MAX_FETCH_BODY_BYTES = 12 * 1024 * 1024;

export const AgentKeyRequestSchema = z.object({ public_key_pem: z.string().min(80).max(2000) }).strict();

export const AgentChallengeRequestSchema = z.object({ device_id: z.string().min(1).max(100) }).strict();
export const AgentChallengeResponseSchema = z.object({ nonce: z.string().min(16).max(200), expires_at: z.string() }).strict();

/** The agent signs the UTF-8 text `inventory-agent:<device_id>:<nonce>` with its Ed25519 key (base64 signature). */
export function agentChallengeText(deviceId: string, nonce: string): string {
  return `inventory-agent:${deviceId}:${nonce}`;
}
export const AgentTokenRequestSchema = z.object({ device_id: z.string().min(1).max(100), nonce: z.string().min(16).max(200), signature: z.string().min(40).max(400) }).strict();
export const AgentTokenResponseSchema = z.object({ token: z.string().min(20), expires_at: z.string() }).strict();

export const AgentStatsSchema = z
  .object({
    /** Resident memory of the agent and its browser, MiB. */
    memory_mib: z.number().nonnegative().optional(),
    /** MemAvailable of the machine, MiB. */
    machine_available_mib: z.number().nonnegative().optional(),
    browser_open: z.boolean().optional(),
    fetches_done: z.number().int().nonnegative().optional(),
    last_error: z.string().max(500).optional(),
  })
  .strict();

export const AgentPollRequestSchema = z
  .object({
    /** Random per process start; a new value tells the cloud the agent restarted. */
    instance_id: z.string().min(8).max(100),
    version: z.string().max(100),
    capabilities: z.array(z.string().max(100)).max(20),
    stats: AgentStatsSchema.optional(),
  })
  .strict();

/**
 * One request for the box's browser.
 * - `document`: the raw body of the main response of a navigation to `url`. The page's scripts are not run and no
 *   subresource is loaded. Redirects are followed by the browser only onto `allowed_hosts`.
 * - `image`: the same for an image address.
 */
export const FetchRequestSchema = z
  .object({
    id: z.string().min(8).max(100),
    url: z.string().url().max(2048),
    kind: z.enum(['document', 'image']),
    /** Host names the navigation may end on (the source's host and its listed photo hosts). "*.x.com" covers subdomains. */
    allowed_hosts: z.array(z.string().max(255)).min(1).max(60),
    timeout_ms: z.number().int().min(1000).max(120_000),
    max_bytes: z.number().int().min(1).max(MAX_FETCH_BODY_BYTES),
  })
  .strict();
export type FetchRequest = z.infer<typeof FetchRequestSchema>;

export const AgentPollResponseSchema = z.object({ request: FetchRequestSchema }).strict();

/** Why the box could not produce a response. A site's own answer (403, 404, a challenge page) is `ok: true`. */
export const FETCH_FAILURE_CODES = [
  'NETWORK', // DNS, connection, TLS
  'TIMEOUT',
  'HOST_NOT_ALLOWED', // the navigation left allowed_hosts
  'ADDRESS_NOT_ALLOWED', // the address is not public (loopback, private, link-local, tailnet)
  'TOO_LARGE',
  'BROWSER', // the browser could not start or crashed
  'LOW_MEMORY', // the machine is short of memory; the browser was not started
] as const;

export const FetchResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      status: z.number().int().min(100).max(599),
      /** The address the response came from, after redirects. */
      final_url: z.string().url().max(2048),
      /** Lower-case names. Only: content-type, retry-after, cf-mitigated, server, x-robots-tag, last-modified, etag. */
      headers: z.record(z.string().max(100), z.string().max(2000)),
      body_base64: z.string(),
      elapsed_ms: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ ok: z.literal(false), code: z.enum(FETCH_FAILURE_CODES), detail: z.string().max(500) }).strict(),
]);
export type FetchResultBody = z.infer<typeof FetchResultSchema>;
