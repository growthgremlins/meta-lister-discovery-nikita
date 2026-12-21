import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { createPairingCode, pairDevice, revokeDevice } from '../src/cloud/services/devices.js';
import { startEnrollment } from '../src/cloud/services/enrollment.js';
import { claimJob, completeJob, requestInboxSync, requestListingCreate } from '../src/cloud/services/jobs.js';
import { listPairingCodes, moveAccount, renameAccount, revokePairingCode, setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, createTenantByStaff, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { silentLogger } from '../src/shared/log.js';
import { verifyEnvelope } from '../src/worker/lease.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { scanForSecrets } from './helpers/secret-scan.js';

const execFileAsync = promisify(execFile);
const CLI = path.resolve('ops/tools/meta-lister-admin.mjs');

let t: TestCloud;
let server: CloudServer;
let other: { tenantId: string; dealershipId: string; staff: StaffPrincipal; token: string };
let adminToken: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const tenant = await createTenant(t.cloud, 'Other Tenant B');
  const dealership = await createDealership(t.cloud, tenant.tenant_id, 'Other Motors B');
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'b-admin@dreidas.test', role: 'tenant_admin', password: 'tenant-b-pass-1' });
  other = { tenantId: tenant.tenant_id, dealershipId: dealership.dealership_id, staff: principalForUser(user), token: (await staffLogin(t.cloud, 'b-admin@dreidas.test', 'tenant-b-pass-1'))!.token };
  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function api(token: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(server.url + url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function cli(args: string[], token: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url, META_LISTER_ADMIN_TOKEN: token };
  delete env['META_LISTER_ADMIN_PASSWORD'];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const auditFor = (target: string, action: string) =>
  t.cloud.db.query('SELECT * FROM audit_events WHERE target = $1 AND action = $2', [target, action]);

async function pendingAccount(deviceId: string, handle: string) {
  return createAccount(t.cloud, t.admin, { deviceId, displayName: 'Pat Pending', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: handle });
}

/** A view of `db` that appends every statement it runs (inside transactions too) to `log`, whitespace collapsed. */
function recordingDb(db: Db, log: string[]): Db {
  const note = (sql: string) => log.push(sql.replace(/\s+/g, ' ').trim());
  return {
    kind: db.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.query<T>(sql, params)),
    one: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.one<T>(sql, params)),
    exec: (sql: string) => (note(sql), db.exec(sql)),
    tx: <T>(fn: (inner: Db) => Promise<T>) => db.tx((inner) => fn(recordingDb(inner, log))),
    close: () => db.close(),
  };
}

describe('dealerships', () => {
  it('lists dealerships tenant-scoped; the platform admin sees all with tenant ids', async () => {
    const all = await api(adminToken, 'GET', '/v1/admin/dealerships');
    expect(all.status).toBe(200);
    expect(all.json).toContainEqual(expect.objectContaining({ dealership_id: t.dealershipId, tenant_id: t.tenantId }));
    expect(all.json).toContainEqual(expect.objectContaining({ dealership_id: other.dealershipId, tenant_id: other.tenantId, tenant_name: 'Other Tenant B' }));
    const mine = await api(other.token, 'GET', '/v1/admin/dealerships');
    expect(mine.json.map((d: any) => d.dealership_id)).toEqual([other.dealershipId]);
  });

  it('the CLI creates a dealership inside an existing tenant and lists it; another tenant gets 404', async () => {
    const r = await cli(['add-dealership', '--tenant-id', t.tenantId, '--dealership', 'Second Lot A'], adminToken);
    expect(r.code, r.stderr).toBe(0);
    const created = JSON.parse(r.stdout);
    expect(created).toMatchObject({ tenant_id: t.tenantId, name: 'Second Lot A' });
    const list = await cli(['dealerships'], adminToken);
    expect(JSON.parse(list.stdout)).toContainEqual(expect.objectContaining({ dealership_id: created.dealership_id, tenant_id: t.tenantId }));
    expect((await t.cloud.db.query('SELECT 1 FROM tenants')).length).toBe(2); // no new tenant
    const [entry, ...more] = await auditFor(created.dealership_id, 'DEALERSHIP_CREATED');
    expect(more).toEqual([]);
    expect(entry).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: t.admin.userId });
    expect(entry.data).toEqual({ dealership_id: created.dealership_id, name: 'Second Lot A', timezone: 'America/Chicago' });
    const cross = await cli(['add-dealership', '--tenant-id', t.tenantId, '--dealership', 'Sneaky'], other.token);
    expect(cross.code).toBe(1);
    expect(cross.stderr).toContain('404');
    const otherList = JSON.parse((await cli(['dealerships'], other.token)).stdout);
    expect(otherList.map((d: any) => d.dealership_id)).toEqual([other.dealershipId]);
    expect(await t.cloud.db.query("SELECT 1 FROM dealerships WHERE name = 'Sneaky'")).toEqual([]);
  });

  it('a tenant admin creating a dealership in their own tenant is audited under their own user; a refused one leaves no row', async () => {
    const r = await api(other.token, 'POST', '/v1/admin/dealerships', { tenant_id: other.tenantId, name: 'Other Lot B2', timezone: 'America/Denver' });
    expect(r.status).toBe(201);
    const [entry] = await auditFor(r.json.dealership_id, 'DEALERSHIP_CREATED');
    expect(entry).toMatchObject({ tenant_id: other.tenantId, actor_type: 'staff', actor_id: other.staff.userId });
    expect(entry.data).toMatchObject({ name: 'Other Lot B2', timezone: 'America/Denver' });
    const before = (await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'DEALERSHIP_CREATED'")).length;
    expect((await api(adminToken, 'POST', '/v1/admin/dealerships', { tenant_id: 'ten_missing', name: 'Nowhere' })).status).toBe(404);
    expect((await api(other.token, 'POST', '/v1/admin/dealerships', { tenant_id: t.tenantId, name: 'Cross Lot' })).status).toBe(404);
    expect((await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'DEALERSHIP_CREATED'")).length).toBe(before);
  });
});

describe('tenants', () => {
  it('a platform admin lists every tenant; a tenant admin only its own; no token is refused', async () => {
    const all = await api(adminToken, 'GET', '/v1/admin/tenants');
    expect(all.status).toBe(200);
    const ids = all.json.map((r: { tenant_id: string }) => r.tenant_id);
    expect(ids).toEqual(expect.arrayContaining([t.tenantId, other.tenantId]));
    expect(all.json.find((r: { tenant_id: string }) => r.tenant_id === other.tenantId)).toMatchObject({ name: 'Other Tenant B', dealership_count: expect.any(Number) });

    const own = await api(other.token, 'GET', '/v1/admin/tenants');
    expect(own.status).toBe(200);
    expect(own.json.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([other.tenantId]);
    expect((await fetch(`${server.url}/v1/admin/tenants`)).status).toBe(401);

    const r = await cli(['tenants'], other.token);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).map((x: { tenant_id: string }) => x.tenant_id)).toEqual([other.tenantId]);
  });

  it('the CLI setup-dealership audits TENANT_CREATED under the platform admin, with no secret in the details', async () => {
    const r = await cli(['setup-dealership', '--tenant', 'Audited Tenant C', '--dealership', 'Audited Lot C'], adminToken);
    expect(r.code, r.stderr).toBe(0);
    const tenant = await t.cloud.db.one("SELECT * FROM tenants WHERE name = 'Audited Tenant C'");
    const [entry, ...more] = await auditFor(tenant!['tenant_id'], 'TENANT_CREATED');
    expect(more).toEqual([]);
    expect(entry).toMatchObject({ tenant_id: tenant!['tenant_id'], actor_type: 'staff', actor_id: t.admin.userId });
    expect(entry.data).toEqual({ tenant_id: tenant!['tenant_id'], name: 'Audited Tenant C' });
    expect(Object.keys(entry.data).filter((k) => /password|token|hash|secret/i.test(k))).toEqual([]);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tenant-audit-'));
    try {
      writeFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify(entry) + '\n');
      const { password_hash } = (await t.cloud.db.one('SELECT password_hash FROM staff_users WHERE user_id = $1', [t.admin.userId]))!;
      const knownSecrets = [adminToken, sha256Hex(adminToken), 'admin-pass-1', password_hash];
      expect(scanForSecrets(dir, { knownSecrets, knownSecretHashes: [sha256Hex(adminToken)] })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a non-platform admin is refused and nothing is written', async () => {
    const before = (await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'TENANT_CREATED'")).length;
    expect((await api(other.token, 'POST', '/v1/admin/tenants', { name: 'Refused Tenant' })).status).toBe(403);
    expect(await t.cloud.db.query("SELECT 1 FROM tenants WHERE name = 'Refused Tenant'")).toEqual([]);
    expect((await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'TENANT_CREATED'")).length).toBe(before);
  });

  for (const failing of ['INSERT INTO tenants', 'INSERT INTO audit_events'] as const) {
    it(`the tenant and its TENANT_CREATED row commit together: a failing "${failing}" leaves neither`, async () => {
      const failingDb = (db: Db): Db => ({
        ...db,
        query: <T = Row>(sql: string, params?: unknown[]) => (sql.includes(failing) ? Promise.reject(new Error('boom')) : db.query<T>(sql, params)),
        one: <T = Row>(sql: string, params?: unknown[]) => (sql.includes(failing) ? Promise.reject(new Error('boom')) : db.one<T>(sql, params)),
        tx: <T>(fn: (inner: Db) => Promise<T>) => db.tx((inner) => fn(failingDb(inner))),
      });
      const before = (await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'TENANT_CREATED'")).length;
      const name = `Doomed Tenant ${failing}`;
      await expect(createTenantByStaff({ ...t.cloud, db: failingDb(t.cloud.db) }, t.admin, name)).rejects.toThrow('boom');
      expect(await t.cloud.db.query('SELECT 1 FROM tenants WHERE name = $1', [name])).toEqual([]);
      expect((await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'TENANT_CREATED'")).length).toBe(before);
    });
  }
});

describe('account lifecycle', () => {
  it('renames display name and handle, audited; refused while a sign-in is open; 404 across tenants', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const r = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/rename`, { display_name: 'Sam S.', external_handle: 'sam.s' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ display_name: 'Sam S.', external_handle: 'sam.s', status: 'READY' });
    expect(await auditFor(account.account_id, 'ACCOUNT_RENAMED')).toHaveLength(1);
    expect((await api(other.token, 'POST', `/v1/admin/accounts/${account.account_id}/rename`, { display_name: 'x' })).status).toBe(404);

    const { device: d2 } = await pairTestDevice(t);
    const pending = await pendingAccount(d2.deviceId, 'pat.p');
    await startEnrollment(t.cloud, t.admin, pending.account_id);
    const refused = await api(adminToken, 'POST', `/v1/admin/accounts/${pending.account_id}/rename`, { display_name: 'Pat' });
    expect(refused).toMatchObject({ status: 409, json: { error: 'ENROLLMENT_OPEN' } });
  });

  it('a handle rename gives QUEUED jobs and their operations the new handle with a matching payload_hash, audited; finished work and a display-name rename are left alone', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device, 'old.handle');
    const { job } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
    const { job: done } = await requestInboxSync(t.cloud, t.admin, account.account_id);
    await t.cloud.db.query("UPDATE jobs SET state = 'FAILED' WHERE job_id = $1", [done['job_id']]);
    await t.cloud.db.query("UPDATE business_operations SET state = 'FAILED' WHERE operation_id = $1", [done['operation_id']]);
    const read = async (jobId: string) => {
      const row = (await t.cloud.db.one('SELECT operation_id, payload, payload_hash FROM jobs WHERE job_id = $1', [jobId]))!;
      const op = await t.cloud.db.one('SELECT payload, payload_hash FROM business_operations WHERE operation_id = $1', [row['operation_id']]);
      return { job: { payload: row['payload'], payload_hash: row['payload_hash'] }, op };
    };
    const before = await read(job['job_id']);
    const doneBefore = await read(done['job_id']);
    expect(before.op).toEqual(before.job);
    expect(before.job.payload.account.expected_handle).toBe('old.handle');

    await renameAccount(t.cloud, t.admin, account.account_id, { displayName: 'Sam R.' });
    expect(await read(job['job_id'])).toEqual(before); // the handle did not change: the payload is not touched

    const r = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/rename`, { external_handle: 'new.handle' });
    expect(r).toMatchObject({ status: 200, json: { display_name: 'Sam R.', external_handle: 'new.handle' } });
    const after = await read(job['job_id']);
    expect(after.job.payload).toEqual({ ...before.job.payload, account: { ...before.job.payload.account, expected_handle: 'new.handle' } });
    expect(after.job.payload_hash).toBe(sha256Hex(canonicalJson(after.job.payload)));
    expect(after.job.payload_hash).not.toBe(before.job.payload_hash);
    expect(after.op).toEqual(after.job); // the operation carries the same payload and hash
    expect(await read(done['job_id'])).toEqual(doneBefore); // finished work keeps the handle it ran with

    const renames = (await auditFor(account.account_id, 'ACCOUNT_RENAMED')).map((e) => e['data']);
    expect(renames).toHaveLength(2);
    expect(renames).toContainEqual({ display_name: { from: 'Sam Seller', to: 'Sam R.' }, external_handle: { from: 'old.handle', to: 'old.handle' }, retargeted_job_ids: [] });
    expect(renames).toContainEqual({ display_name: { from: 'Sam R.', to: 'Sam R.' }, external_handle: { from: 'old.handle', to: 'new.handle' }, retargeted_job_ids: [job['job_id']] });

    // The worker receives the new handle for its wrong-account check (M10), and the payload passes its own hash check.
    const envelope = (await claimJob(t.cloud, device))!;
    expect(envelope).toMatchObject({ job_id: job['job_id'], payload: { account: { expected_handle: 'new.handle' } } });
    expect(verifyEnvelope(envelope, t.cloud.config.signingKey.publicKeyPem, device.deviceId)).toEqual({ ok: true });
  });

  for (const state of ['CLAIMED', 'SENDING'] as const) {
    it(`refuses a handle rename while a job is ${state} (409 ACCOUNT_BUSY) and changes nothing; a display-name rename still works`, async () => {
      const { device } = await pairTestDevice(t);
      const handle = `busy.${state.toLowerCase()}`;
      const account = await addTestAccount(t, device, handle);
      await requestInboxSync(t.cloud, t.admin, account.account_id);
      const claimed = (await claimJob(t.cloud, device))!;
      if (state === 'SENDING') await t.cloud.db.query("UPDATE jobs SET state = 'SENDING' WHERE job_id = $1", [claimed.job_id]);
      const { job: waiting } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
      const hashOf = async () => (await t.cloud.db.one('SELECT payload_hash FROM jobs WHERE job_id = $1', [waiting['job_id']]))!['payload_hash'];
      const hashBefore = await hashOf();

      const refused = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/rename`, { external_handle: 'someone.else' });
      expect(refused).toMatchObject({ status: 409, json: { error: 'ACCOUNT_BUSY' } });
      expect((await t.cloud.db.one('SELECT external_handle FROM accounts WHERE account_id = $1', [account.account_id]))!['external_handle']).toBe(handle);
      expect(await hashOf()).toBe(hashBefore);
      expect(await auditFor(account.account_id, 'ACCOUNT_RENAMED')).toHaveLength(0);
      // A display-name change leaves the payloads alone, so the worker holding one is no reason to refuse it.
      expect(await renameAccount(t.cloud, t.admin, account.account_id, { displayName: 'Sam B.' })).toMatchObject({ display_name: 'Sam B.', external_handle: handle });
    });
  }

  it('disabling is never refused for a job already handed out: its id is returned and audited, and its ACCOUNT_NOT_READY outcome leaves the account DISABLED', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await requestInboxSync(t.cloud, t.admin, account.account_id);
    const claimed = (await claimJob(t.cloud, device))!;
    const off = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/disable`);
    expect(off).toMatchObject({ status: 200, json: { status: 'DISABLED', in_flight_job_ids: [claimed.job_id] } });
    const [entry, ...more] = await auditFor(account.account_id, 'ACCOUNT_DISABLED');
    expect(more).toEqual([]);
    expect(entry!['data']).toEqual({ from: 'READY', in_flight_job_ids: [claimed.job_id] });
    // The worker's session check then finds the account signed out: the job waits again, the account stays DISABLED.
    const report = { attempt_no: claimed.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'ACCOUNT_NOT_READY', session_state: 'LOGGED_OUT' } as const;
    expect(await completeJob(t.cloud, device, claimed.job_id, report)).toEqual({ state: 'QUEUED' });
    expect(await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [account.account_id])).toEqual({ status: 'DISABLED', status_reason: 'DISABLED_BY_STAFF' });
    expect(await claimJob(t.cloud, device)).toBeNull();
  });

  it('disables and re-enables an account, audited, through the API and the CLI; 404 across tenants', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const off = await cli(['disable-account', '--account', account.account_id], adminToken);
    expect(off.code, off.stderr).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({ account_id: account.account_id, status: 'DISABLED' });
    await requestInboxSync(t.cloud, t.admin, account.account_id);
    expect(await claimJob(t.cloud, device)).toBeNull(); // a disabled account gets no work
    const on = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/enable`);
    expect(on.json).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'REENABLED' });
    expect(await auditFor(account.account_id, 'ACCOUNT_DISABLED')).toHaveLength(1);
    expect(await auditFor(account.account_id, 'ACCOUNT_ENABLED')).toHaveLength(1);
    expect((await api(other.token, 'POST', `/v1/admin/accounts/${account.account_id}/disable`)).status).toBe(404);
  });

  it('renames an account through the CLI: --name and --handle each change only their own field, audited; with neither it exits 2', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device, 'cli.before');
    const rename = (...flags: string[]) => cli(['rename-account', '--account', account.account_id, ...flags], adminToken);

    const named = await rename('--name', 'Sam C.');
    expect(named.code, named.stderr).toBe(0);
    expect(JSON.parse(named.stdout)).toMatchObject({ account_id: account.account_id, display_name: 'Sam C.', external_handle: 'cli.before' });

    const handled = await rename('--handle', 'cli.after');
    expect(handled.code, handled.stderr).toBe(0);
    expect(JSON.parse(handled.stdout)).toMatchObject({ account_id: account.account_id, display_name: 'Sam C.', external_handle: 'cli.after' });

    const neither = await rename();
    expect(neither.code).toBe(2);
    expect(neither.stderr).toContain('rename-account needs --name or --handle');
    expect(await auditFor(account.account_id, 'ACCOUNT_RENAMED')).toHaveLength(2); // the refused call recorded nothing
  });

  it('re-enables an account through the CLI, audited; enable is 404 across tenants and leaves the account DISABLED', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await setAccountEnabled(t.cloud, t.admin, account.account_id, false);
    const statusNow = async () => (await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account.account_id]))!['status'];

    expect(await api(other.token, 'POST', `/v1/admin/accounts/${account.account_id}/enable`)).toMatchObject({ status: 404 });
    expect(await statusNow()).toBe('DISABLED');
    expect(await auditFor(account.account_id, 'ACCOUNT_ENABLED')).toHaveLength(0);

    const on = await cli(['enable-account', '--account', account.account_id], adminToken);
    expect(on.code, on.stderr).toBe(0);
    expect(JSON.parse(on.stdout)).toMatchObject({ account_id: account.account_id, status: 'NEEDS_ATTENTION', status_reason: 'REENABLED' });
    expect(await statusNow()).toBe('NEEDS_ATTENTION');
    expect(await auditFor(account.account_id, 'ACCOUNT_ENABLED')).toHaveLength(1);
  });

  it('moves an account and its QUEUED jobs to a replacement device, audited; it then needs a sign-in there', async () => {
    const { device: oldBox } = await pairTestDevice(t);
    const { device: newBox } = await pairTestDevice(t);
    const account = await addTestAccount(t, oldBox);
    const { job } = await requestInboxSync(t.cloud, t.admin, account.account_id);
    const r = await cli(['move-account', '--account', account.account_id, '--device', newBox.deviceId], adminToken);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ device_id: newBox.deviceId, status: 'NEEDS_ATTENTION', status_reason: 'MOVED_TO_NEW_DEVICE' });
    expect((await t.cloud.db.one('SELECT device_id, state FROM jobs WHERE job_id = $1', [job['job_id']]))).toEqual({ device_id: newBox.deviceId, state: 'QUEUED' });
    const [entry] = await auditFor(account.account_id, 'ACCOUNT_MOVED');
    expect(entry!['data']).toMatchObject({ from_device_id: oldBox.deviceId, to_device_id: newBox.deviceId, queued_jobs_moved: 1 });
    expect(await claimJob(t.cloud, oldBox)).toBeNull();
  });

  for (const state of ['CLAIMED', 'SENDING', 'UNKNOWN'] as const) {
    it(`refuses the move while the account has a ${state} job`, async () => {
      const { device: oldBox } = await pairTestDevice(t);
      const { device: newBox } = await pairTestDevice(t);
      const account = await addTestAccount(t, oldBox);
      await requestInboxSync(t.cloud, t.admin, account.account_id);
      const claimed = await claimJob(t.cloud, oldBox);
      expect(claimed).not.toBeNull();
      if (state !== 'CLAIMED') await t.cloud.db.query('UPDATE jobs SET state = $2 WHERE job_id = $1', [claimed!.job_id, state]);
      await expect(moveAccount(t.cloud, t.admin, account.account_id, newBox.deviceId)).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_HAS_ACTIVE_JOB' });
      expect((await t.cloud.db.one('SELECT device_id FROM accounts WHERE account_id = $1', [account.account_id]))!['device_id']).toBe(oldBox.deviceId);
      expect(await auditFor(account.account_id, 'ACCOUNT_MOVED')).toHaveLength(0);
    });
  }

  it('refuses the move while a sign-in is open, to another dealership, to a revoked box, and across tenants (404)', async () => {
    const { device: oldBox } = await pairTestDevice(t);
    const { device: newBox } = await pairTestDevice(t);
    const pending = await pendingAccount(oldBox.deviceId, 'move.me');
    await startEnrollment(t.cloud, t.admin, pending.account_id);
    await expect(moveAccount(t.cloud, t.admin, pending.account_id, newBox.deviceId)).rejects.toMatchObject({ status: 409, code: 'ENROLLMENT_OPEN' });

    const account = await addTestAccount(t, newBox);
    const secondLot = await createDealership(t.cloud, t.tenantId, 'Third Lot A');
    const { device: elsewhere } = await pairTestDevice(t, secondLot.dealership_id);
    await expect(moveAccount(t.cloud, t.admin, account.account_id, elsewhere.deviceId)).rejects.toMatchObject({ status: 409, code: 'DEVICE_IN_ANOTHER_DEALERSHIP' });
    const { device: gone } = await pairTestDevice(t);
    await revokeDevice(t.cloud, t.admin, gone.deviceId);
    await expect(moveAccount(t.cloud, t.admin, account.account_id, gone.deviceId)).rejects.toMatchObject({ status: 409, code: 'DEVICE_NOT_ACTIVE' });
    await expect(moveAccount(t.cloud, other.staff, account.account_id, newBox.deviceId)).rejects.toMatchObject({ status: 404 });
    const { device: theirs } = await pairTestDevice(t, other.dealershipId);
    const theirAccount = await addTestAccount(t, theirs);
    await expect(moveAccount(t.cloud, other.staff, theirAccount.account_id, oldBox.deviceId)).rejects.toMatchObject({ status: 404 });
  });
});

describe('devices and pairing codes', () => {
  it('lists and revokes pending pairing codes (never showing the code), audited; a revoked code no longer pairs', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'spare-box' });
    const list = await cli(['pairing-codes', '--dealership', t.dealershipId], adminToken);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).not.toContain(code);
    const entry = JSON.parse(list.stdout).find((c: any) => c.device_name === 'spare-box');
    expect(entry.ref).toMatch(/^pc_[0-9a-f]{32}$/);
    expect(Object.keys(entry).sort()).toEqual(['created_by', 'dealership_id', 'device_name', 'expires_at', 'ref', 'tenant_id']);
    expect(await listPairingCodes(t.cloud, other.staff)).toEqual([]);
    await expect(listPairingCodes(t.cloud, other.staff, t.dealershipId)).rejects.toMatchObject({ status: 404 });
    await expect(revokePairingCode(t.cloud, other.staff, entry.ref)).rejects.toMatchObject({ status: 404 });

    const revoked = await cli(['revoke-pairing-code', '--id', entry.ref], adminToken);
    expect(JSON.parse(revoked.stdout)).toEqual({ ref: entry.ref, revoked: true });
    expect(await auditFor(entry.ref, 'PAIRING_CODE_REVOKED')).toHaveLength(1);
    expect((await listPairingCodes(t.cloud, t.admin, t.dealershipId)).map((c) => c['ref'])).not.toContain(entry.ref);
    await expect(pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem })).rejects.toMatchObject({ code: 'INVALID_PAIRING_CODE' });
  });

  it('renames a device, audited; 404 across tenants', async () => {
    const { device } = await pairTestDevice(t);
    const r = await cli(['rename-device', '--device', device.deviceId, '--name', 'lot-box-front'], adminToken);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ device_id: device.deviceId, name: 'lot-box-front' });
    expect(await auditFor(device.deviceId, 'DEVICE_RENAMED')).toHaveLength(1);
    expect((await api(other.token, 'POST', `/v1/admin/devices/${device.deviceId}/rename`, { name: 'x' })).status).toBe(404);
  });

  it('device revoke over JSON is admin-only: 404 across tenants, 403 for an operator, 409 ALREADY_REVOKED the second time', async () => {
    const { device } = await pairTestDevice(t);
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'a-operator@dreidas.test', role: 'operator', password: 'operator-a-pass-1' });
    const operatorToken = (await staffLogin(t.cloud, 'a-operator@dreidas.test', 'operator-a-pass-1'))!.token;
    const revoke = (token: string) => api(token, 'POST', `/v1/admin/devices/${device.deviceId}/revoke`);
    const status = async () => (await t.cloud.db.one('SELECT status FROM devices WHERE device_id = $1', [device.deviceId]))!['status'];

    expect(await revoke(other.token)).toMatchObject({ status: 404 });
    expect(await revoke(operatorToken)).toMatchObject({ status: 403, json: { error: 'ADMIN_ONLY' } });
    expect(await status()).toBe('ACTIVE');
    expect(await auditFor(device.deviceId, 'DEVICE_REVOKED')).toEqual([]);

    expect(await revoke(adminToken)).toMatchObject({ status: 200, json: { revoked: true } });
    expect(await revoke(adminToken)).toMatchObject({ status: 409, json: { error: 'ALREADY_REVOKED' } });
    await expect(revokeDevice(t.cloud, t.admin, device.deviceId)).rejects.toMatchObject({ status: 409, code: 'ALREADY_REVOKED' });
    expect(await auditFor(device.deviceId, 'DEVICE_REVOKED')).toHaveLength(1);
    // A revoked box stays revoked for everyone: the other tenant still sees nothing, the operator still a refusal.
    expect(await revoke(other.token)).toMatchObject({ status: 404 });
    expect(await revoke(operatorToken)).toMatchObject({ status: 403 });
  });

  it('revokeDevice cancels only QUEUED jobs of its accounts and flags them NEEDS_ATTENTION in one transaction', async () => {
    const { device } = await pairTestDevice(t);
    const busy = await addTestAccount(t, device);
    const idle = await addTestAccount(t, device);
    await requestInboxSync(t.cloud, t.admin, busy.account_id);
    const claimed = await claimJob(t.cloud, device, { availableAccountIds: [busy.account_id] });
    const { job: queued } = await requestInboxSync(t.cloud, t.admin, idle.account_id);
    const { device: bystander } = await pairTestDevice(t);
    const bystanderAccount = await addTestAccount(t, bystander);
    const { job: untouched } = await requestInboxSync(t.cloud, t.admin, bystanderAccount.account_id);

    // A failing statement inside the transaction rolls everything back: nothing is cancelled, nothing flagged.
    await t.cloud.db.exec(`CREATE FUNCTION fail_revoke_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.action = 'DEVICE_REVOKED' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_revoke_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_revoke_audit();`);
    await expect(revokeDevice(t.cloud, t.admin, device.deviceId)).rejects.toThrow(/boom/);
    await t.cloud.db.exec('DROP TRIGGER fail_revoke_audit ON audit_events; DROP FUNCTION fail_revoke_audit();');
    expect((await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [queued['job_id']]))!['state']).toBe('QUEUED');
    expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [idle.account_id]))!['status']).toBe('READY');

    await expect(revokeDevice(t.cloud, other.staff, device.deviceId)).rejects.toMatchObject({ status: 404 });
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    const state = async (id: string) => (await t.cloud.db.one('SELECT state, failure_reason FROM jobs WHERE job_id = $1', [id]))!;
    expect(await state(queued['job_id'])).toEqual({ state: 'CANCELLED', failure_reason: 'DEVICE_REVOKED' });
    expect((await state(claimed!.job_id))['state']).toBe('CLAIMED');
    expect((await state(untouched['job_id']))['state']).toBe('QUEUED');
    const statuses = await t.cloud.db.query('SELECT account_id, status, status_reason FROM accounts WHERE device_id = $1 ORDER BY account_id', [device.deviceId]);
    expect(statuses.every((a) => a['status'] === 'NEEDS_ATTENTION' && a['status_reason'] === 'DEVICE_REVOKED')).toBe(true);
    expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [bystanderAccount.account_id]))!['status']).toBe('READY');
    const [entry] = await auditFor(device.deviceId, 'DEVICE_REVOKED');
    expect(entry!['data']).toMatchObject({ cancelled_job_ids: [queued['job_id']] });
  });

  it("revokeDevice locks in a move's order (the box's accounts, then the device, then the QUEUED jobs) before writing", async () => {
    // A move locks the account, then the new computer, then the QUEUED jobs. A revoke that locked the computer or the
    // jobs before the accounts could deadlock with a move racing it, so the 404 check reads the computer unlocked.
    const { device } = await pairTestDevice(t);
    const first = await addTestAccount(t, device);
    const second = await addTestAccount(t, device);
    const { job: a } = await requestInboxSync(t.cloud, t.admin, first.account_id);
    const { job: b } = await requestListingCreate(t.cloud, t.admin, { accountId: second.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
    const log: string[] = [];
    await revokeDevice({ ...t.cloud, db: recordingDb(t.cloud.db, log) }, t.admin, device.deviceId);

    const at = (pattern: RegExp) => log.findIndex((sql) => pattern.test(sql));
    const accountLocks = log.flatMap((sql, i) => (/FROM accounts WHERE device_id = \$1 ORDER BY account_id FOR NO KEY UPDATE$/.test(sql) ? [i] : []));
    const deviceLock = at(/FROM devices WHERE device_id = \$1 FOR UPDATE$/);
    const jobLock = at(/FROM jobs .*FOR UPDATE OF j$/);
    const firstWrite = at(/^(UPDATE|DELETE|INSERT)\b/);
    expect(log[0]).toMatch(/^SELECT [^;]* FROM devices WHERE device_id = \$1$/);
    expect(accountLocks.length).toBeGreaterThan(0);
    expect(accountLocks[0]).toBeGreaterThan(0);
    expect(deviceLock).toBeGreaterThan(accountLocks[0]!);
    expect(jobLock).toBeGreaterThan(deviceLock);
    expect(Math.max(...accountLocks)).toBeLessThan(jobLock);
    expect(firstWrite).toBeGreaterThan(jobLock);

    const states = await t.cloud.db.query('SELECT state, failure_reason FROM jobs WHERE job_id = ANY($1::text[])', [[a['job_id'], b['job_id']]]);
    expect(states).toEqual([
      { state: 'CANCELLED', failure_reason: 'DEVICE_REVOKED' },
      { state: 'CANCELLED', failure_reason: 'DEVICE_REVOKED' },
    ]);
    const [entry] = await auditFor(device.deviceId, 'DEVICE_REVOKED');
    expect(entry!['data']['cancelled_job_ids']).toEqual([a['job_id'], b['job_id']].sort());
    expect([...entry!['data']['flagged_account_ids']].sort()).toEqual([first.account_id, second.account_id].sort());
    expect((await t.cloud.db.one('SELECT status FROM devices WHERE device_id = $1', [device.deviceId]))!['status']).toBe('REVOKED');
  });
});

describe('setAccountEnabled', () => {
  it('is idempotent and refuses while a sign-in is open', async () => {
    const { device } = await pairTestDevice(t);
    const pending = await pendingAccount(device.deviceId, 'idem.p');
    await startEnrollment(t.cloud, t.admin, pending.account_id);
    await expect(setAccountEnabled(t.cloud, t.admin, pending.account_id, false)).rejects.toMatchObject({ status: 409, code: 'ENROLLMENT_OPEN' });
    const ready = await addTestAccount(t, (await pairTestDevice(t)).device);
    expect((await setAccountEnabled(t.cloud, t.admin, ready.account_id, true))['status']).toBe('READY');
    await expect(renameAccount(t.cloud, t.admin, ready.account_id, {})).rejects.toMatchObject({ status: 400 });
  });

  it('a DISABLED account stays DISABLED: ready is refused (409 ACCOUNT_DISABLED) and a pause leaves it; enabled, ready works again', async () => {
    const account = await addTestAccount(t, (await pairTestDevice(t)).device);
    const status = async () => (await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [account.account_id]))!;
    await setAccountEnabled(t.cloud, t.admin, account.account_id, false);
    const refused = await api(adminToken, 'POST', `/v1/admin/accounts/${account.account_id}/ready`);
    expect(refused).toMatchObject({ status: 409, json: { error: 'ACCOUNT_DISABLED' } });
    await expect(setAccountReady(t.cloud, other.staff, account.account_id)).rejects.toMatchObject({ status: 404 });
    // What completeJob does when the worker reports ACCOUNT_NOT_READY for a job handed out before the disable.
    await pauseAccount(t.cloud.db, account.account_id, 'ACCOUNT_NOT_READY');
    expect(await status()).toEqual({ status: 'DISABLED', status_reason: 'DISABLED_BY_STAFF' });
    expect(await auditFor(account.account_id, 'ACCOUNT_READY')).toHaveLength(1); // only addTestAccount's

    await setAccountEnabled(t.cloud, t.admin, account.account_id, true);
    expect((await setAccountReady(t.cloud, t.admin, account.account_id))['status']).toBe('READY');
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT'); // an enabled account is still paused as before
    expect(await status()).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
  });
});
