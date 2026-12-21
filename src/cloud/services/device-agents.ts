import { createPublicKey } from 'node:crypto';
import { isEd25519PublicKeyPem, randomToken, sha256Hex, verifyB64 } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { agentChallengeText, INVENTORY_AGENT_PURPOSE } from '../../shared/inventory-protocol.js';
import type { DevicePrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { boxFetchFor } from './box-fetch.js';
import { audit, iso, notFound } from './util.js';

/*
 * The identity of a box's inventory agent (meta-lister-inventory.service; contract in src/shared/inventory-protocol.ts).
 *
 * The agent runs as its own system user with its own Ed25519 key. The worker, which holds the device token, registers
 * the agent's public key; the agent then signs a challenge and gets its own short-lived token. The two identities
 * never mix: agent tokens live in device_agent_tokens and are read here only, device tokens live in device_tokens and
 * are read by services/devices.ts only. An agent token opens the inventory fetch routes and nothing else; a device
 * token does not open them.
 *
 * Challenges are kept in this process's memory (two minutes, one use). A cloud restart drops them and the agent asks
 * again; with more than one cloud process an agent would have to reach the same one twice, which the single-process
 * cloud of today always does.
 */

export const AGENT_CHALLENGE_SECONDS = 120;
export const AGENT_TOKEN_TTL_SECONDS = 12 * 3600;
/** Open challenges kept per device; an older one is dropped when a newer one would exceed this. */
const MAX_CHALLENGES_PER_DEVICE = 5;

/** Who an agent token speaks for. Deliberately not a DevicePrincipal: nothing that takes a device accepts it. */
export interface AgentPrincipal {
  kind: 'inventory_agent';
  deviceId: string;
  tenantId: string;
  dealershipId: string;
}

interface Challenge {
  deviceId: string;
  expiresAt: number;
}
const challenges = new Map<string, Challenge>();

function pruneChallenges(now: number, deviceId: string): void {
  const own: string[] = [];
  for (const [nonce, challenge] of challenges) {
    if (challenge.expiresAt <= now) challenges.delete(nonce);
    else if (challenge.deviceId === deviceId) own.push(nonce);
  }
  // A Map keeps insertion order, so the first ones are the oldest.
  while (own.length >= MAX_CHALLENGES_PER_DEVICE) challenges.delete(own.shift()!);
}

/** Two PEM texts of the same key (line endings and spacing aside). */
function sameKey(a: string, b: string): boolean {
  try {
    const der = (pem: string) => createPublicKey(pem).export({ type: 'spki', format: 'der' });
    return der(a).equals(der(b));
  } catch {
    return false;
  }
}

/**
 * Stores the public key of a device's inventory agent. Called by the worker on every start (device token). The same
 * key again changes nothing; a different key replaces it and deletes that device's agent tokens, so only the holder of
 * the new key can get one.
 */
export async function registerAgentKey(db: Db, device: DevicePrincipal, publicKeyPem: string): Promise<{ changed: boolean }> {
  if (!isEd25519PublicKeyPem(publicKeyPem)) throw new HttpError(400, 'INVALID_PUBLIC_KEY', 'the inventory agent key must be an Ed25519 public key in PEM form');
  return db.tx(async (tx) => {
    const row = await tx.one('SELECT status, inventory_agent_public_key_pem FROM devices WHERE device_id = $1 AND tenant_id = $2 FOR UPDATE', [device.deviceId, device.tenantId]);
    if (!row) throw notFound('NO_SUCH_DEVICE');
    if (row['status'] !== 'ACTIVE') throw new HttpError(403, 'DEVICE_NOT_ACTIVE');
    const stored = row['inventory_agent_public_key_pem'] as string | null;
    if (stored !== null && sameKey(stored, publicKeyPem)) return { changed: false };
    await tx.query('UPDATE devices SET inventory_agent_public_key_pem = $2 WHERE device_id = $1', [device.deviceId, publicKeyPem]);
    await tx.query('DELETE FROM device_agent_tokens WHERE device_id = $1', [device.deviceId]);
    await audit(tx, {
      tenantId: device.tenantId,
      actorType: 'device',
      actorId: device.deviceId,
      action: 'INVENTORY_AGENT_KEY_REGISTERED',
      target: device.deviceId,
      data: { replaced: stored !== null, key_sha256: sha256Hex(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })) },
    });
    return { changed: true };
  });
}

/** A nonce for the agent to sign. Only for an active device whose agent key is registered. */
export async function issueAgentChallenge(db: Db, deviceId: string, options: { now?: () => number } = {}): Promise<{ nonce: string; expires_at: string }> {
  const device = await db.one('SELECT status, inventory_agent_public_key_pem FROM devices WHERE device_id = $1', [deviceId]);
  if (!device) throw notFound('NO_SUCH_DEVICE');
  if (device['status'] !== 'ACTIVE') throw new HttpError(403, 'DEVICE_NOT_ACTIVE');
  if (device['inventory_agent_public_key_pem'] === null) throw new HttpError(409, 'AGENT_KEY_NOT_REGISTERED', "the box's worker has not registered the inventory agent's key yet");
  const now = (options.now ?? Date.now)();
  pruneChallenges(now, deviceId);
  const nonce = randomToken(24);
  const expiresAt = now + AGENT_CHALLENGE_SECONDS * 1000;
  challenges.set(nonce, { deviceId, expiresAt });
  return { nonce, expires_at: new Date(expiresAt).toISOString() };
}

/**
 * Exchanges a signed challenge for an agent token. The nonce is spent by the attempt, good signature or not. Only the
 * sha256 of the token is stored.
 */
export async function issueAgentToken(
  db: Db,
  input: { deviceId: string; nonce: string; signature: string },
  options: { now?: () => number } = {},
): Promise<{ token: string; expires_at: string }> {
  const now = (options.now ?? Date.now)();
  const challenge = challenges.get(input.nonce);
  if (!challenge || challenge.deviceId !== input.deviceId) throw new HttpError(401, 'INVALID_CHALLENGE');
  challenges.delete(input.nonce);
  if (challenge.expiresAt <= now) throw new HttpError(401, 'INVALID_CHALLENGE');
  return db.tx(async (tx) => {
    // Locked, so a key change or a revoke at the same moment either finishes first (and this fails) or waits and then
    // deletes the token issued here.
    const device = await tx.one('SELECT tenant_id, status, inventory_agent_public_key_pem FROM devices WHERE device_id = $1 FOR UPDATE', [input.deviceId]);
    if (!device) throw new HttpError(401, 'INVALID_CHALLENGE');
    if (device['status'] !== 'ACTIVE') throw new HttpError(403, 'DEVICE_NOT_ACTIVE');
    const key = device['inventory_agent_public_key_pem'] as string | null;
    if (key === null || !verifyB64(key, agentChallengeText(input.deviceId, input.nonce), input.signature)) throw new HttpError(401, 'BAD_SIGNATURE');
    await tx.query('DELETE FROM device_agent_tokens WHERE device_id = $1 AND expires_at <= now()', [input.deviceId]);
    const token = randomToken();
    const row = await tx.one(
      `INSERT INTO device_agent_tokens (token_hash, device_id, tenant_id, purpose, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING expires_at`,
      [sha256Hex(token), input.deviceId, device['tenant_id'], INVENTORY_AGENT_PURPOSE, AGENT_TOKEN_TTL_SECONDS],
    );
    return { token, expires_at: iso(row!['expires_at']) };
  });
}

/** The agent an agent token belongs to, or null: unknown or expired token, or a device that is no longer active. */
export async function authenticateAgent(db: Db, token: string): Promise<AgentPrincipal | null> {
  const row = await db.one(
    `SELECT d.device_id, d.tenant_id, d.dealership_id FROM device_agent_tokens t JOIN devices d ON d.device_id = t.device_id
     WHERE t.token_hash = $1 AND t.purpose = $2 AND t.expires_at > now() AND d.status = 'ACTIVE'`,
    [sha256Hex(token), INVENTORY_AGENT_PURPOSE],
  );
  return row ? { kind: 'inventory_agent', deviceId: row['device_id'], tenantId: row['tenant_id'], dealershipId: row['dealership_id'] } : null;
}

/** What the agent said about itself with its last poll (validated by the route before it gets here). */
export interface AgentReport {
  instance_id: string;
  version: string;
  capabilities: string[];
  stats?: Record<string, unknown>;
}

/** Records an agent's poll: what it reported and when. */
export async function recordAgentPoll(db: Db, agent: AgentPrincipal, report: AgentReport): Promise<void> {
  await db.query('UPDATE devices SET inventory_agent_status = $2::jsonb, inventory_agent_seen_at = now() WHERE device_id = $1', [agent.deviceId, JSON.stringify(report)]);
}

export interface InventoryAgentStatus {
  deviceId: string;
  /** The worker has registered the agent's key. Without it the agent cannot sign in. */
  keyRegistered: boolean;
  instanceId: string | null;
  version: string | null;
  capabilities: string[];
  /** The agent's own numbers from its last poll (memory, browser open, fetches done, last error), or null. */
  stats: Record<string, unknown> | null;
  /** When the agent last polled, as recorded in the database (ISO), or null when it never has. */
  seenAt: string | null;
  /** When it last polled this cloud process (ISO), or null: never since this process started, or no broker here. */
  lastPollAt: string | null;
}

/** The inventory agent of one device as the dashboard shows it, or null when the tenant has no such device. */
export async function inventoryAgentStatus(db: Db, tenantId: string, deviceId: string): Promise<InventoryAgentStatus | null> {
  const row = await db.one(
    'SELECT inventory_agent_public_key_pem IS NOT NULL AS has_key, inventory_agent_status, inventory_agent_seen_at FROM devices WHERE device_id = $1 AND tenant_id = $2',
    [deviceId, tenantId],
  );
  if (!row) return null;
  const said = (row['inventory_agent_status'] ?? {}) as Partial<AgentReport>;
  const polled = boxFetchFor(db)?.lastPollAt(deviceId) ?? null;
  return {
    deviceId,
    keyRegistered: row['has_key'] === true,
    instanceId: typeof said.instance_id === 'string' ? said.instance_id : null,
    version: typeof said.version === 'string' ? said.version : null,
    capabilities: Array.isArray(said.capabilities) ? said.capabilities.filter((c): c is string => typeof c === 'string') : [],
    stats: said.stats && typeof said.stats === 'object' ? said.stats : null,
    seenAt: row['inventory_agent_seen_at'] ? iso(row['inventory_agent_seen_at']) : null,
    lastPollAt: polled === null ? null : new Date(polled).toISOString(),
  };
}
