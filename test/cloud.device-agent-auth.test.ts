import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import {
  AGENT_CHALLENGE_SECONDS,
  AGENT_TOKEN_TTL_SECONDS,
  authenticateAgent,
  inventoryAgentStatus,
  issueAgentChallenge,
  issueAgentToken,
  registerAgentKey,
} from '../src/cloud/services/device-agents.js';
import { authenticateDevice, deviceAuthText, revokeDevice } from '../src/cloud/services/devices.js';
import { generateEd25519, sha256Hex, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import { agentChallengeText, INVENTORY_ROUTES } from '../src/shared/inventory-protocol.js';
import { silentLogger } from '../src/shared/log.js';
import { liveViewStreamPath, PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { deviceToken, handshakeStatus, wsUrl } from './helpers/enrollment.js';

/*
 * The identity of the box's inventory agent (src/cloud/services/device-agents.ts): its own key, its own challenge and
 * its own token, kept completely apart from the device's. Everything runs in this process against a throwaway
 * database; the "agent" is a key pair made here.
 */

let t: TestCloud;
let server: CloudServer;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, boxFetch: { pollWaitMs: 50 } });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

interface Box {
  device: DevicePrincipal;
  deviceKeys: KeyPairPem;
  agentKeys: KeyPairPem;
}

/** A paired box whose worker has registered an inventory agent key. */
async function boxWithAgent(): Promise<Box> {
  const { device, keys } = await pairTestDevice(t);
  const agentKeys = generateEd25519();
  expect(await registerAgentKey(t.cloud.db, device, agentKeys.publicKeyPem)).toEqual({ changed: true });
  return { device, deviceKeys: keys, agentKeys };
}

async function agentToken(box: Box, keys: KeyPairPem = box.agentKeys): Promise<string> {
  const { nonce } = await issueAgentChallenge(t.cloud.db, box.device.deviceId);
  const signature = signB64(keys.privateKeyPem, agentChallengeText(box.device.deviceId, nonce));
  return (await issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce, signature })).token;
}

const tokenRows = async (deviceId: string) => t.cloud.db.query('SELECT * FROM device_agent_tokens WHERE device_id = $1', [deviceId]);

async function post(path: string, token: string | null, body: unknown, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(server.url + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as any };
}
const versioned = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
const POLL_BODY = { instance_id: 'instance-0001', version: '0.1.0', capabilities: ['inventory_fetch_v1'] };
const HEARTBEAT = { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] };

describe('registering the agent key', () => {
  it('accepts only an Ed25519 public key; the same key again changes nothing; a new key replaces it and drops the old tokens', async () => {
    const { device } = await pairTestDevice(t);
    await expect(registerAgentKey(t.cloud.db, device, 'not a key')).rejects.toMatchObject({ status: 400, code: 'INVALID_PUBLIC_KEY' });
    const rsa = (await import('node:crypto')).generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await expect(registerAgentKey(t.cloud.db, device, rsa)).rejects.toMatchObject({ code: 'INVALID_PUBLIC_KEY' });
    // Without a registered key the agent cannot even ask for a challenge.
    await expect(issueAgentChallenge(t.cloud.db, device.deviceId)).rejects.toMatchObject({ status: 409, code: 'AGENT_KEY_NOT_REGISTERED' });

    const first = generateEd25519();
    expect(await registerAgentKey(t.cloud.db, device, first.publicKeyPem)).toEqual({ changed: true });
    const box: Box = { device, deviceKeys: first, agentKeys: first };
    const token = await agentToken(box);
    expect(await authenticateAgent(t.cloud.db, token)).toMatchObject({ deviceId: device.deviceId, tenantId: t.tenantId, dealershipId: t.dealershipId });

    // The worker registers on every start: the same key (also with other line endings) is a no-op and keeps the token.
    expect(await registerAgentKey(t.cloud.db, device, first.publicKeyPem)).toEqual({ changed: false });
    expect(await registerAgentKey(t.cloud.db, device, first.publicKeyPem.replace(/\n/g, '\r\n'))).toEqual({ changed: false });
    expect(await authenticateAgent(t.cloud.db, token)).not.toBeNull();

    // A different key: the old key's token is gone, and the old key can no longer sign in.
    const second = generateEd25519();
    expect(await registerAgentKey(t.cloud.db, device, second.publicKeyPem)).toEqual({ changed: true });
    expect(await authenticateAgent(t.cloud.db, token)).toBeNull();
    expect(await tokenRows(device.deviceId)).toEqual([]);
    await expect(agentToken(box, first)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    expect(await authenticateAgent(t.cloud.db, await agentToken(box, second))).not.toBeNull();

    // The device key itself is untouched by all of this.
    const stored = await t.cloud.db.one('SELECT public_key_pem, inventory_agent_public_key_pem FROM devices WHERE device_id = $1', [device.deviceId]);
    expect(stored!['inventory_agent_public_key_pem']).toBe(second.publicKeyPem);
    expect(stored!['public_key_pem']).not.toBe(second.publicKeyPem);
    const audits = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'INVENTORY_AGENT_KEY_REGISTERED' AND target = $1 ORDER BY at, (data ->> 'replaced')", [device.deviceId]);
    expect(audits.map((a) => a['data']['replaced'])).toEqual([false, true]);
  });
});

describe('agent sign-in', () => {
  it('issues a token only for the challenge signed with the agent key, and a nonce works once', async () => {
    const box = await boxWithAgent();
    const { nonce, expires_at } = await issueAgentChallenge(t.cloud.db, box.device.deviceId);
    expect(Date.parse(expires_at) - Date.now()).toBeLessThanOrEqual(AGENT_CHALLENGE_SECONDS * 1000);
    const text = agentChallengeText(box.device.deviceId, nonce);
    expect(text).toBe(`inventory-agent:${box.device.deviceId}:${nonce}`);

    // Signed by some other key: refused, and the nonce is spent by the attempt.
    const wrong = signB64(generateEd25519().privateKeyPem, text);
    await expect(issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce, signature: wrong })).rejects.toMatchObject({ status: 401, code: 'BAD_SIGNATURE' });
    const good = signB64(box.agentKeys.privateKeyPem, text);
    await expect(issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce, signature: good })).rejects.toMatchObject({ status: 401, code: 'INVALID_CHALLENGE' });

    // A fresh nonce, the right key: a token. The same nonce and signature again: refused.
    const fresh = await issueAgentChallenge(t.cloud.db, box.device.deviceId);
    const signature = signB64(box.agentKeys.privateKeyPem, agentChallengeText(box.device.deviceId, fresh.nonce));
    const issued = await issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce: fresh.nonce, signature });
    expect(await authenticateAgent(t.cloud.db, issued.token)).toEqual({ kind: 'inventory_agent', deviceId: box.device.deviceId, tenantId: t.tenantId, dealershipId: t.dealershipId });
    await expect(issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce: fresh.nonce, signature })).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });

    // Only the hash is stored, for 12 hours, marked as an inventory token.
    const rows = await tokenRows(box.device.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!['token_hash']).toBe(sha256Hex(issued.token));
    expect(JSON.stringify(rows)).not.toContain(issued.token);
    expect(rows[0]!['purpose']).toBe('inventory');
    expect(rows[0]!['tenant_id']).toBe(t.tenantId);
    const life = Date.parse(issued.expires_at) - Date.now();
    expect(life).toBeGreaterThan((AGENT_TOKEN_TTL_SECONDS - 120) * 1000);
    expect(life).toBeLessThanOrEqual((AGENT_TOKEN_TTL_SECONDS + 120) * 1000);
  });

  it('refuses the device key\'s signature, the device auth text, another device\'s nonce, and an expired challenge', async () => {
    const box = await boxWithAgent();
    const other = await boxWithAgent();
    const sign = (keys: KeyPairPem, text: string) => signB64(keys.privateKeyPem, text);
    const attempt = async (signatureFor: (nonce: string) => string, deviceId = box.device.deviceId, options: { now?: () => number } = {}) => {
      const { nonce } = await issueAgentChallenge(t.cloud.db, box.device.deviceId);
      return issueAgentToken(t.cloud.db, { deviceId, nonce, signature: signatureFor(nonce) }, options);
    };
    // The device key is not the agent key.
    await expect(attempt((nonce) => sign(box.deviceKeys, agentChallengeText(box.device.deviceId, nonce)))).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // The agent key over the device's sign-in text (what a device challenge would have it sign) is not accepted either.
    await expect(attempt((nonce) => sign(box.agentKeys, deviceAuthText(box.device.deviceId, nonce)))).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // A nonce issued for one device does not work for another, even with that other device's own agent key.
    await expect(attempt((nonce) => sign(other.agentKeys, agentChallengeText(other.device.deviceId, nonce)), other.device.deviceId)).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });
    // Two minutes and one millisecond later the challenge is no good.
    const late = () => Date.now() + AGENT_CHALLENGE_SECONDS * 1000 + 1;
    await expect(attempt((nonce) => sign(box.agentKeys, agentChallengeText(box.device.deviceId, nonce)), box.device.deviceId, { now: late })).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });
    // An invented nonce.
    await expect(issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce: 'never-issued-nonce-000000', signature: 'x'.repeat(88) })).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });
    expect(await tokenRows(box.device.deviceId)).toEqual([]);
    expect(await tokenRows(other.device.deviceId)).toEqual([]);
  });

  it('an expired token is refused', async () => {
    const box = await boxWithAgent();
    const token = await agentToken(box);
    expect(await authenticateAgent(t.cloud.db, token)).not.toBeNull();
    await t.cloud.db.query("UPDATE device_agent_tokens SET expires_at = now() - interval '1 second' WHERE device_id = $1", [box.device.deviceId]);
    expect(await authenticateAgent(t.cloud.db, token)).toBeNull();
    expect((await post(INVENTORY_ROUTES.poll, token, POLL_BODY)).status).toBe(401);
    // The next sign-in clears the expired row away.
    const next = await agentToken(box);
    expect(await tokenRows(box.device.deviceId)).toHaveLength(1);
    expect(await authenticateAgent(t.cloud.db, next)).not.toBeNull();
  });

  it('revoking the device ends the agent: token refused, tokens deleted, key forgotten, no new sign-in', async () => {
    const box = await boxWithAgent();
    const token = await agentToken(box);
    const { nonce } = await issueAgentChallenge(t.cloud.db, box.device.deviceId);
    await revokeDevice(t.cloud, t.admin, box.device.deviceId);

    expect(await authenticateAgent(t.cloud.db, token)).toBeNull();
    expect(await tokenRows(box.device.deviceId)).toEqual([]);
    const row = await t.cloud.db.one('SELECT status, inventory_agent_public_key_pem FROM devices WHERE device_id = $1', [box.device.deviceId]);
    expect(row).toMatchObject({ status: 'REVOKED', inventory_agent_public_key_pem: null });
    expect((await post(INVENTORY_ROUTES.poll, token, POLL_BODY)).status).toBe(401);
    // A challenge issued before the revoke is worth nothing now, and no new one is given.
    const signature = signB64(box.agentKeys.privateKeyPem, agentChallengeText(box.device.deviceId, nonce));
    await expect(issueAgentToken(t.cloud.db, { deviceId: box.device.deviceId, nonce, signature })).rejects.toMatchObject({ status: 403, code: 'DEVICE_NOT_ACTIVE' });
    await expect(issueAgentChallenge(t.cloud.db, box.device.deviceId)).rejects.toMatchObject({ status: 403, code: 'DEVICE_NOT_ACTIVE' });
    await expect(registerAgentKey(t.cloud.db, box.device, generateEd25519().publicKeyPem)).rejects.toMatchObject({ status: 403 });
    // Even a token row that somehow survived would not open anything for a revoked device.
    await t.cloud.db.query("INSERT INTO device_agent_tokens (token_hash, device_id, tenant_id, purpose, expires_at) VALUES ($1, $2, $3, 'inventory', now() + interval '1 hour')", [
      sha256Hex('left-over-token'),
      box.device.deviceId,
      t.tenantId,
    ]);
    expect(await authenticateAgent(t.cloud.db, 'left-over-token')).toBeNull();
    await t.cloud.db.query('DELETE FROM device_agent_tokens WHERE device_id = $1', [box.device.deviceId]);
  });
});

describe('the two token kinds never stand in for each other', () => {
  it('an agent token is refused by every device route and both device streams', async () => {
    const box = await boxWithAgent();
    const agent = await agentToken(box);
    const device = await deviceToken(t.cloud, box.device.deviceId, box.deviceKeys.privateKeyPem);
    expect(await authenticateDevice(t.cloud, agent)).toBeNull();

    // The same calls with the device token are let in (whatever they then answer), so the 401s below are about the token.
    expect((await post('/v1/device/heartbeat', device, HEARTBEAT, versioned)).status).toBe(200);
    const routes: [string, unknown][] = [
      ['/v1/device/heartbeat', HEARTBEAT],
      ['/v1/device/jobs/claim', {}],
      ['/v1/device/jobs/job_x/begin-send', { attempt_no: 1 }],
      ['/v1/device/jobs/job_x/events', { events: [] }],
      ['/v1/device/jobs/job_x/complete', {}],
      ['/v1/device/inbox', {}],
      [INVENTORY_ROUTES.agentKey, { public_key_pem: generateEd25519().publicKeyPem }],
    ];
    for (const [path, body] of routes) {
      const res = await post(path, agent, body, versioned);
      expect(res.status, path).toBe(401);
      expect(res.body.error, path).toBe('DEVICE_AUTH_REQUIRED');
    }
    const photo = await fetch(`${server.url}/v1/device/photos/photo_x`, { headers: { authorization: `Bearer ${agent}`, ...versioned } });
    expect(photo.status).toBe(401);

    // The sign-in stream and the live-view stream: the handshake is refused before anything is looked up.
    const headers = { authorization: `Bearer ${agent}`, ...versioned };
    expect(await handshakeStatus(wsUrl(server.url, '/v1/device/enrollments/enr_abc123/stream'), { headers })).toBe(401);
    expect(await handshakeStatus(wsUrl(server.url, liveViewStreamPath('lv_abc123')), { headers })).toBe(401);
    // With the device token the same handshakes get past the token check (and then find no such session or view).
    const deviceHeaders = { authorization: `Bearer ${device}`, ...versioned };
    expect(await handshakeStatus(wsUrl(server.url, liveViewStreamPath('lv_abc123')), { headers: deviceHeaders })).toBe(404);

    // The agent key the agent token tried to register did not replace the real one.
    const stored = await t.cloud.db.one('SELECT inventory_agent_public_key_pem FROM devices WHERE device_id = $1', [box.device.deviceId]);
    expect(stored!['inventory_agent_public_key_pem']).toBe(box.agentKeys.publicKeyPem);
  });

  it('a device token is refused by the agent routes, and opens only agent-key', async () => {
    const box = await boxWithAgent();
    const device = await deviceToken(t.cloud, box.device.deviceId, box.deviceKeys.privateKeyPem);
    const agent = await agentToken(box);
    expect(await authenticateAgent(t.cloud.db, device)).toBeNull();

    for (const headers of [{}, versioned]) {
      const poll = await post(INVENTORY_ROUTES.poll, device, POLL_BODY, headers);
      expect(poll.status).toBe(401);
      expect(poll.body.error).toBe('AGENT_AUTH_REQUIRED');
      const result = await post(INVENTORY_ROUTES.result.replace(':id', 'fr_someid00'), device, { ok: false, code: 'NETWORK', detail: 'x' }, headers);
      expect(result.status).toBe(401);
    }
    expect((await post(INVENTORY_ROUTES.poll, null, POLL_BODY)).status).toBe(401);
    expect((await post(INVENTORY_ROUTES.poll, 'not-a-token', POLL_BODY)).status).toBe(401);
    expect((await post(INVENTORY_ROUTES.agentKey, null, { public_key_pem: box.agentKeys.publicKeyPem })).status).toBe(401);

    // What each token is for does work: the device token registers the key (a no-op here), the agent token polls.
    const registered = await post(INVENTORY_ROUTES.agentKey, device, { public_key_pem: box.agentKeys.publicKeyPem }, versioned);
    expect(registered).toMatchObject({ status: 200, body: { changed: false } });
    expect((await post(INVENTORY_ROUTES.poll, agent, POLL_BODY)).status).toBe(204);
    // A device token's hash planted in the agent table by hand is the only way in, and the tables do not share rows.
    expect(Number((await t.cloud.db.one('SELECT count(*) AS n FROM device_agent_tokens t JOIN device_tokens d ON d.token_hash = t.token_hash'))!['n'])).toBe(0);
  });
});

describe('agent status for the dashboard', () => {
  it('reports what the agent said with its last poll, per tenant', async () => {
    const box = await boxWithAgent();
    expect(await inventoryAgentStatus(t.cloud.db, t.tenantId, box.device.deviceId)).toEqual({
      deviceId: box.device.deviceId,
      keyRegistered: true,
      instanceId: null,
      version: null,
      capabilities: [],
      stats: null,
      seenAt: null,
      lastPollAt: null,
    });
    const agent = await agentToken(box);
    const before = Date.now();
    const stats = { memory_mib: 412.5, machine_available_mib: 2100, browser_open: true, fetches_done: 27, last_error: 'none' };
    expect((await post(INVENTORY_ROUTES.poll, agent, { ...POLL_BODY, stats })).status).toBe(204);
    const status = (await inventoryAgentStatus(t.cloud.db, t.tenantId, box.device.deviceId))!;
    expect(status).toMatchObject({ keyRegistered: true, instanceId: 'instance-0001', version: '0.1.0', capabilities: ['inventory_fetch_v1'], stats });
    expect(Date.parse(status.seenAt!)).toBeGreaterThanOrEqual(before - 5000);
    expect(Date.parse(status.lastPollAt!)).toBeGreaterThanOrEqual(before - 5);
    expect(server.boxFetch.lastPollAt(box.device.deviceId)).toBe(Date.parse(status.lastPollAt!));
    // Another tenant does not see the device; an unknown device is null too.
    expect(await inventoryAgentStatus(t.cloud.db, 'ten_someoneelse', box.device.deviceId)).toBeNull();
    expect(await inventoryAgentStatus(t.cloud.db, t.tenantId, 'dev_nope')).toBeNull();
    // A poll with a field the contract does not know is refused and records nothing new.
    expect((await post(INVENTORY_ROUTES.poll, agent, { ...POLL_BODY, version: '9.9.9', cookies: 'x' })).status).toBe(400);
    expect((await inventoryAgentStatus(t.cloud.db, t.tenantId, box.device.deviceId))!.version).toBe('0.1.0');
  });
});
