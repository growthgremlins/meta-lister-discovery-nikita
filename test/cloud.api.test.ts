import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { deviceAuthText } from '../src/cloud/services/devices.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { generateEd25519, signB64 } from '../src/shared/crypto.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

let t: TestCloud;
let server: CloudServer;
let adminToken: string;

async function call(method: string, path: string, opts: { token?: string; body?: unknown; protocol?: boolean } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts.protocol !== false && path.startsWith('/v1/device')) headers[PROTOCOL_HEADER] = String(PROTOCOL_VERSION);
  const res = await fetch(server.url + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/v1/admin/login', { body: { email, password } });
  expect(res.status).toBe(200);
  return res.body.token;
}

async function pairOverHttp(token: string, dealershipId: string) {
  const keys = generateEd25519();
  const code = (await call('POST', '/v1/admin/pairing-codes', { token, body: { dealership_id: dealershipId, device_name: 'api-box' } })).body.code;
  const paired = await call('POST', '/v1/device/pair', { body: { code, public_key_pem: keys.publicKeyPem, agent_version: 'test' } });
  expect(paired.status).toBe(201);
  const deviceId = paired.body.device_id;
  const { nonce } = (await call('POST', '/v1/device/auth/challenge', { body: { device_id: deviceId } })).body;
  const signed = await call('POST', '/v1/device/auth/token', {
    body: { device_id: deviceId, nonce, signature: signB64(keys.privateKeyPem, deviceAuthText(deviceId, nonce)) },
  });
  expect(signed.status).toBe(200);
  return { deviceId, deviceToken: signed.body.token as string };
}

const vehicleBody = (dealershipId: string, vinSuffix: string) => ({
  dealership_id: dealershipId,
  vin: `1M8GDM9AXKP${vinSuffix}`,
  stock_number: `S${vinSuffix}`,
  year: 2020,
  make: 'Honda',
  model: 'Civic',
  trim: 'EX',
  mileage: 38000,
  price_cents: 1_899_500,
  description: 'Clean.',
  photos: [{ content_type: 'image/png', data_base64: solidPng(4, 4, [10, 120, 200]).toString('base64') }],
});

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  adminToken = await login('ops@dreidas.test', 'admin-pass-1');
});

afterAll(async () => {
  await server.close();
  await t.close();
});

describe('device API guards', () => {
  it('requires the protocol header and a valid device token', async () => {
    expect((await call('POST', '/v1/device/heartbeat', { protocol: false, body: {} })).status).toBe(426);
    expect((await call('POST', '/v1/device/heartbeat', { body: {} })).status).toBe(401);
    expect((await call('POST', '/v1/device/heartbeat', { token: 'made-up', body: {} })).status).toBe(401);
  });

  it('rejects malformed job reports with 400', async () => {
    const { deviceToken } = await pairOverHttp(adminToken, t.dealershipId);
    const res = await call('POST', '/v1/device/jobs/job_x/complete', { token: deviceToken, body: { attempt_no: 'one', outcome: 'DONE' } });
    expect(res.status).toBe(400);
  });
});

describe('device job flow over HTTP', () => {
  it('pairs, signs in, claims, begins sending and completes a listing job', async () => {
    const { deviceId, deviceToken } = await pairOverHttp(adminToken, t.dealershipId);
    const account = (await call('POST', '/v1/admin/accounts', {
      token: adminToken,
      body: { device_id: deviceId, display_name: 'Sam', platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', external_handle: 'sam' },
    })).body;
    expect((await call('POST', `/v1/admin/accounts/${account.account_id}/ready`, { token: adminToken })).status).toBe(200);
    const vehicle = (await call('POST', '/v1/admin/vehicles', { token: adminToken, body: vehicleBody(t.dealershipId, '700001') })).body;
    const requested = await call('POST', '/v1/admin/listings', { token: adminToken, body: { account_id: account.account_id, vehicle_id: vehicle.vehicle_id } });
    expect(requested.status).toBe(201);

    const beat = await call('POST', '/v1/device/heartbeat', {
      token: deviceToken,
      body: { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] },
    });
    expect(beat.body.accounts.map((a: { account_id: string }) => a.account_id)).toEqual([account.account_id]);

    const { job } = (await call('POST', '/v1/device/jobs/claim', { token: deviceToken, body: {} })).body;
    expect(job.kind).toBe('CREATE_LISTING');
    expect(job.payload.listing.photos).toHaveLength(1);

    const photo = await call('GET', `/v1/device/photos/${job.payload.listing.photos[0].photo_id}`, { token: deviceToken });
    expect(photo.status).toBe(200);

    expect((await call('POST', `/v1/device/jobs/${job.job_id}/begin-send`, { token: deviceToken, body: { attempt_no: job.attempt_no } })).status).toBe(200);
    expect(
      (await call('POST', `/v1/device/jobs/${job.job_id}/events`, {
        token: deviceToken,
        body: { attempt_no: job.attempt_no, events: [{ seq: 1, type: 'MAYBE_SENT', at: new Date().toISOString() }] },
      })).body,
    ).toEqual({ accepted: 1 });
    const done = await call('POST', `/v1/device/jobs/${job.job_id}/complete`, {
      token: deviceToken,
      body: { attempt_no: job.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: 'tml_http', external_url: 'http://tm/x' } },
    });
    expect(done.body.state).toBe('VERIFIED');

    const detail = (await call('GET', `/v1/admin/jobs/${job.job_id}`, { token: adminToken })).body;
    expect(detail.state).toBe('VERIFIED');
    expect(detail.events.map((e: { event_type: string }) => e.event_type)).toEqual(['MAYBE_SENT']);
    expect(detail.history.map((h: { action: string }) => h.action)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
  });
});

describe('admin vehicles', () => {
  it('refuses a second vehicle with the same VIN and stock number at a dealership with 409 VEHICLE_EXISTS', async () => {
    const body = vehicleBody(t.dealershipId, '700003');
    expect((await call('POST', '/v1/admin/vehicles', { token: adminToken, body })).status).toBe(201);
    const again = await call('POST', '/v1/admin/vehicles', { token: adminToken, body });
    expect(again).toMatchObject({ status: 409, body: { error: 'VEHICLE_EXISTS' } });
    expect(await t.cloud.db.query('SELECT vehicle_id FROM vehicles WHERE vin = $1', [body.vin])).toHaveLength(1);
  });
});

describe('tenant isolation', () => {
  it('shows a tenant only its own data and hides everything else as not found', async () => {
    const tenantB = await createTenant(t.cloud, 'Tenant B');
    const dealershipB = await createDealership(t.cloud, tenantB.tenant_id, 'B Motors');
    await createStaffUser(t.cloud, { tenantId: tenantB.tenant_id, email: 'b-admin@b.test', role: 'tenant_admin', password: 'b-pass-123' });
    const tokenB = await login('b-admin@b.test', 'b-pass-123');

    const accountsA = (await call('GET', '/v1/admin/accounts', { token: adminToken })).body;
    const jobsA = (await call('GET', '/v1/admin/jobs', { token: adminToken })).body;
    expect(accountsA.length).toBeGreaterThan(0);

    expect((await call('GET', '/v1/admin/accounts', { token: tokenB })).body).toEqual([]);
    expect((await call('GET', '/v1/admin/jobs', { token: tokenB })).body).toEqual([]);
    expect((await call('GET', `/v1/admin/jobs/${jobsA[0].job_id}`, { token: tokenB })).status).toBe(404);
    expect((await call('POST', '/v1/admin/pairing-codes', { token: tokenB, body: { dealership_id: t.dealershipId, device_name: 'x' } })).status).toBe(404);
    expect((await call('POST', '/v1/admin/vehicles', { token: tokenB, body: vehicleBody(t.dealershipId, '700002') })).status).toBe(404);

    // A device in tenant B cannot read tenant A photos either.
    const { deviceToken: deviceB } = await pairOverHttp(tokenB, dealershipB.dealership_id);
    const photoA = await t.cloud.db.one('SELECT photo_id FROM vehicle_photos LIMIT 1');
    expect((await call('GET', `/v1/device/photos/${photoA!['photo_id']}`, { token: deviceB })).status).toBe(404);
  });
});
