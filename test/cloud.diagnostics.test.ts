import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createPairingCode, issueChallenge, issueDeviceToken, recordHeartbeat } from '../src/cloud/services/devices.js';
import { dealershipDiagnostics, type GhlSummary } from '../src/cloud/services/diagnostics.js';
import { claimJob, requestInboxSync } from '../src/cloud/services/jobs.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { generateEd25519, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { HeartbeatSchema, PROTOCOL_HEADER, PROTOCOL_VERSION, type Heartbeat } from '../src/shared/protocol.js';
import { deviceAuthText } from '../src/shared/signing.js';
import type { CloudClient } from '../src/worker/cloud-client.js';
import type { DeviceIdentity } from '../src/worker/identity.js';
import { Journal } from '../src/worker/journal.js';
import type { PhotoCache } from '../src/worker/photos.js';
import { readReleaseInfo, WorkerRunner } from '../src/worker/runner.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { scanForSecrets } from './helpers/secret-scan.js';
import { ALPHA_TOKEN, openCrmHarness } from './tools/fake-ghl-crm.js';

const execFileAsync = promisify(execFile);
const CLI = path.resolve('ops/tools/meta-lister-admin.mjs');
const FAKE_COOKIE = 'tm_sid=never-in-a-bundle-0123456789';

let t: TestCloud;
let server: CloudServer;
let adminToken: string;
let otherToken: string;
let otherStaff: ReturnType<typeof principalForUser>;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
  const tenant = await createTenant(t.cloud, 'Other Tenant D');
  await createDealership(t.cloud, tenant.tenant_id, 'Other Motors D');
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'd-admin@dreidas.test', role: 'tenant_admin', password: 'tenant-d-pass-1' });
  otherStaff = principalForUser(user);
  otherToken = (await staffLogin(t.cloud, 'd-admin@dreidas.test', 'tenant-d-pass-1'))!.token;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function deviceToken(device: DevicePrincipal, keys: KeyPairPem): Promise<string> {
  const { nonce } = await issueChallenge(t.cloud, device.deviceId);
  return (await issueDeviceToken(t.cloud, { deviceId: device.deviceId, nonce, signature: signB64(keys.privateKeyPem, deviceAuthText(device.deviceId, nonce)) })).token;
}

async function heartbeatOverHttp(token: string, body: unknown) {
  const res = await fetch(`${server.url}/v1/device/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const beat = (release: { name: string; version: string } | undefined, accounts: { account_id: string; session_state?: 'LOGGED_IN'; browser?: 'RUNNING' }[] = []) =>
  HeartbeatSchema.parse({
    agent_version: '0.1.0',
    protocol_version: PROTOCOL_VERSION,
    accounts,
    stats: { rss_mb: 150, host_free_mb: 2048, host_total_mb: 8000, note: FAKE_COOKIE },
    ...(release ? { release } : {}),
  });

async function cli(args: string[], token: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url, META_LISTER_ADMIN_TOKEN: token };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('dealership diagnostics bundle', () => {
  it('reports devices, accounts, job counts, UNKNOWN jobs, why each oldest QUEUED job waits, recent failures and version mismatch; no secrets', async () => {
    const lot = await createDealership(t.cloud, t.tenantId, 'Diagnostics Lot');
    const box1 = await pairTestDevice(t, lot.dealership_id);
    const box2 = await pairTestDevice(t, lot.dealership_id);
    const silent = await pairTestDevice(t, lot.dealership_id); // never sends a heartbeat: offline
    const ready = await addTestAccount(t, box1.device);
    const busy = await addTestAccount(t, box1.device);
    const unknown = await addTestAccount(t, box1.device);
    const off = await addTestAccount(t, box1.device);
    const far = await addTestAccount(t, silent.device);
    await recordHeartbeat(t.cloud, box1.device, beat({ name: 'meta-lister-platform', version: '0.1.0' }, [{ account_id: ready.account_id, session_state: 'LOGGED_IN', browser: 'RUNNING' }]));
    await recordHeartbeat(t.cloud, box2.device, beat({ name: 'meta-lister-platform', version: '0.2.0' }));

    const { job: readyJob } = await requestInboxSync(t.cloud, t.admin, ready.account_id);
    // busy: one job is SENDING, the next one waits behind it
    await requestInboxSync(t.cloud, t.admin, busy.account_id);
    const sending = (await claimJob(t.cloud, box1.device, { availableAccountIds: [busy.account_id] }))!;
    await t.cloud.db.query("UPDATE jobs SET state = 'SENDING' WHERE job_id = $1", [sending.job_id]);
    const { job: behindBusy } = await requestInboxSync(t.cloud, t.admin, busy.account_id);
    // unknown: the first attempt's outcome is unknown, so the same target is held until reconciled
    await requestInboxSync(t.cloud, t.admin, unknown.account_id);
    const lost = (await claimJob(t.cloud, box1.device, { availableAccountIds: [unknown.account_id] }))!;
    await t.cloud.db.query("UPDATE jobs SET state = 'UNKNOWN', failure_reason = 'LEASE_EXPIRED_AFTER_SEND' WHERE job_id = $1", [lost.job_id]);
    const { job: behindUnknown } = await requestInboxSync(t.cloud, t.admin, unknown.account_id);
    // off: the account is turned off with work waiting
    const { job: offJob } = await requestInboxSync(t.cloud, t.admin, off.account_id);
    await setAccountEnabled(t.cloud, t.admin, off.account_id, false);
    // far: its computer never connected
    const { job: farJob } = await requestInboxSync(t.cloud, t.admin, far.account_id);
    // a failed job, with its reason
    const failedAccount = await addTestAccount(t, box2.device);
    const { job: failed } = await requestInboxSync(t.cloud, t.admin, failedAccount.account_id);
    await t.cloud.db.query("UPDATE jobs SET state = 'FAILED', failure_reason = 'LOGGED_OUT', finished_at = now() WHERE job_id = $1", [failed['job_id']]);
    await addTestVehicle(t, lot.dealership_id); // photo bytes exist in this dealership; they must not reach the bundle

    const res = await fetch(`${server.url}/v1/admin/diagnostics/dealerships/${lot.dealership_id}`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.status).toBe(200);
    const bundle = await res.json();

    expect(bundle.dealership).toMatchObject({ dealership_id: lot.dealership_id, tenant_id: t.tenantId, name: 'Diagnostics Lot' });
    const dev = (id: string) => bundle.devices.find((d: any) => d.device_id === id);
    expect(dev(box1.device.deviceId)).toMatchObject({
      status: 'ACTIVE',
      online: true,
      agent_version: '0.1.0',
      protocol_version: PROTOCOL_VERSION,
      release: { name: 'meta-lister-platform', version: '0.1.0' },
      worker_rss_mb: 150,
      host_free_mb: 2048,
    });
    expect(dev(box1.device.deviceId).seconds_since_heartbeat).toBeLessThan(60);
    expect(typeof dev(box1.device.deviceId).last_seen_at).toBe('string');
    expect(dev(silent.device.deviceId)).toMatchObject({ online: false, last_seen_at: null, seconds_since_heartbeat: null, release: null, agent_version: 'test' });

    const acc = (id: string) => bundle.accounts.find((a: any) => a.account_id === id);
    expect(acc(ready.account_id)).toMatchObject({ status: 'READY', last_session_state: 'LOGGED_IN', browser: 'RUNNING', device_id: box1.device.deviceId });
    expect(acc(off.account_id)).toMatchObject({ status: 'DISABLED', status_reason: 'DISABLED_BY_STAFF', last_session_state: null });

    expect(bundle.jobs_by_state).toEqual({ QUEUED: 5, SENDING: 1, UNKNOWN: 1, FAILED: 1 });
    expect(bundle.unknown_jobs).toEqual([expect.objectContaining({ job_id: lost.job_id, account_id: unknown.account_id, failure_reason: 'LEASE_EXPIRED_AFTER_SEND' })]);
    expect(bundle.recent_failed).toEqual([expect.objectContaining({ job_id: failed['job_id'], failure_reason: 'LOGGED_OUT' })]);

    const why = Object.fromEntries(bundle.waiting.map((w: any) => [w.job_id, w.reason]));
    expect(why).toEqual({
      [readyJob['job_id']]: 'READY_TO_CLAIM',
      [behindBusy['job_id']]: 'ACCOUNT_BUSY',
      [behindUnknown['job_id']]: 'TARGET_UNKNOWN',
      [offJob['job_id']]: 'ACCOUNT_NOT_READY',
      [farJob['job_id']]: 'DEVICE_OFFLINE',
    });
    expect(bundle.waiting.find((w: any) => w.job_id === offJob['job_id'])).toMatchObject({ account_id: off.account_id, account_status: 'DISABLED' });
    // The explanation matches what the claim actually does: only the READY_TO_CLAIM job is handed out on box1.
    expect((await claimJob(t.cloud, box1.device))!.job_id).toBe(readyJob['job_id']);
    expect(await claimJob(t.cloud, box1.device)).toBeNull();

    expect(bundle.versions).toEqual({
      mismatch: true,
      by_device: { [box1.device.deviceId]: 'meta-lister-platform@0.1.0', [box2.device.deviceId]: 'meta-lister-platform@0.2.0', [silent.device.deviceId]: 'test' },
    });

    // No secrets: the scanner finds nothing, and no secret-bearing column or photo bytes are in it.
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: lot.dealership_id, deviceName: 'spare' });
    const box1Token = await deviceToken(box1.device, box1.keys);
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-diag-'));
    try {
      writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundle, null, 2));
      expect(scanForSecrets(dir, { knownSecrets: [adminToken, otherToken, box1Token, code, FAKE_COOKIE, box1.keys.privateKeyPem.split('\n')[1]!] })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const text = JSON.stringify(bundle);
    for (const word of ['password', 'public_key', 'PRIVATE KEY', 'payload', 'data_base64', 'token_hash', 'code_hash', 'tm_sid', 'last_heartbeat']) expect(text).not.toContain(word);
  });

  it('is tenant-isolated: another tenant gets 404 over the API and the service', async () => {
    const res = await fetch(`${server.url}/v1/admin/diagnostics/dealerships/${t.dealershipId}`, { headers: { authorization: `Bearer ${otherToken}` } });
    expect(res.status).toBe(404);
    await expect(dealershipDiagnostics(t.cloud, otherStaff, t.dealershipId)).rejects.toMatchObject({ status: 404 });
    await expect(dealershipDiagnostics(t.cloud, t.admin, 'dlr_missing')).rejects.toMatchObject({ status: 404 });
  });

  it('the CLI prints the bundle with "diagnose --dealership"; no mismatch when versions agree', async () => {
    const lot = await createDealership(t.cloud, t.tenantId, 'Quiet Lot');
    const a = await pairTestDevice(t, lot.dealership_id);
    const b = await pairTestDevice(t, lot.dealership_id);
    await recordHeartbeat(t.cloud, a.device, beat({ name: 'meta-lister-platform', version: '0.1.0' }));
    await recordHeartbeat(t.cloud, b.device, beat({ name: 'meta-lister-platform', version: '0.1.0' }));
    const r = await cli(['diagnose', '--dealership', lot.dealership_id], adminToken);
    expect(r.code, r.stderr).toBe(0);
    const bundle = JSON.parse(r.stdout);
    expect(bundle.dealership.dealership_id).toBe(lot.dealership_id);
    expect(bundle.versions.mismatch).toBe(false);
    expect(bundle.waiting).toEqual([]);
    expect((await cli(['diagnose', '--dealership', lot.dealership_id], otherToken)).stderr).toContain('404');
    expect((await cli(['diagnose'], adminToken)).code).toBe(2);
  });

  it('compares whole builds: the same version under different release names is a mismatch, the same build is not', async () => {
    const lot = await createDealership(t.cloud, t.tenantId, 'Build Lot');
    const a = await pairTestDevice(t, lot.dealership_id);
    const b = await pairTestDevice(t, lot.dealership_id);
    await recordHeartbeat(t.cloud, a.device, beat({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0' }));
    await recordHeartbeat(t.cloud, b.device, beat({ name: 'meta-lister-platform-0.1.0-def5678', version: '0.1.0' }));
    expect((await dealershipDiagnostics(t.cloud, t.admin, lot.dealership_id)).versions).toEqual({
      mismatch: true,
      by_device: { [a.device.deviceId]: 'meta-lister-platform-0.1.0-abc1234@0.1.0', [b.device.deviceId]: 'meta-lister-platform-0.1.0-def5678@0.1.0' },
    });
    await recordHeartbeat(t.cloud, b.device, beat({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0' }));
    expect((await dealershipDiagnostics(t.cloud, t.admin, lot.dealership_id)).versions.mismatch).toBe(false);
  });
});

// TEST FIXTURE: a labelled fake secret planted where a careless bundle would pick it up.
const PLANTED_SECRET = 'planted-diag-secret-7f3a9c2e5b1d';
const PLANTED_BUYER = 'Planted Buyer Name';

describe('diagnostics bundle: inventory sources, listing plans and GHL (task obs-1-health-rollup)', () => {
  it('lists each source with its last runs and plan counts by state; never the URL, config, note or error detail', async () => {
    const lot = await createDealership(t.cloud, t.tenantId, 'Inventory Diag Lot');
    const sourceId = newId('src');
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, config, authorization_note, authorized_by_user_id,
         refresh_interval_minutes, last_success_at, last_error_code)
       VALUES ($1, $2, $3, 'website_structured', 'Main site', $4, $5::jsonb, $6, $7, 360, now() - interval '2 hours', 'HTTP_500')`,
      [sourceId, t.tenantId, lot.dealership_id, `https://dealer.test/?key=${PLANTED_SECRET}`, JSON.stringify({ api_key: PLANTED_SECRET }), `Owner said yes; key ${PLANTED_SECRET}`, t.admin.userId],
    );
    const okRun = newId('run');
    const badRun = newId('run');
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, counts, started_at, heartbeat_at, finished_at)
       VALUES ($1, $2, $3, $4, 'SCHEDULED', 'SUCCEEDED', true, $5::jsonb, now() - interval '2 hours', now() - interval '2 hours', now() - interval '2 hours')`,
      [okRun, t.tenantId, lot.dealership_id, sourceId, JSON.stringify({ seen: 12, created: 2, note: PLANTED_SECRET })],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, error_code, error_detail, started_at, heartbeat_at, finished_at)
       VALUES ($1, $2, $3, $4, 'MANUAL', 'FAILED', false, 'HTTP_500', $5, now() - interval '1 hour', now() - interval '1 hour', now() - interval '1 hour')`,
      [badRun, t.tenantId, lot.dealership_id, sourceId, `Server said: token=${PLANTED_SECRET}`],
    );
    const box = await pairTestDevice(t, lot.dealership_id);
    await addTestAccount(t, box.device);
    const v1 = (await addTestVehicle(t, lot.dealership_id))['vehicle_id'];
    const v2 = (await addTestVehicle(t, lot.dealership_id))['vehicle_id'];
    const plan = (state: string, vehicleId: unknown, holds: string[], finished: boolean) =>
      t.cloud.db.query(
        `INSERT INTO listing_plans (plan_id, tenant_id, dealership_id, vehicle_id, intent, state, hold_reasons, detail, finished_at)
         VALUES ($1, $2, $3, $4, 'CREATE', $5, $6::jsonb, $7::jsonb, CASE WHEN $8::boolean THEN now() END)`,
        [newId('plan'), t.tenantId, lot.dealership_id, vehicleId, state, JSON.stringify(holds), JSON.stringify({ note: PLANTED_SECRET }), finished],
      );
    await plan('HELD', v1, ['NO_PHOTOS'], false);
    await plan('PROPOSED', v2, [], false);
    await plan('CANCELLED', v1, [], true);
    await plan('CANCELLED', v2, [], true);

    const bundle = await dealershipDiagnostics(t.cloud, t.admin, lot.dealership_id);
    expect(bundle.plans_by_state).toEqual({ CANCELLED: 2, HELD: 1, PROPOSED: 1 });
    expect(bundle.inventory_sources).toHaveLength(1);
    const [source] = bundle.inventory_sources;
    expect(source).toMatchObject({ source_id: sourceId, name: 'Main site', kind: 'website_structured', status: 'ACTIVE', refresh_interval_minutes: 360, last_error_code: 'HTTP_500', stale: true });
    expect(typeof source!.last_success_at).toBe('string');
    expect(source!.last_runs.map((r) => [r.run_id, r.state, r.error_code])).toEqual([
      [badRun, 'FAILED', 'HTTP_500'],
      [okRun, 'SUCCEEDED', null],
    ]);
    expect(source!.last_runs[1]).toMatchObject({ trigger: 'SCHEDULED', complete: true, counts: { seen: 12, created: 2 } });
    expect(typeof source!.last_runs[1]!.finished_at).toBe('string');
    // No link: the GHL part says so instead of failing.
    expect(bundle.ghl).toBeNull();

    const text = JSON.stringify(bundle);
    expect(text).not.toContain(PLANTED_SECRET);
    for (const word of ['base_url', '"config"', 'api_key', 'authorization_note', 'error_detail', 'dealer.test', 'Owner said', 'Server said']) expect(text).not.toContain(word);
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-diag-inv-'));
    try {
      writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundle, null, 2));
      expect(scanForSecrets(dir, { knownSecrets: [PLANTED_SECRET, adminToken] })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a dealership without sources or plans has empty lists, not errors', async () => {
    const lot = await createDealership(t.cloud, t.tenantId, 'Empty Diag Lot');
    const bundle = await dealershipDiagnostics(t.cloud, t.admin, lot.dealership_id);
    expect(bundle.inventory_sources).toEqual([]);
    expect(bundle.plans_by_state).toEqual({});
    expect(bundle.ghl).toBeNull();
  });
});

describe('diagnostics bundle: GHL summary without the token or buyer data (task obs-1-health-rollup)', () => {
  it('summarises the link, operations and attention; no GHL token, no buyer name, no phone', async () => {
    const h = await openCrmHarness();
    try {
      const dealer = await h.dealer('GHL Diag Motors');
      const link = await h.link(dealer);
      const lead = await h.lead(dealer, { buyer: PLANTED_BUYER });
      const phone = h.phone();
      await h.sync(lead, { displayName: PLANTED_BUYER, phoneE164: phone });
      await h.drain(h.runner());
      const ops = await h.ops(link.link_id);
      expect(ops.length).toBeGreaterThan(0);
      await h.db.query("UPDATE ghl_operations SET state = 'UNKNOWN', finished_at = NULL, next_reconcile_at = now() + interval '1 hour' WHERE ghl_op_id = $1", [ops[0]!.ghl_op_id]);
      await h.db.query(
        `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, severity, open_key, summary)
         VALUES ($1, $2, $3, $4, 'GHL_CALENDAR_MISSING', 'critical', $5, $6)`,
        [newId('att'), dealer.tenantId, dealer.dealershipId, link.link_id, `GHL_CALENDAR_MISSING:${link.link_id}`, `Calendar gone for ${PLANTED_BUYER}`],
      );

      const bundle = await dealershipDiagnostics(h.t.cloud, h.t.admin, dealer.dealershipId);
      expect(bundle.ghl).not.toBeNull();
      const ghl = bundle.ghl as GhlSummary;
      expect(bundle.ghl).toMatchObject({ state: 'ACTIVE', write_mode: 'TESTMARKET', auth_errors: 0, operations: { unknown: 1, diverged: 0, rejected: 0 } });
      expect(Object.values(ghl.lead_sync).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
      expect(ghl.attention).toEqual([{ reason: 'GHL_CALENDAR_MISSING', severity: 'critical', opened_at: expect.any(String) }]);
      expect(Array.isArray(ghl.configuration_missing)).toBe(true);

      const text = JSON.stringify(bundle);
      for (const banned of [PLANTED_BUYER, ALPHA_TOKEN, phone, phone.slice(2), 'summary', 'token_ciphertext']) expect(text).not.toContain(banned);
      const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-diag-ghl-'));
      try {
        writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundle, null, 2));
        expect(scanForSecrets(dir, { knownSecrets: [ALPHA_TOKEN, PLANTED_BUYER, phone] })).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      // Another tenant's staff cannot read it.
      const other = await h.tenant('GHL Diag Other');
      await expect(dealershipDiagnostics(h.t.cloud, other.admin, dealer.dealershipId)).rejects.toMatchObject({ status: 404 });
    } finally {
      await h.close();
    }
  });
});

describe('worker release in the heartbeat (protocol v1, additive)', () => {
  it('accepts an old heartbeat without release and a new one with it, over HTTP', async () => {
    const { device, keys } = await pairTestDevice(t);
    const token = await deviceToken(device, keys);
    const old = await heartbeatOverHttp(token, { agent_version: '0.0.9', protocol_version: 1, accounts: [], stats: { rss_mb: 90 } });
    expect(old.status).toBe(200);
    let stored = await t.cloud.db.one('SELECT agent_version, last_heartbeat FROM devices WHERE device_id = $1', [device.deviceId]);
    expect(stored!['agent_version']).toBe('0.0.9');
    expect(stored!['last_heartbeat']).not.toHaveProperty('release');
    let diag = await dealershipDiagnostics(t.cloud, t.admin, t.dealershipId);
    expect(diag.devices.find((d) => d.device_id === device.deviceId)).toMatchObject({ release: null, agent_version: '0.0.9' });

    const next = await heartbeatOverHttp(token, { agent_version: '0.1.0', protocol_version: 1, accounts: [], release: { name: 'meta-lister-platform', version: '0.1.0+abc1234' } });
    expect(next.status).toBe(200);
    stored = await t.cloud.db.one('SELECT last_heartbeat FROM devices WHERE device_id = $1', [device.deviceId]);
    expect(stored!['last_heartbeat']['release']).toEqual({ name: 'meta-lister-platform', version: '0.1.0+abc1234' });
    diag = await dealershipDiagnostics(t.cloud, t.admin, t.dealershipId);
    expect(diag.versions.by_device[device.deviceId]).toBe('meta-lister-platform@0.1.0+abc1234');

    const bad = await heartbeatOverHttp(token, { agent_version: '0.1.0', protocol_version: 1, accounts: [], release: { name: 'x', version: 7 } });
    expect(bad.status).toBe(400);
  });

  it('the worker runner sends its release in the heartbeat when it has one, and leaves the field out otherwise', async () => {
    const sent = async (release?: { name: string; version: string }) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-runner-release-'));
      const beats: Heartbeat[] = [];
      const client = {
        heartbeat: async (body: Heartbeat) => {
          beats.push(body);
          return { server_time: new Date().toISOString(), accounts: [], enrollments: [] };
        },
        claim: async () => ({ job: null }),
        complete: async () => ({ state: 'QUEUED' }),
        events: async () => ({ accepted: 1 }),
      } as unknown as CloudClient;
      const identity: DeviceIdentity = {
        device_id: 'dev_rel', tenant_id: 'ten_rel', dealership_id: 'dlr_rel', cloud_url: 'http://127.0.0.1:1', private_key_pem: '', public_key_pem: '',
        cloud_signing_public_key_pem: generateEd25519().publicKeyPem, protocol_version: PROTOCOL_VERSION, paired_at: new Date().toISOString(),
      };
      const journal = new Journal(path.join(dir, 'journal.db'));
      const runner = new WorkerRunner(
        {
          identity, journal, client, browsers: { state: () => 'STOPPED', closeAll: async () => undefined } as never, photos: {} as PhotoCache, logger: silentLogger,
          evidenceDir: path.join(dir, 'evidence'), leaseMarginMs: 0,
        },
        { pollMs: 20, heartbeatMs: 40, maxConcurrent: 1, agentVersion: '0.1.0', ...(release ? { release } : {}) },
      );
      await runner.start();
      try {
        const deadline = Date.now() + 10_000;
        while (beats.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      } finally {
        await runner.stop(1000);
        rmSync(dir, { recursive: true, force: true });
      }
      expect(beats.length).toBeGreaterThan(0);
      return HeartbeatSchema.parse(beats[0]);
    };
    expect((await sent({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0' })).release).toEqual({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0' });
    expect(await sent()).not.toHaveProperty('release');
  });

  it('readReleaseInfo prefers RELEASE.json and falls back to package.json', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-release-'));
    try {
      expect(readReleaseInfo(dir)).toBeUndefined();
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'meta-lister-platform', version: '0.1.0' }));
      expect(readReleaseInfo(dir)).toEqual({ name: 'meta-lister-platform', version: '0.1.0' });
      writeFileSync(path.join(dir, 'RELEASE.json'), JSON.stringify({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0', git_sha: 'abc1234', dirty: false }));
      expect(readReleaseInfo(dir)).toEqual({ name: 'meta-lister-platform-0.1.0-abc1234', version: '0.1.0' });
      writeFileSync(path.join(dir, 'RELEASE.json'), '{not json');
      expect(readReleaseInfo(dir)).toEqual({ name: 'meta-lister-platform', version: '0.1.0' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
