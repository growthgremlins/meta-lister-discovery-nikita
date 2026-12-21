import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateEd25519, sha256Hex, signB64 } from '../src/shared/crypto.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type JobEnvelope } from '../src/shared/protocol.js';
import { deviceAuthText } from '../src/shared/signing.js';
import { verifyEnvelope } from '../src/worker/lease.js';
import { CookieClient } from './helpers/http-client.js';
import { solidPng } from './helpers/png.js';
import { scanForSecrets } from './helpers/secret-scan.js';
import { SELLER, Stack } from './helpers/stack.js';

/**
 * Gate F end to end on testmarket: a second dealer group (tenant B) with its own dealership, admin, box and salesperson
 * account on the same cloud. Dealer A runs the real worker and browser. Dealer B's box is driven over the HTTP device API
 * by this test (no second worker process, no second Chromium). Results say nothing about Facebook Marketplace.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// TEST FIXTURES (owned test data only).
const A_ADMIN = { email: 'a-admin@dealer-a.test', password: 'e2e-a-admin-pass-1' };
const B_ADMIN = { email: 'b-admin@dealer-b.test', password: 'e2e-b-admin-pass-1' };
const RILEY = { username: 'riley.dealerb', password: 'e2e-riley-password-1' };
const PHOTO_A = solidPng(16, 12, [200, 120, 20]);
const PHOTO_B = solidPng(16, 12, [20, 120, 200]);

let s: Stack;
const extraSecrets: string[] = [A_ADMIN.password, B_ADMIN.password, RILEY.password];

async function staffCall(token: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(s.cloud.url + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function staffLogin(email: string, password: string): Promise<string> {
  const res = await fetch(`${s.cloud.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const token = ((await res.json()) as Json).token as string;
  extraSecrets.push(token);
  return token;
}

/** Dealer B's box: paired and signed in exactly as the worker CLI does it, but driven from the test. */
async function pairHttpDevice(staffToken: string, dealershipId: string) {
  const keys = generateEd25519();
  extraSecrets.push(...keys.privateKeyPem.split('\n').filter((line) => line.length >= 16 && !line.startsWith('-----')));
  const device = async (method: string, p: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
    if (token) headers['authorization'] = `Bearer ${token}`;
    const res = await fetch(s.cloud.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const pairing = await staffCall(staffToken, 'POST', '/v1/admin/pairing-codes', { dealership_id: dealershipId, device_name: 'dealer-b-box' });
  expect(pairing.status).toBe(201);
  extraSecrets.push(pairing.body.code);
  const paired = await device('POST', '/v1/device/pair', { code: pairing.body.code, public_key_pem: keys.publicKeyPem, agent_version: 'e2e-http' });
  expect(paired.status).toBe(201);
  const deviceId = paired.body.device_id as string;
  const challenge = await device('POST', '/v1/device/auth/challenge', { device_id: deviceId });
  const signed = await device('POST', '/v1/device/auth/token', {
    device_id: deviceId,
    nonce: challenge.body.nonce,
    signature: signB64(keys.privateKeyPem, deviceAuthText(deviceId, challenge.body.nonce)),
  });
  expect(signed.status).toBe(200);
  const token = signed.body.token as string;
  extraSecrets.push(token);
  return {
    deviceId,
    cloudKeyPem: paired.body.cloud_signing_public_key_pem as string,
    call: (method: string, p: string, body?: unknown) => device(method, p, body, token),
  };
}

const vehicleBody = (dealershipId: string, n: number, photo: Buffer) => ({
  dealership_id: dealershipId,
  vin: `1M8GDM9AXKP${620000 + n}`,
  stock_number: `I${620000 + n}`,
  year: 2022,
  make: 'Honda',
  model: 'Civic',
  trim: 'EX',
  mileage: 21000 + n,
  price_cents: 2_150_000,
  description: 'Dealer-supplied description.',
  photos: [{ content_type: 'image/png', data_base64: photo.toString('base64') }],
});

beforeAll(async () => {
  s = await Stack.start('isolation');
  await s.startWorker();
});

afterAll(async () => {
  if (!s) return;
  s.evidence.writeSummary(['Tenant A: real worker and browser. Tenant B: box driven over the HTTP device API by the test; its listing published over HTTP as its salesperson (no second browser).']);
  await s.close();
});

describe('S11 a second dealer group on the same cloud', () => {
  it('publishes for both dealers and keeps every row, job and photo inside its own tenant', async () => {
    // Tenant B with its own dealership, admin, box and salesperson account; a tenant admin for A as well.
    const tenantB = await s.admin('POST', '/v1/admin/tenants', { name: 'Dealer Group B' });
    const dealershipB = await s.admin('POST', '/v1/admin/dealerships', { tenant_id: tenantB.tenant_id, name: 'B Motors' });
    await s.admin('POST', '/v1/admin/staff', { tenant_id: tenantB.tenant_id, email: B_ADMIN.email, role: 'tenant_admin', password: B_ADMIN.password });
    await s.admin('POST', '/v1/admin/staff', { tenant_id: s.t.tenantId, email: A_ADMIN.email, role: 'tenant_admin', password: A_ADMIN.password });
    const tokenA = await staffLogin(A_ADMIN.email, A_ADMIN.password);
    const tokenB = await staffLogin(B_ADMIN.email, B_ADMIN.password);
    const boxB = await pairHttpDevice(tokenB, dealershipB.dealership_id);
    s.tm.store.createUser({ username: RILEY.username, password: RILEY.password });
    const accountB = (await staffCall(tokenB, 'POST', '/v1/admin/accounts', {
      device_id: boxB.deviceId,
      display_name: 'Riley B',
      platform: 'testmarket',
      platform_base_url: s.tmProxy.url,
      external_handle: RILEY.username,
    })).body;
    expect((await staffCall(tokenB, 'POST', `/v1/admin/accounts/${accountB.account_id}/ready`)).status).toBe(200);
    const vehicleB = (await staffCall(tokenB, 'POST', '/v1/admin/vehicles', vehicleBody(dealershipB.dealership_id, 1, PHOTO_B))).body;
    const jobB = (await staffCall(tokenB, 'POST', '/v1/admin/listings', { account_id: accountB.account_id, vehicle_id: vehicleB.vehicle_id })).body;
    expect(jobB.created).toBe(true);

    // Dealer A publishes through its real worker and browser, which polls the whole time. B's job is never offered to it.
    const vehicleA = (await staffCall(tokenA, 'POST', '/v1/admin/vehicles', vehicleBody(s.t.dealershipId, 2, PHOTO_A))).body;
    const jobA = (await staffCall(tokenA, 'POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: vehicleA.vehicle_id })).body;
    const doneA = await s.waitForJob(jobA.job.job_id, ['VERIFIED']);
    expect(await s.admin('GET', `/v1/admin/jobs/${jobB.job.job_id}`)).toMatchObject({ state: 'QUEUED', attempt_no: 0, history: [] });

    // A second A job waits while A's worker is stopped; B's box must never be handed it.
    await s.stopWorker();
    const vehicleA2 = (await staffCall(tokenA, 'POST', '/v1/admin/vehicles', vehicleBody(s.t.dealershipId, 3, PHOTO_A))).body;
    const jobA2 = (await staffCall(tokenA, 'POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: vehicleA2.vehicle_id })).body;
    const beat = await boxB.call('POST', '/v1/device/heartbeat', { agent_version: 'e2e-http', protocol_version: PROTOCOL_VERSION, accounts: [] });
    expect(beat.body.accounts.map((a: Json) => a.account_id)).toEqual([accountB.account_id]);
    const env = (await boxB.call('POST', '/v1/device/jobs/claim', {})).body.job as JobEnvelope;
    expect(env).toMatchObject({
      job_id: jobB.job.job_id,
      tenant_id: tenantB.tenant_id,
      dealership_id: dealershipB.dealership_id,
      device_id: boxB.deviceId,
      account_id: accountB.account_id,
      attempt_no: 1,
    });
    expect(verifyEnvelope(env, boxB.cloudKeyPem, boxB.deviceId)).toEqual({ ok: true });
    expect(verifyEnvelope(env, boxB.cloudKeyPem, s.deviceId)).toEqual({ ok: false, reason: 'WRONG_DEVICE' });

    // B's box may touch only its own dealership's photos, jobs and accounts.
    const photoB = (env.payload as Json).listing.photos[0];
    const ownPhoto = await boxB.call('GET', `/v1/device/photos/${photoB.photo_id}`);
    expect(ownPhoto.status).toBe(200);
    expect(sha256Hex(ownPhoto.body as Buffer)).toBe(photoB.sha256);
    expect((await boxB.call('GET', `/v1/device/photos/${doneA.payload.listing.photos[0].photo_id}`)).status).toBe(404);
    expect((await boxB.call('POST', `/v1/device/jobs/${jobA2.job.job_id}/begin-send`, { attempt_no: 1 })).status).toBe(404);
    expect((await boxB.call('POST', `/v1/device/jobs/${jobA2.job.job_id}/events`, { attempt_no: 1, events: [] })).status).toBe(404);
    expect((await boxB.call('POST', `/v1/device/jobs/${jobA2.job.job_id}/complete`, { attempt_no: 1, outcome: 'UNKNOWN' })).status).toBe(404);
    expect((await boxB.call('POST', '/v1/device/inbox', { account_id: s.accountId, threads: [] })).status).toBe(404);

    // B publishes: begin-send, then the test (standing in for B's worker and browser) posts the listing as B's salesperson.
    expect((await boxB.call('POST', `/v1/device/jobs/${env.job_id}/begin-send`, { attempt_no: env.attempt_no })).status).toBe(200);
    const riley = new CookieClient(s.tm.url); // TEST FIXTURE: types B's test password; product code never does this
    expect((await riley.postForm('/login', RILEY)).status).toBe(303);
    const pkg = (env.payload as Json).listing;
    const form = new FormData();
    const fields: Record<string, string> = {
      title: pkg.title,
      year: String(pkg.year),
      make: pkg.make,
      model: pkg.model,
      trim: pkg.trim,
      mileage: String(pkg.mileage),
      price: String(pkg.price_usd),
      vin: pkg.vin,
      stock: pkg.stock_number,
      description: pkg.description,
    };
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.append('photos', new Blob([new Uint8Array(PHOTO_B)], { type: 'image/png' }), 'b.png');
    const posted = await riley.request('/listings', { method: 'POST', body: form });
    expect(posted.status).toBe(303);
    const externalB = posted.headers.get('location')!.split('/').pop()!;
    const completed = await boxB.call('POST', `/v1/device/jobs/${env.job_id}/complete`, {
      attempt_no: env.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: externalB, external_url: `${s.tm.url}/listings/${externalB}` },
    });
    expect(completed.body).toEqual({ state: 'VERIFIED' });
    expect((await boxB.call('POST', '/v1/device/jobs/claim', {})).body.job).toBeNull(); // A2 is still queued, not for this box

    await s.startWorker();
    await s.waitForJob(jobA2.job.job_id, ['VERIFIED']);

    // Ground truth: each listing belongs to its own dealer's salesperson.
    const truth = s.truth();
    const sam = truth.users.find((u) => u.username === SELLER.username)!;
    const rileyUser = truth.users.find((u) => u.username === RILEY.username)!;
    expect(truth.listings.filter((l) => l.vin === vehicleB.vin).map((l) => l.ownerUserId)).toEqual([rileyUser.userId]);
    expect(truth.listings.filter((l) => l.vin === vehicleA.vin || l.vin === vehicleA2.vin).map((l) => l.ownerUserId)).toEqual([sam.userId, sam.userId]);

    // Each tenant admin sees only its own rows; the other tenant's ids do not exist for them.
    const views = async (token: string) =>
      JSON.stringify(
        await Promise.all(
          ['/v1/admin/accounts', '/v1/admin/devices', '/v1/admin/vehicles', '/v1/admin/jobs', '/v1/admin/listings', '/v1/admin/leads'].map(
            async (p) => (await staffCall(token, 'GET', p)).body,
          ),
        ),
      );
    const seenByA = await views(tokenA);
    const seenByB = await views(tokenB);
    const aIds = [s.accountId, s.deviceId, vehicleA.vehicle_id, vehicleA2.vehicle_id, jobA.job.job_id, jobA2.job.job_id, jobA.listing.listing_id];
    const bIds = [accountB.account_id, boxB.deviceId, vehicleB.vehicle_id, jobB.job.job_id, jobB.listing.listing_id];
    for (const id of aIds) {
      expect(seenByA).toContain(id);
      expect(seenByB).not.toContain(id);
    }
    for (const id of bIds) {
      expect(seenByB).toContain(id);
      expect(seenByA).not.toContain(id);
    }
    const crossTenant = async (token: string, other: { account: string; device: string; vehicle: string; job: string; listing: string; dealership: string }) => [
      (await staffCall(token, 'GET', `/v1/admin/jobs/${other.job}`)).status,
      (await staffCall(token, 'POST', `/v1/admin/jobs/${other.job}/reconcile`)).status,
      (await staffCall(token, 'POST', `/v1/admin/accounts/${other.account}/ready`)).status,
      (await staffCall(token, 'PATCH', `/v1/admin/vehicles/${other.vehicle}`, { price_cents: 100 })).status,
      (await staffCall(token, 'POST', '/v1/admin/listings', { account_id: other.account, vehicle_id: other.vehicle })).status,
      (await staffCall(token, 'POST', `/v1/admin/listings/${other.listing}/retire`)).status,
      (await staffCall(token, 'POST', '/v1/admin/pairing-codes', { dealership_id: other.dealership, device_name: 'intruder' })).status,
      (await staffCall(token, 'POST', `/v1/admin/devices/${other.device}/revoke`)).status,
    ];
    const notFound = [404, 404, 404, 404, 404, 404, 404, 404];
    expect(
      await crossTenant(tokenB, { account: s.accountId, device: s.deviceId, vehicle: vehicleA.vehicle_id, job: jobA.job.job_id, listing: jobA.listing.listing_id, dealership: s.t.dealershipId }),
    ).toEqual(notFound);
    expect(
      await crossTenant(tokenA, { account: accountB.account_id, device: boxB.deviceId, vehicle: vehicleB.vehicle_id, job: jobB.job.job_id, listing: jobB.listing.listing_id, dealership: dealershipB.dealership_id }),
    ).toEqual(notFound);
    const devices = await s.admin('GET', '/v1/admin/devices');
    expect(devices.filter((d: Json) => [s.deviceId, boxB.deviceId].includes(d.device_id)).map((d: Json) => d.status)).toEqual(['ACTIVE', 'ACTIVE']);
    expect((await s.admin('GET', '/v1/admin/listings')).filter((l: Json) => [jobA.listing.listing_id, jobB.listing.listing_id].includes(l.listing_id)).map((l: Json) => l.status)).toEqual(['LIVE', 'LIVE']);

    s.evidence.gate('F-isolation', 'Second tenant, dealership, box and account: both dealers publish; no row, job or photo crosses tenants', true, {
      tenant_b: tenantB.tenant_id,
      device_b: boxB.deviceId,
      job_b: jobB.job.job_id,
      external_listing_b: externalB,
      job_a: jobA.job.job_id,
      job_a2: jobA2.job.job_id,
    });
  }, 180_000);
});

describe('S12 secrets stay out of the isolation run', () => {
  it('finds no private key, session cookie, bearer token or password in anything this run wrote', async () => {
    await s.stopWorker();
    s.evidence.writeSummary(['Tenant A: real worker and browser. Tenant B: box driven over the HTTP device API by the test.']);
    // Hashes cover tenant A's worker tokens, which only the worker process ever held; B's tokens are also exact values.
    const knownSecretHashes = await s.knownSecretHashes();
    expect(scanForSecrets(s.evidence.dir, { knownSecrets: [...s.knownSecrets(), ...extraSecrets], knownSecretHashes })).toEqual([]);
    s.evidence.gate('E-no-secrets', 'No private key, tm_sid value, bearer token or password in any log or evidence file of this run', true, {
      scanned: s.evidence.dir,
      token_hashes_checked: knownSecretHashes.length,
    });
  }, 120_000);
});
