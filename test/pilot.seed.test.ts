import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runPilotSeed, SeedEnvSchema, type SeedEnv } from '../scripts/lib/pilot-seed.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pairDevice } from '../src/cloud/services/devices.js';
import { generateEd25519 } from '../src/shared/crypto.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';

const CONTROL = 'seed-test-control-token-1';
let t: TestCloud;
let cloud: CloudServer;
let tm: TestmarketServer;
let stateFile: string;

beforeAll(async () => {
  t = await openTestCloud();
  cloud = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  tm = await createTestmarketServer({ controlToken: CONTROL });
  stateFile = path.join(mkdtempSync(path.join(tmpdir(), 'meta-lister-seed-')), 'pilot-seed.json');
});

afterAll(async () => {
  await tm?.close();
  await cloud?.close();
  await t?.close();
});

const settings = (overrides: Record<string, string> = {}): SeedEnv =>
  SeedEnvSchema.parse({
    PILOT_CLOUD_URL: cloud.url,
    PILOT_ADMIN_EMAIL: 'ops@dreidas.test',
    PILOT_ADMIN_PASSWORD: 'admin-pass-1',
    PILOT_TENANT_ADMIN_EMAIL: 'owner@pilot.test',
    PILOT_TENANT_ADMIN_PASSWORD: 'owner-pass-123',
    PILOT_OPERATOR_EMAIL: 'operator@pilot.test',
    PILOT_OPERATOR_PASSWORD: 'operator-pass-1',
    TESTMARKET_URL: tm.url,
    TESTMARKET_CONTROL_TOKEN: CONTROL,
    PILOT_TESTMARKET_USERS: 'sam.seller:Sam Seller,riley.lot',
    PILOT_TESTMARKET_PASSWORD: 'tm-test-only-pass-1',
    PILOT_STATE_FILE: stateFile,
    ...overrides,
  });
const pilotTenants = () => t.cloud.db.query("SELECT tenant_id FROM tenants WHERE name = 'Dreidas Pilot'");

describe('pilot seed (scripts/lib/pilot-seed.ts)', () => {
  it('creates the tenant, dealership, staff and testmarket test users once, and hands out a pairing code', async () => {
    const first = await runPilotSeed(settings());
    expect(first.tenant.created).toBe(true);
    expect(first.dealership.created).toBe(true);
    expect(first.staff).toEqual([
      { email: 'owner@pilot.test', role: 'tenant_admin', result: 'created' },
      { email: 'operator@pilot.test', role: 'operator', result: 'created' },
    ]);
    expect(first.testmarketUsers).toEqual([
      { username: 'sam.seller', result: 'created' },
      { username: 'riley.lot', result: 'created' },
    ]);
    expect(tm.store.findUserByUsername('sam.seller')?.displayName).toBe('Sam Seller');
    expect(first.device).toBeNull();
    expect(first.pairingCode?.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const second = await runPilotSeed(settings());
    expect(second.tenant).toEqual({ tenant_id: first.tenant.tenant_id, created: false });
    expect(second.dealership).toEqual({ dealership_id: first.dealership.dealership_id, created: false });
    expect(second.staff.map((s) => s.result)).toEqual(['exists', 'exists']);
    expect(second.testmarketUsers.map((u) => u.result)).toEqual(['exists', 'exists']);
    expect(await pilotTenants()).toHaveLength(1);
    expect(await t.cloud.db.query('SELECT dealership_id FROM dealerships WHERE tenant_id = $1', [first.tenant.tenant_id])).toHaveLength(1);
  });

  it('adds one testmarket account per test user, with the LAN testmarket URL, once the box is paired', async () => {
    const before = await runPilotSeed(settings());
    const paired = await pairDevice(t.cloud, { code: before.pairingCode!.code, publicKeyPem: generateEd25519().publicKeyPem, agentVersion: 'test' });

    const after = await runPilotSeed(settings());
    expect(after.device?.device_id).toBe(paired.device_id);
    expect(after.pairingCode).toBeNull();
    expect(after.accounts.map((a) => [a.external_handle, a.created, a.platform_base_url, a.status])).toEqual([
      ['sam.seller', true, tm.url, 'PENDING_ENROLLMENT'],
      ['riley.lot', true, tm.url, 'PENDING_ENROLLMENT'],
    ]);

    const again = await runPilotSeed(settings());
    expect(again.accounts.map((a) => a.created)).toEqual([false, false]);
    expect(again.warnings).toEqual([]);
    expect(await t.cloud.db.query('SELECT account_id FROM accounts WHERE device_id = $1', [paired.device_id])).toHaveLength(2);
    expect((await runPilotSeed(settings(), { newPairingCode: true })).pairingCode?.code).toMatch(/^[A-Z2-9]{4}-/);
  });

  it('keeps only ids in the state file, never a password or token', () => {
    const text = readFileSync(stateFile, 'utf8');
    for (const secret of ['admin-pass-1', 'owner-pass-123', 'operator-pass-1', 'tm-test-only-pass-1', CONTROL]) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({ cloud_url: cloud.url, tenant_id: expect.stringMatching(/^ten_/), dealership_id: expect.stringMatching(/^dlr_/) });
  });

  it('refuses to make a second pilot tenant when the state file is lost', async () => {
    const lost = settings({ PILOT_STATE_FILE: path.join(mkdtempSync(path.join(tmpdir(), 'meta-lister-seed-')), 'pilot-seed.json') });
    await expect(runPilotSeed(lost)).rejects.toThrow(/state file .* is missing/);
    expect(await pilotTenants()).toHaveLength(1);
  });

  it('says plainly when the platform admin password is wrong', async () => {
    await expect(runPilotSeed(settings({ PILOT_ADMIN_PASSWORD: 'wrong-password' }))).rejects.toThrow(/platform admin email or password is wrong/);
  });
});

describe('pilot seed command line (scripts/pilot-seed.ts)', () => {
  it('lists missing settings and never echoes a password', async () => {
    const failure = (await runEntry('scripts/pilot-seed.ts', cleanEnv({ PILOT_ADMIN_PASSWORD: 'cli-secret-pass-1' }), [], 30_000).catch(
      (err: unknown) => err,
    )) as { code: number; stdout: string; stderr: string };
    expect(failure.code).toBe(2);
    expect(failure.stderr).toMatch(/PILOT_CLOUD_URL/);
    expect(failure.stderr).toMatch(/PILOT_TENANT_ADMIN_PASSWORD/);
    expect(`${failure.stdout}${failure.stderr}`).not.toContain('cli-secret-pass-1');
  });
});
