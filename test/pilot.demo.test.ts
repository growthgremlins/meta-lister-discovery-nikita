import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminClient, TestmarketControl } from '../scripts/lib/pilot-api.js';
import * as demo from '../scripts/lib/pilot-demo.js';
import { runPilotSeed, SeedEnvSchema } from '../scripts/lib/pilot-seed.js';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pauseAccount } from '../src/cloud/services/accounts.js';
import { pairDevice } from '../src/cloud/services/devices.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

const CONTROL = 'demo-test-control-token-1';
const VIN = '1M8GDM9AXKP042788';
let t: TestCloud;
let server: CloudServer;
let tm: TestmarketServer;
let ctx: demo.DemoContext;
let device: DevicePrincipal;
let vehicleId: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  tm = await createTestmarketServer({ controlToken: CONTROL });
  const env = SeedEnvSchema.parse({
    PILOT_CLOUD_URL: server.url,
    PILOT_ADMIN_EMAIL: 'ops@dreidas.test',
    PILOT_ADMIN_PASSWORD: 'admin-pass-1',
    PILOT_TENANT_ADMIN_EMAIL: 'owner@demo.test',
    PILOT_TENANT_ADMIN_PASSWORD: 'owner-pass-123',
    TESTMARKET_URL: tm.url,
    TESTMARKET_CONTROL_TOKEN: CONTROL,
    PILOT_TESTMARKET_USERS: 'sam.seller:Sam Seller',
    PILOT_TESTMARKET_PASSWORD: 'tm-test-only-pass-1',
    PILOT_STATE_FILE: path.join(mkdtempSync(path.join(tmpdir(), 'meta-lister-demo-')), 'pilot-seed.json'),
  });
  const first = await runPilotSeed(env);
  const paired = await pairDevice(t.cloud, { code: first.pairingCode!.code, publicKeyPem: generateEd25519().publicKeyPem, agentVersion: 'test' });
  device = { kind: 'device', deviceId: paired.device_id, tenantId: paired.tenant_id, dealershipId: paired.dealership_id };
  await runPilotSeed(env); // creates the sam.seller account now that the box is paired
  const admin = (await AdminClient.login(server.url, 'owner@demo.test', 'owner-pass-123'))!;
  ctx = { admin, tm: new TestmarketControl(tm.url, CONTROL), dealershipId: paired.dealership_id };
  await demo.markReady(ctx, 'sam.seller');
});

afterAll(async () => {
  await tm?.close();
  await server?.close();
  await t?.close();
});

/** Stands in for the worker: claims the next job and reports an outcome through the real device services. */
async function finishNextJob(outcome: 'VERIFIED' | 'UNKNOWN', result: Record<string, unknown> = {}) {
  const job = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, job.job_id, job.attempt_no);
  await completeJob(t.cloud, device, job.job_id, { attempt_no: job.attempt_no, outcome, result });
  return job;
}

describe('pilot demo actions (scripts/lib/pilot-demo.ts)', () => {
  it('reads the photo folder in name order and adds the vehicle with those photos', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-photos-'));
    const red = solidPng(16, 12, [200, 10, 10]);
    const blue = solidPng(16, 12, [10, 10, 200]);
    writeFileSync(path.join(dir, 'photo10.png'), blue);
    writeFileSync(path.join(dir, 'photo2.png'), red);
    writeFileSync(path.join(dir, 'notes.txt'), 'not a photo');
    expect(demo.readPhotoFolder(dir).map((p) => p.file)).toEqual(['photo2.png', 'photo10.png']);

    const vehicle = await demo.addVehicle(
      ctx,
      { vin: VIN, stockNumber: 'D1001', year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', mileage: 42115, priceUsd: 23995, description: 'Demo vehicle.' },
      dir,
    );
    vehicleId = vehicle.vehicle_id;
    expect(vehicle).toMatchObject({ dealership_id: ctx.dealershipId, price_cents: 2_399_500, version: 1 });
    const photos = await t.cloud.db.query('SELECT sha256 FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY position', [vehicleId]);
    expect(photos.map((p) => p['sha256'])).toEqual([sha256Hex(red), sha256Hex(blue)]);
  });

  it('drives publish, update, UNKNOWN, reconcile, buyer message, sync and retire through the APIs, and collects evidence', async () => {
    await expect(demo.publish(ctx, vehicleId, 'nobody')).rejects.toThrow(/No account nobody/);
    const published = await demo.publish(ctx, vehicleId);
    expect(published.created).toBe(true);

    // The worker's part, simulated: testmarket gets the listing and the cloud gets a verified completion.
    const owner = tm.store.findUserByUsername('sam.seller')!;
    const external = tm.store.createListing(
      owner.userId,
      { title: '2021 Toyota Camry SE', year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', mileage: 42115, price: 23995, vin: VIN, stock: 'D1001', description: 'Demo vehicle.' },
      [],
    );
    await finishNextJob('VERIFIED', { external_listing_id: external.listingId, external_url: `${tm.url}/listings/${external.listingId}` });
    expect((await demo.waitForJob(ctx, published.job_id, { timeoutMs: 5_000, pollMs: 50 })).state).toBe('VERIFIED');

    const updated = await demo.updatePrice(ctx, published.listing_id, 22495);
    expect(updated.vehicle_version).toBe(2);
    await finishNextJob('UNKNOWN');
    expect((await demo.unknownJobs(ctx)).map((j: { job_id: string }) => j.job_id)).toEqual([updated.job_id]);
    const verify = await demo.reconcile(ctx, updated.job_id);
    expect(verify.created).toBe(true);
    expect(await demo.reconcile(ctx, updated.job_id)).toEqual({ job_id: verify.job_id, created: false });

    const status = await demo.status(ctx);
    expect(status).toMatchObject({ cloud: 'ok', testmarket: 'ok', jobs: { VERIFIED: 1, UNKNOWN: 1, QUEUED: 1 } });
    expect(status.unknown.map((j) => j.job_id)).toEqual([updated.job_id]);
    expect(status.accounts.map((a) => [a.external_handle, a.status])).toEqual([['sam.seller', 'READY']]);

    const message = await demo.buyerMessage(ctx, published.listing_id, 'Jordan Buyer', 'Is it still available?');
    expect(tm.store.messagesIn(message.threadId).map((m) => m.body)).toEqual(['Is it still available?']);
    expect((await demo.syncInbox(ctx)).created).toBe(true);
    expect((await demo.retire(ctx, published.listing_id)).created).toBe(true);
    await expect(demo.waitForJob(ctx, verify.job_id, { timeoutMs: 200, pollMs: 50 })).rejects.toThrow(/still QUEUED/);

    const outDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-evidence-'));
    const summary = await demo.collectEvidence(ctx, outDir);
    expect(readdirSync(outDir).sort()).toEqual([
      'accounts.json',
      'devices.json',
      'jobs.json',
      'leads.json',
      'listings.json',
      'summary.md',
      'testmarket-state.json',
      'vehicles.json',
    ]);
    const text = readFileSync(summary, 'utf8');
    expect(text).toMatch(/testmarket \(owned test app\)/);
    expect(text).toMatch(new RegExp(`\\| ${updated.job_id} \\| UPDATE_LISTING \\| UNKNOWN \\|`));
    for (const file of readdirSync(outDir)) {
      const body = readFileSync(path.join(outDir, file), 'utf8');
      for (const secret of ['admin-pass-1', 'owner-pass-123', 'tm-test-only-pass-1', CONTROL, 'PRIVATE KEY']) expect(body, file).not.toContain(secret);
    }
  });

  it('ready never resumes a paused account: only its salesperson can, by signing in again', async () => {
    const account = await demo.resolveAccount(ctx, 'sam.seller');
    expect(account.status).toBe('READY');
    expect((await demo.markReady(ctx, 'sam.seller')).status).toBe('READY'); // already ready: nothing to do
    await pauseAccount(t.cloud.db, account.account_id, 'CHALLENGED'); // what the worker's session check does (M10)
    await expect(demo.markReady(ctx, 'sam.seller')).rejects.toThrow(/is NEEDS_ATTENTION \(CHALLENGED\)\. Only its salesperson/);
    expect(await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [account.account_id])).toMatchObject({
      status: 'NEEDS_ATTENTION',
      status_reason: 'CHALLENGED',
    });
  });
});

describe('pilot demo: a second showing reuses its vehicle', () => {
  it('returns the vehicle with the same VIN and stock number instead of adding a second one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-photos-'));
    writeFileSync(path.join(dir, 'photo1.png'), solidPng(16, 12, [10, 200, 10]));
    const facts = { vin: '1HGCM82633A004352', stockNumber: 'D2002', year: 2020, make: 'Honda', model: 'Accord', trim: 'EX', mileage: 51200, priceUsd: 19995, description: 'Second showing vehicle.' };
    const first = await demo.addVehicle(ctx, facts, dir);
    const second = await demo.addVehicle(ctx, facts, dir);
    expect(second.vehicle_id).toBe(first.vehicle_id);
    const rows = await t.cloud.db.query('SELECT vehicle_id FROM vehicles WHERE vin = $1 AND stock_number = $2', [facts.vin, facts.stockNumber]);
    expect(rows.map((r) => r['vehicle_id'])).toEqual([first.vehicle_id]);
  });
});
