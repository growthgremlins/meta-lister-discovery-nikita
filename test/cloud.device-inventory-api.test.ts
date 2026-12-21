import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RESULT_BODY_LIMIT } from '../src/cloud/api/device-inventory-api.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { lastPreview, previewSource, type InventoryPreview } from '../src/cloud/inventory/preview/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { addDealershipOrigin, listDealershipOrigins, normalizeDealershipOrigin, removeDealershipOrigin } from '../src/cloud/services/dealership-origins.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import {
  assignSourceToBox,
  createInventorySource,
  defaultCollectorDevice,
  disableInventorySource,
  getInventorySource,
  listInventorySources,
  pauseInventorySource,
  updateInventorySource,
} from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { generateEd25519, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import {
  agentChallengeText,
  AgentChallengeResponseSchema,
  AgentPollResponseSchema,
  AgentTokenResponseSchema,
  INVENTORY_AGENT_CAPABILITY,
  INVENTORY_ROUTES,
  MAX_FETCH_BODY_BYTES,
  type FetchRequest,
  type FetchResultBody,
} from '../src/shared/inventory-protocol.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { deviceToken } from './helpers/enrollment.js';

/*
 * Inventory collection through the box, the cloud's routes end to end: an in-process cloud server, and a stand-in for
 * the box's inventory agent that speaks the real HTTP contract (src/shared/inventory-protocol.ts): the worker registers
 * the agent key, the agent signs in with its own key, long-polls for page requests and posts each answer. The
 * "dealership website" is a synthetic fixture served on 127.0.0.1; the stand-in agent reads it there. The cloud's
 * fetcher in this file has no contact page and no resolver that works, so every page it gets came through the agent.
 * Also here: who may collect a source (same dealership only), the dealership's website origins and the heartbeat that
 * carries them. Nothing talks to a real box, a real dealership website or Facebook.
 */

const RIDGELINE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';
const START = Date.parse('2026-12-01T09:00:00.000Z');

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let server: CloudServer;
let clock: FakeClock;
let tenantB: string;
let adminA: StaffPrincipal;
let operatorA: StaffPrincipal;
let adminB: StaffPrincipal;
let adminToken: string;
let counter = 0;
const resolvedByCloud: string[] = [];

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()!()).catch(() => {});
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function http(method: string, urlPath: string, token: string | null, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(server.url + urlPath, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  let parsed: Json = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}
const post = (urlPath: string, token: string | null, body: unknown, extraHeaders?: Record<string, string>) => http('POST', urlPath, token, body, extraHeaders);
const resultPath = (id: string) => INVENTORY_ROUTES.result.replace(':id', encodeURIComponent(id));
const versioned = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  server = await startCloudServer({
    cloud: t.cloud,
    reaperIntervalMs: 0,
    logger: silentLogger,
    boxFetch: { pollWaitMs: 150 },
    inventorySync: {
      // As the cloud entry point builds it when no contact page is set: box-collected sources only.
      fetcher: (wiring) =>
        createSafeFetcher({
          boxTransport: wiring.boxTransport,
          clock,
          resolver: async (hostname) => {
            resolvedByCloud.push(hostname);
            throw new Error('the cloud does not resolve anything in this test');
          },
        }),
      clock,
      intervalMs: 0,
      jitterMs: 0,
    },
  });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'] as string;
  const user = (tenantId: string, email: string, role: 'tenant_admin' | 'operator') =>
    createStaffUser(t.cloud, { tenantId, email, role, password: 'long-password-1' }).then(principalForUser);
  adminA = await user(t.tenantId, 'box-admin-a@dealer.test', 'tenant_admin');
  operatorA = await user(t.tenantId, 'box-op-a@dealer.test', 'operator');
  adminB = await user(tenantB, 'box-admin-b@dealer.test', 'tenant_admin');
  adminToken = (await post('/v1/admin/login', null, { email: 'box-admin-a@dealer.test', password: 'long-password-1' })).body.token as string;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const newDealership = async (tenantId = t.tenantId): Promise<string> => (await createDealership(t.cloud, tenantId, `Dealer ${++counter}`))['dealership_id'] as string;

async function serve(): Promise<DealerSite> {
  const site = await serveDealerSite(RIDGELINE, { host: HOST });
  cleanups.push(() => site.close());
  return site;
}

async function newSource(dealershipId: string, extra: Record<string, unknown> = {}, staff: StaffPrincipal = adminA, baseUrl = `https://dealer-${++counter}.example/`) {
  return createInventorySource(t.cloud, staff, { dealershipId, kind: 'website_structured', name: `Website ${++counter}`, baseUrl, authorizationNote: NOTE, ...extra }, { allowTestHosts: true });
}

interface AgentSeen {
  request: FetchRequest;
}

/**
 * The stand-in for the box: the worker's part (register the agent key with the device token) and the agent's part
 * (sign in with its own key, poll, answer). `answer` plays the browser.
 */
class FakeBox {
  readonly agentKeys = generateEd25519();
  readonly seen: AgentSeen[] = [];
  token = '';
  private stopped = false;
  private loop: Promise<void> | null = null;
  polls = 0;

  constructor(
    readonly device: DevicePrincipal,
    readonly deviceKeys: KeyPairPem,
    private readonly answer: (request: FetchRequest) => Promise<FetchResultBody> | FetchResultBody,
  ) {}

  async registerKey(): Promise<void> {
    const token = await deviceToken(t.cloud, this.device.deviceId, this.deviceKeys.privateKeyPem);
    const res = await post(INVENTORY_ROUTES.agentKey, token, { public_key_pem: this.agentKeys.publicKeyPem }, versioned);
    expect(res.status).toBe(200);
  }

  async signIn(): Promise<void> {
    const challenge = await post(INVENTORY_ROUTES.challenge, null, { device_id: this.device.deviceId });
    expect(challenge.status).toBe(200);
    const { nonce } = AgentChallengeResponseSchema.parse(challenge.body);
    const signature = signB64(this.agentKeys.privateKeyPem, agentChallengeText(this.device.deviceId, nonce));
    const issued = await post(INVENTORY_ROUTES.token, null, { device_id: this.device.deviceId, nonce, signature });
    expect(issued.status).toBe(200);
    this.token = AgentTokenResponseSchema.parse(issued.body).token;
  }

  poll(stats?: Record<string, unknown>) {
    this.polls++;
    return post(INVENTORY_ROUTES.poll, this.token, { instance_id: 'fake-agent-0001', version: '0.1.0-test', capabilities: [INVENTORY_AGENT_CAPABILITY], ...(stats ? { stats } : {}) });
  }

  /** Polls and answers until stop(). */
  start(): void {
    this.loop = (async () => {
      while (!this.stopped) {
        const res = await this.poll({ browser_open: true, fetches_done: this.seen.length });
        if (res.status === 204) continue;
        if (res.status !== 200) throw new Error(`poll answered ${res.status}`);
        const { request } = AgentPollResponseSchema.parse(res.body);
        this.seen.push({ request });
        const answered = await post(resultPath(request.id), this.token, await this.answer(request));
        if (answered.status !== 200) throw new Error(`result answered ${answered.status}`);
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }
}

/** A paired device with a signed-in stand-in agent, polling. */
async function startBox(dealershipId: string, answer: (request: FetchRequest) => Promise<FetchResultBody> | FetchResultBody): Promise<FakeBox> {
  const { device, keys } = await pairTestDevice(t, dealershipId);
  const box = new FakeBox(device, keys, answer);
  await box.registerKey();
  await box.signIn();
  box.start();
  cleanups.push(() => box.stop());
  // The cloud counts a box as present from its first poll. A request sent before that poll has arrived is refused at
  // once (BOX_UNAVAILABLE), so wait for it: on a slower database the poll's own writes take longer than the test's next call.
  const deadline = Date.now() + 10_000;
  while (server.boxFetch.lastPollAt(device.deviceId) === null) {
    if (Date.now() > deadline) throw new Error('the stand-in agent never polled');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return box;
}

/** The stand-in agent's "browser": reads the fixture site on loopback, whatever host name the address carries. */
function browse(site: DealerSite): (request: FetchRequest) => Promise<FetchResultBody> {
  return async (request) => {
    const url = new URL(request.url);
    if (!request.allowed_hosts.includes(url.hostname)) return { ok: false, code: 'HOST_NOT_ALLOWED', detail: url.hostname };
    const res = await fetch(`http://127.0.0.1:${site.port}${url.pathname}${url.search}`, { redirect: 'manual' });
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > request.max_bytes) return { ok: false, code: 'TOO_LARGE', detail: `${body.length} bytes` };
    const headers: Record<string, string> = {};
    for (const name of ['content-type', 'retry-after', 'cf-mitigated']) {
      const value = res.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    return { ok: true, status: res.status, final_url: request.url, headers, body_base64: body.toString('base64'), elapsed_ms: 3 };
  };
}

describe('agent routes end to end', () => {
  it('a website test of a box-collected source reads every page through the agent: robots.txt first, nothing from the cloud', async () => {
    const dealershipId = await newDealership();
    const site = await serve();
    const box = await startBox(dealershipId, browse(site));
    const source = await newSource(dealershipId, { collector: 'BOX', collector_device_id: box.device.deviceId, config: { minDelayMs: 250 } }, adminA, `${site.origin}/`);
    expect(source).toMatchObject({ collector: 'BOX', collector_device_id: box.device.deviceId });
    const sourceId = source['source_id'] as string;

    const res = await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {});
    expect(res.status).toBe(200);
    const preview = res.body as InventoryPreview;
    expect(preview).toMatchObject({ sourceId, result: 'SUPPORTED', code: null, imports: 'NONE' });
    expect(preview.vehicles).toHaveLength(10);
    expect(preview.vehicles.find((v) => v.stockNumber === 'RM1001')).toMatchObject({ year: 2019, make: 'Subaru', model: 'Outback', priceCents: 2499500, outcome: 'VEHICLE' });

    // Everything the site was asked came from the agent, robots.txt before anything else, and the cloud looked up no name.
    expect(site.requests[0]).toBe('/robots.txt');
    expect(site.requests.length).toBeGreaterThan(10);
    expect(box.seen.map((s) => new URL(s.request.url).pathname + new URL(s.request.url).search)).toEqual(site.requests);
    expect(resolvedByCloud).toEqual([]);
    for (const { request } of box.seen) {
      expect(request).toMatchObject({ kind: 'document', timeout_ms: 30_000 });
      expect(request.allowed_hosts[0]).toBe(HOST);
      expect(new URL(request.url).hostname).toBe(HOST);
    }
    // The fetcher's own pacing still ran: at least 2 s (of the fake clock) between two requests to the host.
    expect(clock.now() - START).toBeGreaterThanOrEqual((site.requests.length - 1) * 2000);

    // The agent's health arrived with its polls.
    const row = await t.cloud.db.one('SELECT inventory_agent_status, inventory_agent_seen_at FROM devices WHERE device_id = $1', [box.device.deviceId]);
    expect(row!['inventory_agent_status']).toMatchObject({ instance_id: 'fake-agent-0001', version: '0.1.0-test', capabilities: [INVENTORY_AGENT_CAPABILITY], stats: { browser_open: true } });
    expect(row!['inventory_agent_seen_at']).not.toBeNull();
    expect(server.boxFetch.lastPollAt(box.device.deviceId)).not.toBeNull();
    // It imported nothing.
    expect(Number((await t.cloud.db.one('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealershipId]))!['n'])).toBe(0);
  });

  it('a challenge page the box gets stops the test as BLOCKED, and robots.txt refusing the crawler is obeyed', async () => {
    const dealershipId = await newDealership();
    const site = await serve();
    const box = await startBox(dealershipId, browse(site));
    const sourceId = (await newSource(dealershipId, { collector: 'BOX', collector_device_id: box.device.deviceId, config: { minDelayMs: 250 } }, adminA, `${site.origin}/`))['source_id'] as string;

    site.challenge('/');
    const blocked = (await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {})).body as InventoryPreview;
    expect(blocked).toMatchObject({ result: 'BLOCKED', code: 'CHALLENGE_PAGE' });
    // After the challenge the host was left alone: robots.txt (for the fetcher's rules, then as the probe's own page),
    // the home page, and nothing more.
    expect(site.requests).toEqual(['/robots.txt', '/robots.txt', '/']);

    site.restore('/');
    site.setRobots('User-agent: *\nDisallow: /\n');
    // robots.txt answers are kept for a day; move the fetcher's clock past that so the new one is read.
    clock.t += 25 * 3600_000;
    const before = site.requests.length;
    const refused = (await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {})).body as InventoryPreview;
    expect(refused).toMatchObject({ result: 'BLOCKED', code: 'ROBOTS_DISALLOWED' });
    // Only robots.txt was read (for the rules, and as the probe's page): no page it refuses was asked for.
    expect(site.requests.slice(before)).toEqual(['/robots.txt', '/robots.txt']);
  });

  it('a source whose box is away fails the test as the box being away, not as the site refusing; no fallback to the cloud', async () => {
    const dealershipId = await newDealership();
    const site = await serve();
    const { device } = await pairTestDevice(t, dealershipId);
    const source = await newSource(dealershipId, { collector: 'BOX' }, adminA, `${site.origin}/`); // the dealership's only box is taken
    expect(source['collector_device_id']).toBe(device.deviceId);
    const sourceId = source['source_id'] as string;
    const away = await previewSource(t.cloud, adminA, sourceId, { fetcher: createSafeFetcher({ clock, boxTransport: (deviceId, request) => server.boxFetch.request(deviceId, request) }), clock });
    expect(away).toMatchObject({ result: 'FAILED', code: 'BOX_UNAVAILABLE' });
    expect(away.reason).toContain('box');
    expect(site.requests).toEqual([]);
    expect(resolvedByCloud).toEqual([]);

    // BOX with no device (its box was unassigned in the database): a clear reason, and still nothing is read.
    await t.cloud.db.query('UPDATE inventory_sources SET collector_device_id = NULL WHERE source_id = $1', [sourceId]);
    const unassigned = (await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {})).body as InventoryPreview;
    expect(unassigned).toMatchObject({ result: 'FAILED', code: 'BOX_NOT_ASSIGNED' });
    expect(unassigned.reason).toContain('no box is assigned');
    expect(site.requests).toEqual([]);

    // The same source handed back to the cloud: this cloud has no contact page, so it reads nothing itself and says so.
    await assignSourceToBox(t.cloud.db, adminA, sourceId, null);
    const cloudOnly = (await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {})).body as InventoryPreview;
    expect(cloudOnly).toMatchObject({ result: 'FAILED', code: 'CLOUD_FETCH_NOT_CONFIGURED' });
    expect(site.requests).toEqual([]);
    expect(resolvedByCloud).toEqual([]);
  });

  it('a paused source can be tested; a disabled one cannot', async () => {
    const dealershipId = await newDealership();
    const site = await serve();
    const box = await startBox(dealershipId, browse(site));
    const sourceId = (await newSource(dealershipId, { collector: 'BOX', config: { minDelayMs: 250 } }, adminA, `${site.origin}/`))['source_id'] as string;
    await pauseInventorySource(t.cloud, adminA, sourceId);
    const res = await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'SUPPORTED' });
    expect(box.seen.length).toBeGreaterThan(0);
    expect((await getInventorySource(t.cloud, adminA, sourceId))['status']).toBe('PAUSED');
    expect(lastPreview(t.cloud, adminA, sourceId)).toMatchObject({ result: 'SUPPORTED' });
    // Another tenant still gets 404 for it.
    await expect(previewSource(t.cloud, adminB, sourceId, { fetcher: createSafeFetcher({ clock }), clock })).rejects.toMatchObject({ status: 404 });

    await disableInventorySource(t.cloud, adminA, sourceId, 'permission withdrawn');
    const asked = site.requests.length;
    const disabled = await post(`/v1/admin/inventory/sources/${sourceId}/probe`, adminToken, {});
    expect(disabled.status).toBe(409);
    expect(JSON.stringify(disabled.body)).toContain('SOURCE_NOT_ACTIVE');
    expect(site.requests.length).toBe(asked);
  });

  it('poll and result: 204 without work, bad bodies refused, unknown ids 404, one box cannot answer for another', async () => {
    const dealershipId = await newDealership();
    const quiet = async () => ({ ok: false, code: 'NETWORK', detail: 'never asked' }) as FetchResultBody;
    const { device, keys } = await pairTestDevice(t, dealershipId);
    const box = new FakeBox(device, keys, quiet);
    await box.registerKey();
    // The challenge and token routes refuse what the contract does not allow, and an unknown device.
    expect((await post(INVENTORY_ROUTES.challenge, null, { device_id: 'dev_unknown000' })).status).toBe(404);
    expect((await post(INVENTORY_ROUTES.challenge, null, { device_id: device.deviceId, extra: 1 })).status).toBe(400);
    expect((await post(INVENTORY_ROUTES.token, null, { device_id: device.deviceId, nonce: 'n'.repeat(32), signature: 's'.repeat(88) })).status).toBe(401);
    expect((await post(INVENTORY_ROUTES.agentKey, await deviceToken(t.cloud, device.deviceId, keys.privateKeyPem), { public_key_pem: 'x'.repeat(100) })).status).toBe(400);
    await box.signIn();

    const started = Date.now();
    const idle = await box.poll({ memory_mib: 180, machine_available_mib: 2400, browser_open: false, fetches_done: 0 });
    expect(idle.status).toBe(204);
    expect(idle.body).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(100); // it waited for work (150 ms in this test) before giving up
    expect((await post(INVENTORY_ROUTES.poll, box.token, { instance_id: 'short' })).status).toBe(400);
    expect((await post(INVENTORY_ROUTES.poll, box.token, { instance_id: 'fake-agent-0001', version: '1', capabilities: [], stats: { cookies: 'x' } })).status).toBe(400);
    expect((await post(INVENTORY_ROUTES.poll, box.token, '{not json')).status).toBe(400);

    // A request for this box: handed to its poll, exactly as the contract's schema says.
    const asked = server.boxFetch.request(device.deviceId, { url: 'https://dealer.example/inventory', kind: 'document', allowed_hosts: ['dealer.example'], timeout_ms: 30_000, max_bytes: 1000 });
    const handed = await box.poll();
    expect(handed.status).toBe(200);
    const { request } = AgentPollResponseSchema.parse(handed.body);
    expect(request).toMatchObject({ url: 'https://dealer.example/inventory', kind: 'document', allowed_hosts: ['dealer.example'] });
    // While it is unanswered, another poll of the same box gets nothing.
    expect((await box.poll()).status).toBe(204);

    const good: FetchResultBody = { ok: true, status: 200, final_url: 'https://dealer.example/inventory', headers: { 'content-type': 'text/html' }, body_base64: Buffer.from('<p>24 cars</p>').toString('base64'), elapsed_ms: 12 };
    // Refused before the request is touched: a body that is not the contract's, an unknown id, another box's token.
    expect((await post(resultPath(request.id), box.token, { ok: true, status: 200 })).status).toBe(400);
    expect((await post(resultPath(request.id), box.token, { ...good, set_cookie: 'x' })).status).toBe(400);
    expect((await post(resultPath(request.id), box.token, { ok: false, code: 'SOLVED_CAPTCHA', detail: 'x' })).status).toBe(400);
    const unknown = await post(resultPath('fr_never-issued0'), box.token, good);
    expect(unknown).toMatchObject({ status: 404, body: { error: 'NO_SUCH_FETCH_REQUEST' } });
    const otherDealership = await newDealership();
    const other = new FakeBox(...(await pairTestDevice(t, otherDealership).then((p) => [p.device, p.keys, quiet] as const)));
    await other.registerKey();
    await other.signIn();
    expect((await post(resultPath(request.id), other.token, { ...good, body_base64: Buffer.from('forged').toString('base64') })).status).toBe(404);

    expect((await post(resultPath(request.id), box.token, good)).status).toBe(200);
    const answer = await asked;
    expect(answer).toEqual(good);
    // Answered once.
    expect((await post(resultPath(request.id), box.token, good)).status).toBe(404);
  });

  it('accepts a result as large as the contract allows and refuses a larger body', async () => {
    const dealershipId = await newDealership();
    const { device, keys } = await pairTestDevice(t, dealershipId);
    const box = new FakeBox(device, keys, () => ({ ok: false, code: 'NETWORK', detail: '' }));
    await box.registerKey();
    await box.signIn();
    await box.poll();
    const asked = server.boxFetch.request(device.deviceId, { url: 'https://dealer.example/big', kind: 'image', allowed_hosts: ['dealer.example'], timeout_ms: 30_000, max_bytes: MAX_FETCH_BODY_BYTES });
    const { request } = AgentPollResponseSchema.parse((await box.poll()).body);
    const base64 = Buffer.alloc(MAX_FETCH_BODY_BYTES, 0x61).toString('base64');
    const tooBig = JSON.stringify({ ok: true, status: 200, final_url: 'https://dealer.example/big', headers: {}, body_base64: base64 + 'A'.repeat(RESULT_BODY_LIMIT - base64.length), elapsed_ms: 1 });
    // The server may answer 413 or cut the connection while the body is still being sent; either way it is not taken.
    const refused = await post(resultPath(request.id), box.token, tooBig).then(
      (r) => r.status,
      () => 413,
    );
    expect(refused).toBe(413);
    const full = await post(resultPath(request.id), box.token, { ok: true, status: 200, final_url: 'https://dealer.example/big', headers: { 'content-type': 'image/jpeg' }, body_base64: base64, elapsed_ms: 1 });
    expect(full.status).toBe(200);
    const answer = (await asked) as Extract<FetchResultBody, { ok: true }>;
    expect(Buffer.from(answer.body_base64, 'base64').length).toBe(MAX_FETCH_BODY_BYTES);
  });
});

describe('who collects a source', () => {
  it('BOX needs an active device of the same tenant and the same dealership', async () => {
    const dealershipId = await newDealership();
    const otherDealership = await newDealership();
    const foreignDealership = await newDealership(tenantB);
    const mine = (await pairTestDevice(t, dealershipId)).device;
    const neighbours = (await pairTestDevice(t, otherDealership)).device;
    const foreign = (await pairTestDevice(t, foreignDealership)).device;
    const revoked = (await pairTestDevice(t, dealershipId)).device;
    await revokeDevice(t.cloud, t.admin, revoked.deviceId);

    // Created on the cloud by default; both fields come back on every read.
    const source = await newSource(dealershipId);
    const sourceId = source['source_id'] as string;
    expect(source).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    expect(await getInventorySource(t.cloud, adminA, sourceId)).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    expect((await listInventorySources(t.cloud, adminA, { dealershipId }))[0]).toMatchObject({ collector: 'CLOUD', collector_device_id: null });

    // Another dealership's box (same tenant), another tenant's box, a revoked box, an unknown id: one and the same refusal.
    for (const deviceId of [neighbours.deviceId, foreign.deviceId, revoked.deviceId, 'dev_doesnotexist']) {
      await expect(assignSourceToBox(t.cloud.db, adminA, sourceId, deviceId), deviceId).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
      await expect(updateInventorySource(t.cloud, adminA, sourceId, { collector: 'BOX', collector_device_id: deviceId }), deviceId).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
      await expect(newSource(dealershipId, { collector: 'BOX', collector_device_id: deviceId }), deviceId).rejects.toMatchObject({ status: 409, code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
    }
    // Not even a platform admin, who may see both dealerships, can cross them.
    await expect(assignSourceToBox(t.cloud.db, t.admin, sourceId, neighbours.deviceId)).rejects.toMatchObject({ code: 'COLLECTOR_DEVICE_NOT_ELIGIBLE' });
    expect(await getInventorySource(t.cloud, adminA, sourceId)).toMatchObject({ collector: 'CLOUD', collector_device_id: null });

    // Its own dealership's box: accepted, audited.
    const assigned = await assignSourceToBox(t.cloud.db, adminA, sourceId, mine.deviceId);
    expect(assigned).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });
    const audits = await t.cloud.db.query("SELECT actor_id, data FROM audit_events WHERE action = 'INVENTORY_SOURCE_COLLECTOR_CHANGED' AND target = $1", [sourceId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_id: adminA.userId, data: { collector: ['CLOUD', 'BOX'], collector_device_id: [null, mine.deviceId] } });
    // The same again changes nothing and writes no second entry.
    await assignSourceToBox(t.cloud.db, adminA, sourceId, mine.deviceId);
    expect(await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SOURCE_COLLECTOR_CHANGED' AND target = $1", [sourceId])).toHaveLength(1);

    // Who may: tenant admins. An operator is refused; another tenant's admin does not see the source at all.
    await expect(assignSourceToBox(t.cloud.db, operatorA, sourceId, null)).rejects.toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    await expect(assignSourceToBox(t.cloud.db, adminB, sourceId, null)).rejects.toMatchObject({ status: 404 });
    await expect(assignSourceToBox(t.cloud.db, adminB, sourceId, foreign.deviceId)).rejects.toMatchObject({ status: 404 });
    expect(await getInventorySource(t.cloud, adminA, sourceId)).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });

    // null hands it back to the cloud; update does the same with collector CLOUD and refuses CLOUD with a box named.
    expect(await assignSourceToBox(t.cloud.db, adminA, sourceId, null)).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    expect(await updateInventorySource(t.cloud, adminA, sourceId, { collector_device_id: mine.deviceId })).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });
    // An unrelated change keeps the collector as it is.
    expect(await updateInventorySource(t.cloud, adminA, sourceId, { name: 'Renamed' })).toMatchObject({ name: 'Renamed', collector: 'BOX', collector_device_id: mine.deviceId });
    await expect(updateInventorySource(t.cloud, adminA, sourceId, { collector: 'CLOUD', collector_device_id: mine.deviceId })).rejects.toMatchObject({ status: 400 });
    await expect(updateInventorySource(t.cloud, adminA, sourceId, { collector_device_id: mine.deviceId, collectorDeviceId: neighbours.deviceId })).rejects.toMatchObject({ status: 400 });
    expect(await updateInventorySource(t.cloud, adminA, sourceId, { collector: 'CLOUD' })).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    expect(await updateInventorySource(t.cloud, adminA, sourceId, { collector: 'BOX', collectorDeviceId: mine.deviceId })).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });
    await expect(updateInventorySource(t.cloud, adminA, sourceId, { collector: 'ELSEWHERE' as 'BOX' })).rejects.toMatchObject({ status: 400 });

    // A box revoked later: the source stays on it and waits. It is not moved to the cloud.
    await revokeDevice(t.cloud, t.admin, mine.deviceId);
    expect(await getInventorySource(t.cloud, adminA, sourceId)).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });
    expect(await updateInventorySource(t.cloud, adminA, sourceId, { name: 'Renamed again' })).toMatchObject({ collector: 'BOX', collector_device_id: mine.deviceId });
  });

  it('defaultCollectorDevice is the dealership\'s only active box; BOX without a named box uses it, or asks for one', async () => {
    const dealershipId = await newDealership();
    expect(await defaultCollectorDevice(t.cloud.db, t.tenantId, dealershipId)).toBeNull();
    await expect(newSource(dealershipId, { collector: 'BOX' })).rejects.toMatchObject({ status: 400, code: 'COLLECTOR_DEVICE_REQUIRED' });

    const first = (await pairTestDevice(t, dealershipId)).device;
    expect(await defaultCollectorDevice(t.cloud.db, t.tenantId, dealershipId)).toMatchObject({ device_id: first.deviceId });
    // Asked for under another tenant, the dealership has no box.
    expect(await defaultCollectorDevice(t.cloud.db, tenantB, dealershipId)).toBeNull();
    const source = await newSource(dealershipId, { collector: 'BOX' });
    expect(source).toMatchObject({ collector: 'BOX', collector_device_id: first.deviceId });

    const second = (await pairTestDevice(t, dealershipId)).device;
    expect(await defaultCollectorDevice(t.cloud.db, t.tenantId, dealershipId)).toBeNull();
    await expect(newSource(dealershipId, { collector: 'BOX' })).rejects.toMatchObject({ code: 'COLLECTOR_DEVICE_REQUIRED' });
    expect(await newSource(dealershipId, { collector: 'BOX', collector_device_id: second.deviceId })).toMatchObject({ collector_device_id: second.deviceId });

    // A revoked box does not count: one active box is left, and it is the default again.
    await revokeDevice(t.cloud, t.admin, first.deviceId);
    expect(await defaultCollectorDevice(t.cloud.db, t.tenantId, dealershipId)).toMatchObject({ device_id: second.deviceId });
  });
});

describe('dealership website origins', () => {
  it('stores https://host[:port] only, per dealership and tenant, and the heartbeat carries them to that dealership\'s box', async () => {
    expect(normalizeDealershipOrigin(' HTTPS://WWW.Lot-Motors.Example:443/ ')).toBe('https://www.lot-motors.example');
    expect(normalizeDealershipOrigin('https://www.lot-motors.example:8443')).toBe('https://www.lot-motors.example:8443');
    for (const bad of ['http://www.lot-motors.example', 'https://www.lot-motors.example/inventory', 'https://www.lot-motors.example/?a=1', 'https://www.lot-motors.example/#x', 'https://user:pw@www.lot-motors.example', 'www.lot-motors.example', 'ftp://www.lot-motors.example', 'https://', '', 'https://a.example https://b.example', 'javascript:alert(1)']) {
      expect(normalizeDealershipOrigin(bad), bad).toBeNull();
    }

    const dealershipId = await newDealership();
    const otherDealership = await newDealership();
    const actor = { tenantId: t.tenantId, userId: adminA.userId };
    expect(await listDealershipOrigins(t.cloud.db, t.tenantId, dealershipId)).toEqual([]);
    const added = await addDealershipOrigin(t.cloud.db, actor, dealershipId, 'https://WWW.lot-motors.example/', '  the dealership site ');
    expect(added).toMatchObject({ origin: 'https://www.lot-motors.example', note: 'the dealership site' });
    expect(typeof added.added_at).toBe('string');
    // Again: nothing changes, the stored row comes back.
    expect(await addDealershipOrigin(t.cloud.db, actor, dealershipId, 'https://www.lot-motors.example', 'another note')).toEqual(added);
    await addDealershipOrigin(t.cloud.db, actor, dealershipId, 'https://inventory.lot-motors.example:8443');
    await addDealershipOrigin(t.cloud.db, actor, otherDealership, 'https://www.other-lot.example');

    for (const bad of ['http://www.lot-motors.example', 'https://www.lot-motors.example/used', 'not an address']) {
      await expect(addDealershipOrigin(t.cloud.db, actor, dealershipId, bad), bad).rejects.toMatchObject({ status: 400, code: 'INVALID_ORIGIN' });
    }
    // Another tenant cannot add to, list or remove from this dealership.
    await expect(addDealershipOrigin(t.cloud.db, { tenantId: tenantB, userId: adminB.userId }, dealershipId, 'https://evil.example')).rejects.toMatchObject({ status: 404 });
    expect(await listDealershipOrigins(t.cloud.db, tenantB, dealershipId)).toEqual([]);
    expect(await removeDealershipOrigin(t.cloud.db, tenantB, dealershipId, 'https://www.lot-motors.example')).toBe(false);

    const listed = await listDealershipOrigins(t.cloud.db, t.tenantId, dealershipId);
    expect(listed.map((o) => o.origin).sort()).toEqual(['https://inventory.lot-motors.example:8443', 'https://www.lot-motors.example']);
    expect(listed.find((o) => o.origin === 'https://inventory.lot-motors.example:8443')!.note).toBeNull();

    // The box of this dealership gets its dealership's origins with each heartbeat; another dealership's box gets its own.
    const beat = async (dealership: string) => {
      const { device, keys } = await pairTestDevice(t, dealership);
      const token = await deviceToken(t.cloud, device.deviceId, keys.privateKeyPem);
      const res = await post('/v1/device/heartbeat', token, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] }, versioned);
      expect(res.status).toBe(200);
      return res.body as { server_time: string; accounts: unknown[]; dealer_origins: string[] };
    };
    const mine = await beat(dealershipId);
    expect([...mine.dealer_origins].sort()).toEqual(['https://inventory.lot-motors.example:8443', 'https://www.lot-motors.example']);
    expect(mine.accounts).toEqual([]);
    expect((await beat(otherDealership)).dealer_origins).toEqual(['https://www.other-lot.example']);
    expect((await beat(await newDealership())).dealer_origins).toEqual([]);

    // Removed (also when named the way it was typed); removing it twice is false.
    expect(await removeDealershipOrigin(t.cloud.db, t.tenantId, dealershipId, 'https://WWW.lot-motors.example/', { userId: adminA.userId })).toBe(true);
    expect(await removeDealershipOrigin(t.cloud.db, t.tenantId, dealershipId, 'https://www.lot-motors.example')).toBe(false);
    expect((await beat(dealershipId)).dealer_origins).toEqual(['https://inventory.lot-motors.example:8443']);
    const audits = await t.cloud.db.query("SELECT action, actor_id, data FROM audit_events WHERE target = $1 AND action LIKE 'DEALERSHIP_ORIGIN_%' ORDER BY at, action", [dealershipId]);
    expect(audits.map((a) => a['action']).sort()).toEqual(['DEALERSHIP_ORIGIN_ADDED', 'DEALERSHIP_ORIGIN_ADDED', 'DEALERSHIP_ORIGIN_REMOVED']);
    expect(audits.every((a) => a['actor_id'] === adminA.userId)).toBe(true);
  });
});
