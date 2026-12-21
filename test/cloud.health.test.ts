// The health rollup (task obs-1-health-rollup): one read-only report per dealership, built from the existing tables,
// the audit log and getGhlStatus. Each signal is made to appear and then to clear. Everything here is SIMULATED:
// synthetic dealerships, testmarket accounts and the localhost fake GHL. Nothing talks to Facebook or the real GHL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { DEFAULT_HEALTH_THRESHOLDS, healthReport, type DealershipHealth, type HealthReport, type HealthThresholds } from '../src/cloud/services/health.js';
import { beginSend, claimJob, completeJob, requestInboxSync, requestListingCreate } from '../src/cloud/services/jobs.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { ALPHA, openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
let t: TestCloud;
let server: CloudServer;
let otherStaff: StaffPrincipal;
let otherDealershipId: string;
let otherToken: string;
let adminToken: string;

type SessionState = 'LOGGED_IN' | 'LOGGED_OUT' | 'CHALLENGED' | 'WRONG_ACCOUNT';
type BrowserState = 'RUNNING' | 'STOPPED' | 'CRASHED';

interface Dealer {
  dealershipId: string;
  device: DevicePrincipal;
  accountId: string;
}

let dealerSeq = 0;

beforeAll(async () => {
  h = await openCrmHarness();
  t = h.t;
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
  const tenant = await createTenant(t.cloud, 'Health Other Tenant');
  otherDealershipId = (await createDealership(t.cloud, tenant.tenant_id, 'Health Other Motors')).dealership_id;
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'health-other@synthetic.test', role: 'tenant_admin', password: 'health-other-1' });
  otherStaff = principalForUser(user);
  otherToken = (await staffLogin(t.cloud, 'health-other@synthetic.test', 'health-other-1'))!.token;
});

afterAll(async () => {
  await server?.close();
  await h?.close();
});

async function beat(device: DevicePrincipal, accountId: string, opts: { session?: SessionState; browser?: BrowserState; uptime?: number | null } = {}) {
  const stats: Record<string, unknown> = { rss_mb: 120 };
  if (opts.uptime !== null) stats['uptime_s'] = opts.uptime ?? 1000;
  await recordHeartbeat(t.cloud, device, {
    agent_version: '0.9.0',
    protocol_version: PROTOCOL_VERSION,
    accounts: [{ account_id: accountId, session_state: opts.session ?? 'LOGGED_IN', browser: opts.browser ?? 'RUNNING' }],
    stats,
  });
}

/** A dealership with one box that just reported in and one signed-in account: nothing to report. */
async function healthyDealer(tenantId = t.tenantId): Promise<Dealer> {
  const dealershipId = (await createDealership(t.cloud, tenantId, `Health Motors ${++dealerSeq}`)).dealership_id;
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  await beat(device, account.account_id);
  return { dealershipId, device, accountId: account.account_id };
}

async function report(staff: StaffPrincipal = t.admin, thresholds?: Partial<HealthThresholds>): Promise<HealthReport> {
  return healthReport(t.cloud, staff, thresholds ? { thresholds } : {});
}

async function healthOf(dealershipId: string, thresholds?: Partial<HealthThresholds>): Promise<DealershipHealth> {
  const entry = (await report(t.admin, thresholds)).dealerships.find((d) => d.dealership_id === dealershipId);
  if (!entry) throw new Error('dealership missing from the report');
  return entry;
}

async function signal(dealershipId: string, code: string, thresholds?: Partial<HealthThresholds>) {
  return (await healthOf(dealershipId, thresholds)).signals.filter((s) => s.code === code);
}

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);

async function listingJob(d: Dealer): Promise<string> {
  const vehicle = await addTestVehicle(t, d.dealershipId);
  const result = await requestListingCreate(t.cloud, t.admin, { accountId: d.accountId, vehicleId: vehicle['vehicle_id'] as string });
  return result.job['job_id'] as string;
}

describe('a healthy dealership', () => {
  it('shows ok with no signals, and its last good times', async () => {
    const d = await healthyDealer();
    const entry = await healthOf(d.dealershipId);
    expect(entry.severity).toBe('ok');
    expect(entry.signals).toEqual([]);
    expect(entry.name).toMatch(/^Health Motors/);
    expect(entry).toHaveProperty('last.inbox_sync_at');
    expect(entry).toHaveProperty('last.inventory_run_at');
    expect(entry).toHaveProperty('last.listing_job_at');
    expect(entry).toHaveProperty('last.ghl_verification_at');
  });

  it('thresholds are named defaults', () => {
    expect(DEFAULT_HEALTH_THRESHOLDS.crashLoopRestarts).toBe(3);
    expect(DEFAULT_HEALTH_THRESHOLDS.restartWindowSeconds).toBe(3600);
    for (const value of Object.values(DEFAULT_HEALTH_THRESHOLDS)) expect(value).toBeGreaterThan(0);
  });
});

describe('device and worker signals', () => {
  it('DEVICE_OFFLINE: critical when the heartbeat is too old, gone after the next heartbeat', async () => {
    const d = await healthyDealer();
    await sql("UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE device_id = $1", [d.device.deviceId]);
    const [s] = await signal(d.dealershipId, 'DEVICE_OFFLINE');
    expect(s).toMatchObject({ severity: 'critical', device_id: d.device.deviceId, link: '/admin/devices' });
    expect(s!.reason).toMatch(/heartbeat/i);
    expect(s!.last_ok_at).not.toBeNull();
    // A larger threshold for this call only: not offline yet.
    expect(await signal(d.dealershipId, 'DEVICE_OFFLINE', { deviceOfflineSeconds: 7200 })).toEqual([]);
    await beat(d.device, d.accountId);
    expect(await signal(d.dealershipId, 'DEVICE_OFFLINE')).toEqual([]);
  });

  it('a revoked box is not reported offline', async () => {
    const d = await healthyDealer();
    await sql("UPDATE devices SET status = 'REVOKED', last_seen_at = now() - interval '1 day' WHERE device_id = $1", [d.device.deviceId]);
    expect(await signal(d.dealershipId, 'DEVICE_OFFLINE')).toEqual([]);
  });

  it('records WORKER_RESTARTED when uptime goes backwards; 3 in an hour is a critical crash loop that clears with time', async () => {
    const d = await healthyDealer();
    const restarts = async () =>
      Number((await t.cloud.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action = 'WORKER_RESTARTED' AND target = $1", [d.device.deviceId]))!['n']);
    await beat(d.device, d.accountId, { uptime: 2000 }); // going up: no restart
    expect(await restarts()).toBe(0);
    await beat(d.device, d.accountId, { uptime: 5 });
    expect(await restarts()).toBe(1);
    const audit = await t.cloud.db.one("SELECT tenant_id, actor_type, actor_id, data FROM audit_events WHERE action = 'WORKER_RESTARTED' AND target = $1", [d.device.deviceId]);
    expect(audit).toMatchObject({ tenant_id: t.tenantId, actor_type: 'device', actor_id: d.device.deviceId, data: { previous_uptime_s: 2000, uptime_s: 5 } });
    const [one] = await signal(d.dealershipId, 'WORKER_RESTARTED');
    expect(one).toMatchObject({ severity: 'warning', device_id: d.device.deviceId });
    expect(await signal(d.dealershipId, 'WORKER_CRASH_LOOP')).toEqual([]);

    await beat(d.device, d.accountId, { uptime: 60 });
    await beat(d.device, d.accountId, { uptime: 3 });
    await beat(d.device, d.accountId, { uptime: 40 });
    await beat(d.device, d.accountId, { uptime: 2 });
    expect(await restarts()).toBe(3);
    const [loop] = await signal(d.dealershipId, 'WORKER_CRASH_LOOP');
    expect(loop).toMatchObject({ severity: 'critical', device_id: d.device.deviceId });
    expect(loop!.reason).toMatch(/3/);
    expect(await signal(d.dealershipId, 'WORKER_RESTARTED')).toEqual([]);
    expect((await healthOf(d.dealershipId)).severity).toBe('critical');

    // An hour later the restarts are outside the window.
    await sql("UPDATE audit_events SET at = now() - interval '2 hours' WHERE action = 'WORKER_RESTARTED' AND target = $1", [d.device.deviceId]);
    expect(await signal(d.dealershipId, 'WORKER_CRASH_LOOP')).toEqual([]);
    expect(await signal(d.dealershipId, 'WORKER_RESTARTED')).toEqual([]);
    expect((await healthOf(d.dealershipId)).severity).toBe('ok');
  });

  it('a heartbeat without uptime (an older worker) records no restart', async () => {
    const d = await healthyDealer();
    await beat(d.device, d.accountId, { uptime: null });
    await beat(d.device, d.accountId, { uptime: 3 });
    await beat(d.device, d.accountId, { uptime: null });
    const n = await t.cloud.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action = 'WORKER_RESTARTED' AND target = $1", [d.device.deviceId]);
    expect(n!['n']).toBe(0);
  });

  it('BROWSER_CRASHED: critical while the heartbeat says CRASHED', async () => {
    const d = await healthyDealer();
    await beat(d.device, d.accountId, { browser: 'CRASHED' });
    const [s] = await signal(d.dealershipId, 'BROWSER_CRASHED');
    expect(s).toMatchObject({ severity: 'critical', device_id: d.device.deviceId, account_id: d.accountId });
    await beat(d.device, d.accountId, { browser: 'RUNNING' });
    expect(await signal(d.dealershipId, 'BROWSER_CRASHED')).toEqual([]);
  });
});

describe('account signals', () => {
  it.each([
    ['LOGGED_OUT', 'ACCOUNT_SIGNED_OUT'],
    ['WRONG_ACCOUNT', 'ACCOUNT_SIGNED_OUT'],
    ['CHALLENGED', 'ACCOUNT_CHALLENGED'],
  ] as const)('%s in the heartbeat gives a critical %s, gone when signed in again', async (state, code) => {
    const d = await healthyDealer();
    await beat(d.device, d.accountId, { session: state });
    const [s] = await signal(d.dealershipId, code);
    expect(s).toMatchObject({ severity: 'critical', account_id: d.accountId, device_id: d.device.deviceId, link: '/admin/accounts' });
    await beat(d.device, d.accountId, { session: 'LOGGED_IN' });
    expect(await signal(d.dealershipId, code)).toEqual([]);
  });

  it('ACCOUNT_NEEDS_ATTENTION: critical while the account is paused for its owner', async () => {
    const d = await healthyDealer();
    await sql("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'SESSION_LOGGED_OUT' WHERE account_id = $1", [d.accountId]);
    const [s] = await signal(d.dealershipId, 'ACCOUNT_NEEDS_ATTENTION');
    expect(s).toMatchObject({ severity: 'critical', account_id: d.accountId });
    await sql("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [d.accountId]);
    expect(await signal(d.dealershipId, 'ACCOUNT_NEEDS_ATTENTION')).toEqual([]);
  });

  it('a DISABLED account raises nothing', async () => {
    const d = await healthyDealer();
    await sql("UPDATE accounts SET status = 'DISABLED' WHERE account_id = $1", [d.accountId]);
    await beat(d.device, d.accountId, { session: 'LOGGED_OUT', browser: 'CRASHED' });
    expect((await healthOf(d.dealershipId)).signals.filter((s) => s.account_id === d.accountId)).toEqual([]);
  });

  it('SESSION_CHECK_OVERDUE: warning when no inbox sync or session check verified for too long', async () => {
    const d = await healthyDealer();
    // Never checked, but brand new: not overdue yet.
    expect(await signal(d.dealershipId, 'SESSION_CHECK_OVERDUE')).toEqual([]);
    await sql("UPDATE accounts SET created_at = now() - interval '3 days' WHERE account_id = $1", [d.accountId]);
    const [never] = await signal(d.dealershipId, 'SESSION_CHECK_OVERDUE');
    expect(never).toMatchObject({ severity: 'warning', account_id: d.accountId, last_ok_at: null });

    const job = await requestInboxSync(t.cloud, t.admin, d.accountId);
    await sql("UPDATE jobs SET state = 'VERIFIED', finished_at = now(), updated_at = now() WHERE job_id = $1", [job.job['job_id']]);
    expect(await signal(d.dealershipId, 'SESSION_CHECK_OVERDUE')).toEqual([]);
    expect((await healthOf(d.dealershipId)).last.inbox_sync_at).not.toBeNull();

    await sql("UPDATE jobs SET finished_at = now() - interval '2 days' WHERE job_id = $1", [job.job['job_id']]);
    const [old] = await signal(d.dealershipId, 'SESSION_CHECK_OVERDUE');
    expect(old).toMatchObject({ severity: 'warning', account_id: d.accountId, job_id: job.job['job_id'] });
    expect(old!.last_ok_at).not.toBeNull();
    expect(await signal(d.dealershipId, 'SESSION_CHECK_OVERDUE', { sessionCheckMaxAgeSeconds: 3 * 86400 })).toEqual([]);
  });
});

describe('inventory signals', () => {
  async function source(d: Dealer, status = 'ACTIVE'): Promise<string> {
    const sourceId = newId('src');
    await sql(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
         refresh_interval_minutes, last_success_at, status)
       VALUES ($1, $2, $3, 'website_structured', 'Health feed', $4, 'Recorded in the health test', $5, 360, now(), $6)`,
      [sourceId, t.tenantId, d.dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId, status],
    );
    return sourceId;
  }

  it('SOURCE_FAILED: critical while the source has an error, gone after a success', async () => {
    const d = await healthyDealer();
    const sourceId = await source(d);
    expect(await signal(d.dealershipId, 'SOURCE_FAILED')).toEqual([]);
    await sql("UPDATE inventory_sources SET last_error_code = 'FETCH_FAILED' WHERE source_id = $1", [sourceId]);
    const [s] = await signal(d.dealershipId, 'SOURCE_FAILED');
    expect(s).toMatchObject({ severity: 'critical', source_id: sourceId, link: `/admin/inventory/sources/${sourceId}` });
    expect(s!.reason).toContain('FETCH_FAILED');
    expect(await signal(d.dealershipId, 'SOURCE_STALE')).toEqual([]); // one signal per problem
    await sql('UPDATE inventory_sources SET last_error_code = NULL WHERE source_id = $1', [sourceId]);
    expect(await signal(d.dealershipId, 'SOURCE_FAILED')).toEqual([]);
  });

  it('SOURCE_FAILED also from a FAILED last run', async () => {
    const d = await healthyDealer();
    const sourceId = await source(d);
    const runId = newId('run');
    await sql(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, error_code, finished_at)
       VALUES ($1, $2, $3, $4, 'SCHEDULED', 'FAILED', false, 'HTTP_500', now())`,
      [runId, t.tenantId, d.dealershipId, sourceId],
    );
    const [s] = await signal(d.dealershipId, 'SOURCE_FAILED');
    expect(s).toMatchObject({ severity: 'critical', source_id: sourceId });
    await sql(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at, started_at)
       VALUES ($1, $2, $3, $4, 'SCHEDULED', 'SUCCEEDED', true, now() + interval '1 second', now() + interval '1 second')`,
      [newId('run'), t.tenantId, d.dealershipId, sourceId],
    );
    expect(await signal(d.dealershipId, 'SOURCE_FAILED')).toEqual([]);
    expect((await healthOf(d.dealershipId)).last.inventory_run_at).not.toBeNull();
  });

  it('SOURCE_STALE: warning when the last success is too old; paused sources are left alone', async () => {
    const d = await healthyDealer();
    const sourceId = await source(d);
    const paused = await source(d, 'PAUSED');
    await sql("UPDATE inventory_sources SET last_success_at = now() - interval '30 days' WHERE source_id IN ($1, $2)", [sourceId, paused]);
    const stale = await signal(d.dealershipId, 'SOURCE_STALE');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ severity: 'warning', source_id: sourceId });
    expect(stale[0]!.last_ok_at).not.toBeNull();
    await sql('UPDATE inventory_sources SET last_success_at = now() WHERE source_id = $1', [sourceId]);
    expect(await signal(d.dealershipId, 'SOURCE_STALE')).toEqual([]);
  });
});

describe('listing job signals', () => {
  it('LISTING_JOB_STUCK: warning for a job QUEUED too long, then CLAIMED too long; gone when it finishes', async () => {
    const d = await healthyDealer();
    const jobId = await listingJob(d);
    expect(await signal(d.dealershipId, 'LISTING_JOB_STUCK')).toEqual([]);
    await sql("UPDATE jobs SET created_at = now() - interval '3 hours' WHERE job_id = $1", [jobId]);
    const [queued] = await signal(d.dealershipId, 'LISTING_JOB_STUCK');
    expect(queued).toMatchObject({ severity: 'warning', job_id: jobId, link: `/admin/jobs/${jobId}` });
    expect(queued!.reason).toMatch(/waiting/i);
    expect(await signal(d.dealershipId, 'LISTING_JOB_STUCK', { listingQueuedMaxSeconds: 4 * 3600 })).toEqual([]);

    const envelope = (await claimJob(t.cloud, d.device))!;
    expect(envelope.job_id).toBe(jobId);
    expect(await signal(d.dealershipId, 'LISTING_JOB_STUCK')).toEqual([]);
    await sql("UPDATE jobs SET updated_at = now() - interval '1 hour' WHERE job_id = $1", [jobId]);
    const [claimed] = await signal(d.dealershipId, 'LISTING_JOB_STUCK');
    expect(claimed).toMatchObject({ severity: 'warning', job_id: jobId });
    expect(claimed!.reason).toMatch(/claimed/i);

    await beginSend(t.cloud, d.device, jobId, envelope.attempt_no);
    await completeJob(t.cloud, d.device, jobId, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: newId('ext') } });
    expect(await signal(d.dealershipId, 'LISTING_JOB_STUCK')).toEqual([]);
    expect((await healthOf(d.dealershipId)).last.listing_job_at).not.toBeNull();
  });

  it.each(['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING'])('LISTING_JOB_FAILED: warning for a failed %s, gone after the window', async (kind) => {
    const d = await healthyDealer();
    const jobId = await listingJob(d);
    await sql("UPDATE jobs SET kind = $2, state = 'FAILED', failure_reason = 'FORM_CHANGED', finished_at = now(), updated_at = now() WHERE job_id = $1", [jobId, kind]);
    const [s] = await signal(d.dealershipId, 'LISTING_JOB_FAILED');
    expect(s).toMatchObject({ severity: 'warning', job_id: jobId });
    expect(s!.reason).toContain('FORM_CHANGED');
    await sql("UPDATE jobs SET finished_at = now() - interval '3 days', updated_at = now() - interval '3 days' WHERE job_id = $1", [jobId]);
    expect(await signal(d.dealershipId, 'LISTING_JOB_FAILED')).toEqual([]);
  });

  it('JOB_UNKNOWN: a warning while Meta Lister checks what happened (D94); a card asks when it cannot tell', async () => {
    const d = await healthyDealer();
    const jobId = await listingJob(d);
    const envelope = (await claimJob(t.cloud, d.device))!;
    await beginSend(t.cloud, d.device, jobId, envelope.attempt_no);
    await completeJob(t.cloud, d.device, jobId, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    const [s] = await signal(d.dealershipId, 'JOB_UNKNOWN');
    expect(s).toMatchObject({ severity: 'warning', job_id: jobId, link: '/admin/exceptions' });
    expect(s!.reason).toContain('checking');
    expect(s!.operation_id).toBeTruthy();
    await sql("UPDATE jobs SET state = 'CANCELLED', finished_at = now() WHERE job_id = $1", [jobId]);
    expect(await signal(d.dealershipId, 'JOB_UNKNOWN')).toEqual([]);
  });
});

describe('pause signals', () => {
  it('DEALERSHIP_PAUSED: warning until resumed', async () => {
    const d = await healthyDealer();
    await pauseDealership(t.cloud, t.admin, d.dealershipId, 'Health test pause');
    const [s] = await signal(d.dealershipId, 'DEALERSHIP_PAUSED');
    expect(s).toMatchObject({ severity: 'warning', link: '/admin/dealerships' });
    expect(s!.since).not.toBeNull();
    await resumeDealership(t.cloud, t.admin, d.dealershipId, 'Health test resume');
    expect(await signal(d.dealershipId, 'DEALERSHIP_PAUSED')).toEqual([]);
  });

  it('PLATFORM_PAUSED: warning on every dealership until resumed', async () => {
    const d = await healthyDealer();
    await pausePlatform(t.cloud, t.admin, 'Health test platform pause');
    try {
      const [s] = await signal(d.dealershipId, 'PLATFORM_PAUSED');
      expect(s).toMatchObject({ severity: 'warning' });
      const other = (await report(otherStaff)).dealerships.find((x) => x.dealership_id === otherDealershipId)!;
      expect(other.signals.map((x) => x.code)).toContain('PLATFORM_PAUSED');
    } finally {
      await resumePlatform(t.cloud, t.admin, 'Health test platform resume');
    }
    expect(await signal(d.dealershipId, 'PLATFORM_PAUSED')).toEqual([]);
  });
});

describe('GHL signals', () => {
  let dealershipId: string;
  let tenantId: string;
  let linkId: string;
  let opId: string;
  const ghlCodes = async () => (await healthOf(dealershipId)).signals.filter((s) => s.code.startsWith('GHL_'));

  beforeAll(async () => {
    const dealer = await h.dealer('Health GHL Motors');
    dealershipId = dealer.dealershipId;
    tenantId = dealer.tenantId;
    linkId = (await h.link(dealer)).link_id;
    const lead = await h.lead(dealer);
    await h.sync(lead, { phoneE164: h.phone() });
    await h.drain(h.runner());
    const ops = await h.ops(linkId);
    expect(ops.length).toBeGreaterThan(0);
    opId = ops[0]!.ghl_op_id as string;
    await sql("UPDATE ghl_operations SET state = 'CONFIRMED', finished_at = coalesce(finished_at, now()), next_reconcile_at = NULL WHERE link_id = $1", [linkId]);
  });

  it('a working link raises nothing', async () => {
    expect(await ghlCodes()).toEqual([]);
  });

  it('GHL_AUTH: critical while the token is invalid, gone when it works again', async () => {
    await sql("UPDATE ghl_credentials SET last_auth_error = 'HTTP_401' WHERE link_id = $1 AND state <> 'REVOKED'", [linkId]);
    const [s] = (await ghlCodes()).filter((x) => x.code === 'GHL_AUTH');
    expect(s).toMatchObject({ severity: 'critical', link: `/admin/ghl/${dealershipId}` });
    await sql("UPDATE ghl_credentials SET last_auth_error = NULL WHERE link_id = $1 AND state <> 'REVOKED'", [linkId]);
    expect(await ghlCodes()).toEqual([]);
  });

  it.each([
    ['UNKNOWN', 'GHL_OPS_UNKNOWN', 'critical'],
    ['DIVERGED', 'GHL_OPS_DIVERGED', 'critical'],
    ['REJECTED', 'GHL_OPS_REJECTED', 'warning'],
  ] as const)('a ledger operation %s gives %s (%s), gone when settled', async (state, code, severity) => {
    await sql(`UPDATE ghl_operations SET state = $2, finished_at = CASE WHEN $2 = 'UNKNOWN' THEN NULL ELSE now() END WHERE ghl_op_id = $1`, [opId, state]);
    const [s] = (await ghlCodes()).filter((x) => x.code === code);
    expect(s).toMatchObject({ severity, operation_id: opId });
    await sql("UPDATE ghl_operations SET state = 'CONFIRMED', finished_at = now() WHERE ghl_op_id = $1", [opId]);
    expect(await ghlCodes()).toEqual([]);
  });

  it('GHL_BOOKING_FAILED and GHL_BOOKING_UNKNOWN: a booking that failed or has no known outcome', async () => {
    const appointmentId = newId('gap');
    await sql(
      `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref,
                                     ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state, failure_code,
                                     approved_by, approval_ref)
       VALUES ($1, $2, $3, $4, $5, 'sandbox', 'SYNTHETIC', $1, 'ctFakeSynthetic01', 'calAlphaSales', now() + interval '1 day',
               now() + interval '1 day 30 minutes', 'America/Chicago', $6, 'FAILED', 'VERIFY_MISMATCH', 'operator', 'synthetic')`,
      [appointmentId, tenantId, dealershipId, linkId, ALPHA, `req-${appointmentId}`],
    );
    const [failed] = (await ghlCodes()).filter((x) => x.code === 'GHL_BOOKING_FAILED');
    expect(failed).toMatchObject({ severity: 'warning' });
    expect(failed!.reason).toContain('VERIFY_MISMATCH');
    await sql("UPDATE ghl_appointments SET state = 'UNKNOWN' WHERE appointment_id = $1", [appointmentId]);
    const unknown = await ghlCodes();
    expect(unknown.map((x) => x.code)).toEqual(['GHL_BOOKING_UNKNOWN']);
    expect(unknown[0]!.severity).toBe('critical');
    await sql("UPDATE ghl_appointments SET state = 'CANCELLED' WHERE appointment_id = $1", [appointmentId]);
    expect(await ghlCodes()).toEqual([]);
  });

  it('GHL_VERIFY_FAILED: warning while the last connection check was not OK', async () => {
    const before = await t.cloud.db.one('SELECT last_verification FROM ghl_location_links WHERE link_id = $1', [linkId]);
    await sql(
      `UPDATE ghl_location_links SET last_verification = jsonb_build_object('target', 'connection', 'checked_at', now()::text, 'connection', 'CREDENTIAL_INVALID')
       WHERE link_id = $1`,
      [linkId],
    );
    const [s] = (await ghlCodes()).filter((x) => x.code === 'GHL_VERIFY_FAILED');
    expect(s).toMatchObject({ severity: 'warning' });
    expect(s!.reason).toContain('CREDENTIAL_INVALID');
    await sql(
      `UPDATE ghl_location_links SET last_verification = jsonb_build_object('target', 'connection', 'checked_at', now()::text, 'connection', 'OK'), verified_at = now()
       WHERE link_id = $1`,
      [linkId],
    );
    expect(await ghlCodes()).toEqual([]);
    expect((await healthOf(dealershipId)).last.ghl_verification_at).not.toBeNull();
    await sql('UPDATE ghl_location_links SET last_verification = $2::jsonb WHERE link_id = $1', [linkId, before?.['last_verification'] === null || before?.['last_verification'] === undefined ? null : JSON.stringify(before['last_verification'])]);
  });

  it('GHL_ATTENTION: one signal per open attention item, gone when resolved; an auth item is GHL_AUTH', async () => {
    const attentionId = newId('gat');
    await sql(
      `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, severity, open_key, summary)
       VALUES ($1, $2, $3, $4, 'GHL_CALENDAR_MISSING', 'critical', $5, 'The booking calendar is missing.')`,
      [attentionId, tenantId, dealershipId, linkId, `GHL_CALENDAR_MISSING:${linkId}`],
    );
    const [s] = (await ghlCodes()).filter((x) => x.code === 'GHL_ATTENTION');
    expect(s).toMatchObject({ severity: 'critical' });
    expect(s!.reason).toContain('GHL_CALENDAR_MISSING');
    await sql('UPDATE ghl_attention SET resolved_at = now() WHERE attention_id = $1', [attentionId]);
    expect(await ghlCodes()).toEqual([]);

    const authId = newId('gat');
    await sql(
      `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, severity, open_key, summary)
       VALUES ($1, $2, $3, $4, 'GHL_AUTH_REQUIRED', 'critical', $5, 'The token needs to be replaced.')`,
      [authId, tenantId, dealershipId, linkId, `GHL_AUTH_REQUIRED:${linkId}`],
    );
    expect((await ghlCodes()).map((x) => x.code)).toEqual(['GHL_AUTH']);
    await sql('UPDATE ghl_attention SET resolved_at = now() WHERE attention_id = $1', [authId]);
    expect(await ghlCodes()).toEqual([]);
  });
});

describe('tenant scope and order', () => {
  it("another tenant's dealership never appears; the platform admin sees both", async () => {
    const mine = await healthyDealer();
    await sql("UPDATE devices SET last_seen_at = now() - interval '1 day' WHERE device_id = $1", [mine.device.deviceId]);
    const theirs = await report(otherStaff);
    expect(theirs.dealerships.map((d) => d.dealership_id)).toEqual([otherDealershipId]);
    expect(theirs.dealerships.every((d) => d.tenant_id !== t.tenantId)).toBe(true);
    expect(JSON.stringify(theirs)).not.toContain(mine.dealershipId);
    expect(JSON.stringify(theirs)).not.toContain(mine.device.deviceId);
    // The platform admin's view proves the other dealership has something to leak.
    const all = await report(t.admin);
    const ids = all.dealerships.map((d) => d.dealership_id);
    expect(ids).toContain(mine.dealershipId);
    expect(ids).toContain(otherDealershipId);
    expect(all.dealerships.find((d) => d.dealership_id === mine.dealershipId)!.severity).toBe('critical');
  });

  it('lists the worst severity first', async () => {
    const rank = { critical: 0, warning: 1, ok: 2 } as const;
    const severities = (await report()).dealerships.map((d) => rank[d.severity]);
    expect(severities).toEqual([...severities].sort((a, b) => a - b));
    expect(severities[0]).toBe(0);
  });

  it('GET /v1/admin/health: staff only, scoped to the tenant', async () => {
    expect((await fetch(`${server.url}/v1/admin/health`)).status).toBe(401);
    const other = await fetch(`${server.url}/v1/admin/health`, { headers: { authorization: `Bearer ${otherToken}` } });
    expect(other.status).toBe(200);
    const body = (await other.json()) as HealthReport;
    expect(body.dealerships.map((d) => d.dealership_id)).toEqual([otherDealershipId]);
    const all = await fetch(`${server.url}/v1/admin/health`, { headers: { authorization: `Bearer ${adminToken}` } });
    const allBody = (await all.json()) as HealthReport;
    expect(allBody.dealerships.length).toBeGreaterThan(1);
    expect(allBody.thresholds.crashLoopRestarts).toBe(3);
  });
});
