// The System health page and the dealership column on the exceptions page (task obs-1-health-rollup), and its Cloud
// readiness section for the Dreidas admin (#453). SIMULATED: synthetic dealerships and testmarket accounts, a backup
// status file in a temp folder; the only server is the cloud on 127.0.0.1 port 0. Nothing talks to Facebook, GHL or
// cloudhost.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { HEALTH_SEVERITY_WORDS, HEALTH_SIGNAL_WORDS } from '../src/cloud/dashboard/words.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { requestListingCreate } from '../src/cloud/services/jobs.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

const PASSWORD = 'fixture-staff-password-1';
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';
/** #453: backup.sh's detail is shown to the Dreidas admin; it must come out escaped. */
const BACKUP_DETAIL = 'copy differs from SHA256SUMS <b onmouseover=alert(3)>';
const BACKUP_DETAIL_ESCAPED = 'copy differs from SHA256SUMS &lt;b onmouseover=alert(3)&gt;';

let t: TestCloud;
let server: CloudServer;
let staffCounter = 0;
let statusDir = '';
const w = {
  brokenDealership: '',
  brokenDevice: '',
  waitingJob: '',
  calmDealership: '',
  otherDealership: '',
  failedJob: '',
  disabledAccount: '',
};
let ownerA: CookieClient;
let ownerB: CookieClient;
let root: CookieClient;

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** TEST FIXTURE: a staff member with a labelled fixture password, signed in through the real login form. */
async function signedIn(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' = 'tenant_admin'): Promise<CookieClient> {
  const email = `health-page${++staffCounter}@dashboard.test`;
  await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return client;
}

async function page(client: CookieClient, urlPath: string) {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '' };
}

async function beat(device: DevicePrincipal, accountId: string): Promise<void> {
  await recordHeartbeat(t.cloud, device, {
    agent_version: '0.9.0',
    protocol_version: PROTOCOL_VERSION,
    accounts: [{ account_id: accountId, session_state: 'LOGGED_IN', browser: 'RUNNING' }],
    stats: { rss_mb: 120, uptime_s: 1000 },
  });
}

/** The table row (<tr>…</tr>) that contains the text. */
function rowWith(body: string, text: string): string {
  const at = body.indexOf(text);
  if (at < 0) throw new Error(`not on the page: ${text}`);
  const start = body.lastIndexOf('<tr>', at);
  const end = body.indexOf('</tr>', at);
  return body.slice(start, end);
}

beforeAll(async () => {
  t = await openTestCloud();
  // #453: the readiness report reads backup.sh's status file; here the last backup failed its check.
  statusDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-health-page-'));
  const statusFile = path.join(statusDir, 'backup.json');
  writeFileSync(
    statusFile,
    JSON.stringify({ result: 'failed', backup: 'backups/20261212-060000', started_at: new Date(Date.now() - 3_700_000).toISOString(), finished_at: new Date(Date.now() - 3_600_000).toISOString(), detail: BACKUP_DETAIL }),
  );
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, readiness: { backupStatusFile: statusFile } });
  const tenantB = (await createTenant(t.cloud, 'Health Page Tenant B'))['tenant_id'] as string;

  // A dealership whose box never sent a heartbeat (critical), with a hostile name.
  w.brokenDealership = (await createDealership(t.cloud, t.tenantId, `Northgate ${HOSTILE}`))['dealership_id'] as string;
  const broken = await pairTestDevice(t, w.brokenDealership);
  w.brokenDevice = broken.device.deviceId;
  const brokenAccount = await addTestAccount(t, broken.device);
  await t.cloud.db.query(`UPDATE devices SET paired_at = now() - interval '1 hour' WHERE device_id = $1`, [broken.device.deviceId]);
  // A stopped listing job and a turned-off account, for the exceptions page's dealership column.
  const vehicle = await addTestVehicle(t, w.brokenDealership);
  const created = await requestListingCreate(t.cloud, t.admin, { accountId: brokenAccount['account_id'], vehicleId: vehicle['vehicle_id'] });
  w.failedJob = created.job['job_id'] as string;
  await t.cloud.db.query(`UPDATE jobs SET state = 'FAILED', failure_reason = 'FORM_CHANGED', finished_at = now() WHERE job_id = $1`, [w.failedJob]);
  const second = await addTestAccount(t, broken.device);
  w.disabledAccount = second['account_id'] as string;
  await t.cloud.db.query(`UPDATE accounts SET status = 'DISABLED', status_reason = 'DISABLED_BY_STAFF' WHERE account_id = $1`, [w.disabledAccount]);
  // A listing job waiting for more than a day: the readiness report's job queue is not moving (#453).
  const waiting = await requestListingCreate(t.cloud, t.admin, { accountId: brokenAccount['account_id'], vehicleId: (await addTestVehicle(t, w.brokenDealership))['vehicle_id'] });
  w.waitingJob = waiting.job['job_id'] as string;
  await t.cloud.db.query(`UPDATE jobs SET created_at = now() - interval '25 hours' WHERE job_id = $1`, [w.waitingJob]);

  // A healthy dealership: box online, account signed in.
  w.calmDealership = (await createDealership(t.cloud, t.tenantId, 'Calm Motors'))['dealership_id'] as string;
  const calm = await pairTestDevice(t, w.calmDealership);
  const calmAccount = await addTestAccount(t, calm.device);
  await beat(calm.device, calmAccount['account_id'] as string);

  // Another tenant's dealership with an offline box: never on tenant A's page.
  w.otherDealership = (await createDealership(t.cloud, tenantB, 'Bravo Hidden Motors'))['dealership_id'] as string;
  const other = await pairTestDevice(t, w.otherDealership);
  await t.cloud.db.query(`UPDATE devices SET paired_at = now() - interval '1 hour' WHERE device_id = $1`, [other.device.deviceId]);

  ownerA = await signedIn(t.tenantId);
  ownerB = await signedIn(tenantB);
  root = await signedIn(null, 'platform_admin');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
  if (statusDir) rmSync(statusDir, { recursive: true, force: true });
});

describe('System health page', () => {
  // dsh-3: the sidebar puts System health right under Issues (it used to be the first header link).
  it('is one of the Advanced pages, marked when it is the current one', async () => {
    const res = await page(ownerA, '/admin/health');
    expect(res.body).toMatch(/<details class="adv" open><summary>Advanced<\/summary>[^]*<a href="\/admin\/health" aria-current="page">System health<\/a>/);
  });

  it('shows one row per dealership of the tenant, worst first, with signals, last good work and links', async () => {
    const res = await page(ownerA, '/admin/health');
    expect(res.status).toBe(200);
    const body = res.body;
    const broken = rowWith(body, w.brokenDealership);
    expect(broken).toContain(HEALTH_SEVERITY_WORDS['critical']!);
    expect(broken).toContain(HEALTH_SIGNAL_WORDS['DEVICE_OFFLINE']!);
    expect(broken).toContain(HEALTH_SIGNAL_WORDS['LISTING_JOB_FAILED']!);
    expect(broken).toContain('href="/admin/devices"');
    expect(broken).toContain(`href="/admin/jobs/${w.failedJob}"`);
    for (const label of ['Inbox sync:', 'Inventory run:', 'Listing job:', 'GHL check:']) expect(broken).toContain(label);
    for (const href of ['/admin/accounts', '/admin/inventory/sources', '/admin/exceptions', `/admin/ghl/${w.brokenDealership}`]) expect(broken).toContain(`href="${href}"`);

    const calm = rowWith(body, w.calmDealership);
    expect(calm).toContain(HEALTH_SEVERITY_WORDS['ok']!);
    expect(calm).toContain('Nothing needs attention.');
    expect(body.indexOf(w.brokenDealership)).toBeLessThan(body.indexOf(w.calmDealership));
  });

  it('never shows another tenant’s dealership, and the other tenant sees only its own', async () => {
    const a = await page(ownerA, '/admin/health');
    expect(a.body).not.toContain(w.otherDealership);
    expect(a.body).not.toContain('Bravo Hidden Motors');
    const b = await page(ownerB, '/admin/health');
    expect(b.body).toContain('Bravo Hidden Motors');
    for (const id of [w.brokenDealership, w.calmDealership]) expect(b.body).not.toContain(id);
    expect(b.body).not.toContain('Northgate');
    expect(b.body).not.toContain('Calm Motors');
  });

  it('shows every tenant to the Dreidas admin', async () => {
    const res = await page(root, '/admin/health');
    for (const id of [w.brokenDealership, w.calmDealership, w.otherDealership]) expect(res.body).toContain(id);
  });

  it('is safe to render: strict CSP, no script, escaped names, 390px-friendly', async () => {
    const res = await page(ownerA, '/admin/health');
    expect(res.csp).toContain("default-src 'none'");
    expect(res.body).not.toMatch(/<script/i);
    expect(res.body).not.toMatch(/<[^>]*\son\w+=/i);
    expect(res.body).toContain(ESCAPED);
    expect(res.body).not.toContain(HOSTILE);
    expect(res.body).toContain('name="viewport" content="width=device-width');
    expect(res.body.toLowerCase()).toContain('testmarket');
    const tables = res.body.match(/<table/g)?.length ?? 0;
    expect(tables).toBeGreaterThan(0);
    expect(res.body.match(/<div class="scroll"><table/g)?.length ?? 0).toBe(tables);
    // Read only: the only form is the sign-out button in the header.
    expect(res.body.match(/<form/g)?.length ?? 0).toBe(1);
  });

  it('sends a visitor without a session to the sign-in page', async () => {
    const res = await new CookieClient(server.url).request('/admin/health', { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/admin/login?next=%2Fadmin%2Fhealth');
  });
});

describe('Cloud readiness section (#453)', () => {
  const parts = ['database', 'boxes', 'job_queue', 'listing_planner', 'inventory_scheduler', 'backup'];

  it('shows the Dreidas admin every check of the cloud, with its status in plain words and the page that shows more', async () => {
    const res = await page(root, '/admin/health');
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body).toContain('<h2 id="cloud-readiness">Cloud readiness</h2>');
    // The whole cloud needs a look: a box never called in, a job waits for a day, the last backup failed its check.
    expect(body).toMatch(/id="cloud-readiness"[^]*Needs a look[^]*<table/);
    for (const part of parts) expect(body).toContain(`data-readiness-check="${part}"`);

    expect(rowWith(body, 'data-readiness-check="database"')).toContain('Working');

    const boxes = rowWith(body, 'data-readiness-check="boxes"');
    expect(boxes).toContain('Needs a look');
    expect(boxes).toContain(w.brokenDevice);
    expect(boxes).toContain('never');
    expect(boxes).toContain('href="/admin/devices"');

    // Job kinds and states in the dashboard's words, not their codes.
    const jobs = rowWith(body, 'data-readiness-check="job_queue"');
    expect(jobs).toContain('Needs a look');
    expect(jobs).toContain('Create listing');
    expect(jobs).toContain('Waiting');
    expect(jobs).not.toContain('CREATE_LISTING');
    expect(jobs).not.toContain('QUEUED');
    expect(jobs).toContain('href="/admin/jobs"');

    // This test cloud runs neither loop: they are not part of it, which is not a problem.
    for (const loop of ['listing_planner', 'inventory_scheduler']) {
      const row = rowWith(body, `data-readiness-check="${loop}"`);
      expect(row).toContain('Not used on this cloud');
      expect(row).not.toContain('Needs a look');
    }

    const backup = rowWith(body, 'data-readiness-check="backup"');
    expect(backup).toContain('Needs a look');
    expect(backup).toContain(BACKUP_DETAIL_ESCAPED);
    expect(body).not.toContain(BACKUP_DETAIL);
  });

  it('is read only and safe to render for the Dreidas admin', async () => {
    const res = await page(root, '/admin/health');
    expect(res.body).not.toMatch(/<script/i);
    expect(res.body).not.toMatch(/<[^>]*\son\w+=/i);
    expect(res.body).not.toContain(HOSTILE);
    const tables = res.body.match(/<table/g)?.length ?? 0;
    expect(res.body.match(/<div class="scroll"><table/g)?.length ?? 0).toBe(tables);
    expect(res.body.match(/<form/g)?.length ?? 0).toBe(1);
    // No command to type: the page says what is wrong in words.
    expect(res.body).not.toContain('CLOUD_BACKUP_STATUS_FILE');
    expect(res.body).not.toMatch(/journalctl|docker |sudo /);
  });

  it('is not shown to dealership-group staff', async () => {
    for (const client of [ownerA, ownerB]) {
      const res = await page(client, '/admin/health');
      expect(res.status).toBe(200);
      expect(res.body).not.toContain('Cloud readiness');
      expect(res.body).not.toContain('data-readiness-check');
      expect(res.body).not.toContain('SHA256SUMS');
    }
  });
});

describe('exceptions page: dealership names', () => {
  it('names the dealership on job and account rows', async () => {
    const res = await page(ownerA, '/admin/exceptions');
    expect(res.status).toBe(200);
    const job = rowWith(res.body, `href="/admin/jobs/${w.failedJob}"`);
    expect(job).toContain(`Northgate ${ESCAPED}`);
    const account = rowWith(res.body, w.disabledAccount);
    expect(account).toContain(`Northgate ${ESCAPED}`);
    expect(res.body).not.toContain(HOSTILE);
    expect(res.body).toContain('<th>Dealership</th>');
  });
});
