// The Overview landing page and the sidebar navigation of the operator dashboard (task dsh-3-overview-navigation).
// SIMULATED: synthetic dealerships, boxes and testmarket accounts; the only server is the cloud on 127.0.0.1 port 0.
// Nothing talks to Facebook or GHL. Testmarket only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { activeNavHref, HOME_PATH, navEntries, renderPage } from '../src/cloud/dashboard/layout.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { requestListingCreate } from '../src/cloud/services/jobs.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

const PASSWORD = 'fixture-staff-password-1';
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';

let t: TestCloud;
let server: CloudServer;
let staffCounter = 0;
let adminA: CookieClient;
let operatorA: CookieClient;
let adminB: CookieClient;
let adminEmpty: CookieClient;
let platform: CookieClient;

/** TEST FIXTURE: a staff member with a labelled fixture password, signed in through the real login form (no next). */
async function signedIn(tenantId: string | null, role: StaffPrincipal['role']): Promise<CookieClient> {
  const email = `overview-page${++staffCounter}@dashboard.test`;
  await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
  const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf, next: '' });
  expect(res.status).toBe(303);
  expect(res.headers.get('location')).toBe('/admin/overview');
  return client;
}

async function page(client: CookieClient, urlPath: string) {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '', location: res.headers.get('location') };
}

/** The HTML of one Overview section (by its data-section name). */
function section(body: string, name: string): string {
  const start = body.indexOf(`data-section="${name}"`);
  expect(start, `section ${name}`).toBeGreaterThan(-1);
  const end = body.indexOf('</section>', start);
  return body.slice(start, end);
}

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });

  // Tenant A: one box (hostile name) that reports a synthetic release, two accounts (one browser running and busy,
  // one crashed and needing the salesperson), one live listing, one listing waiting, a new lead with a recent message,
  // a reply job only queued, a job with an unknown result. No GHL link.
  const dealership = (await createDealership(t.cloud, t.tenantId, 'Overview Motors'))['dealership_id'] as string;
  const paired = await pairTestDevice(t, dealership);
  const busy = await addTestAccount(t, paired.device);
  const crashed = await addTestAccount(t, paired.device);
  await sql(
    `UPDATE devices SET name = $2, last_seen_at = now(), last_heartbeat = $3::jsonb WHERE device_id = $1`,
    [
      paired.device.deviceId,
      `Box ${HOSTILE}`,
      JSON.stringify({
        release: { name: 'synthetic-release', version: '2026.11.22-synthetic' },
        accounts: [
          { account_id: busy['account_id'], browser: 'RUNNING' },
          { account_id: crashed['account_id'], browser: 'CRASHED' },
        ],
      }),
    ],
  );
  const jobs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const vehicle = await addTestVehicle(t, dealership);
    const accountId = (i === 1 ? crashed : busy)['account_id'];
    const made = await requestListingCreate(t.cloud, t.admin, { accountId, vehicleId: vehicle['vehicle_id'] });
    jobs.push(made.job['job_id'] as string);
  }
  // The crashed account's job has an unknown result (so it is not busy); then it needs the salesperson.
  await sql(`UPDATE accounts SET status = 'NEEDS_ATTENTION' WHERE account_id = $1`, [crashed['account_id']]);
  await sql(`UPDATE jobs SET state = 'CLAIMED' WHERE job_id = $1`, [jobs[0]]);
  await sql(`UPDATE jobs SET state = 'UNKNOWN' WHERE job_id = $1`, [jobs[1]]);
  // The third stays QUEUED but is a reply now: queued, never sent.
  await sql(`UPDATE jobs SET kind = 'SEND_REPLY' WHERE job_id = $1`, [jobs[2]]);
  await sql(`UPDATE listings SET status = 'LIVE' WHERE listing_id = (SELECT min(listing_id) FROM listings WHERE tenant_id = $1)`, [t.tenantId]);
  await sql(
    `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, buyer_handle, first_external_message_id, first_message_body, status)
     VALUES ('lead_overview_a', $1, $2, $3, 'thr_overview_a', 'Synthetic Buyer', 'msg_overview_a', 'Is it still available?', 'NEW')`,
    [t.tenantId, dealership, busy['account_id']],
  );
  await sql(
    `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body)
     VALUES ('msg_row_overview_a', $1, $2, $3, 'thr_overview_a', 'msg_overview_a', 'IN', 'Is it still available?')`,
    [t.tenantId, dealership, busy['account_id']],
  );

  // Tenant B: a box and a GHL link with one booked appointment. None of it may show to tenant A.
  const tenantB = (await createTenant(t.cloud, 'Overview Tenant B'))['tenant_id'] as string;
  const dealershipB = (await createDealership(t.cloud, tenantB, 'Bravo Hidden Motors'))['dealership_id'] as string;
  await sql(
    `INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, created_by)
     VALUES ('gll_overview_b', $1, $2, 'locSyntheticOverviewB', 'sandbox', $3)`,
    [tenantB, dealershipB, t.admin.userId],
  );
  await sql(
    `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref,
                                   ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state, approved_by, approval_ref,
                                   ghl_event_id, verified_at, match_basis)
     VALUES ('gap_overview_b', $1, $2, 'gll_overview_b', 'locSyntheticOverviewB', 'sandbox', 'SYNTHETIC', 'syn_overview_b',
             'ctc_1', 'cal_1', now() + interval '1 day', now() + interval '1 day 30 minutes', 'America/Chicago', 'req_overview_b', 'BOOKED', 'operator', 'usr_fixture',
             'evt_overview_b', now(), 'MARKER')`,
    [tenantB, dealershipB],
  );

  // Tenant C: nothing at all.
  const tenantC = (await createTenant(t.cloud, 'Overview Tenant C'))['tenant_id'] as string;

  adminA = await signedIn(t.tenantId, 'tenant_admin');
  operatorA = await signedIn(t.tenantId, 'operator');
  adminB = await signedIn(tenantB, 'tenant_admin');
  adminEmpty = await signedIn(tenantC, 'tenant_admin');
  platform = await signedIn(null, 'platform_admin');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('Overview page', () => {
  let motors: string;
  const one = (id: string) => `/admin/overview?dealership=${id}`;
  /** The opening tag of a status row and its value. */
  const statusRow = (body: string, name: string): string => new RegExp(`<a class="row"[^>]*data-status="${name}"[^]*?</a>`).exec(body)?.[0] ?? '';

  beforeAll(async () => {
    motors = String((await sql(`SELECT dealership_id FROM dealerships WHERE name = 'Overview Motors'`))[0]!['dealership_id']);
  });

  it('is where /admin, sign-in and an already signed-in visit to the login page lead; /admin/jobs still works', async () => {
    expect(HOME_PATH).toBe('/admin/overview');
    expect((await page(adminA, '/admin')).location).toBe('/admin/overview');
    expect((await adminA.text('/admin/login')).location).toBe('/admin/overview');
    expect((await page(adminA, '/admin/jobs')).status).toBe(200);
  });

  it('lists the dealerships with one status each when there are several, read only and under the strict policy', async () => {
    const res = await page(adminA, '/admin/overview');
    expect(res.status).toBe(200);
    expect(res.csp).toContain("default-src 'none'");
    expect(res.body).not.toMatch(/<script/i);
    expect(res.body).not.toMatch(/<[^>]*\son\w+=/i);
    const list = section(res.body, 'dealerships');
    expect(list).toContain(`href="${one(motors)}"`);
    expect(list).toContain('Overview Motors');
    expect(list).toContain('data-testid="headline"');
    expect(res.body).toContain('data-testid="platform-status"');
    // Read only: the only form is the sign-out button.
    expect(res.body.match(/<form/g)?.length ?? 0).toBe(1);
  });

  it('shows one dealership: a headline, what needs a person with its button, and the six parts', async () => {
    const res = await page(adminA, one(motors));
    expect(res.status).toBe(200);
    expect(res.body).not.toMatch(/<script/i);
    expect(res.body).not.toContain(HOSTILE);
    expect(res.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;'); // the box name, in the versions small print
    expect(res.body).toContain('data-testid="dealership-name">Overview Motors<');
    expect(res.body).toMatch(/class="pill (warn|bad)" data-testid="headline"><i class="dot (warn|bad)"><\/i>\d+ things? needs? you</);
    // The box is online and there is no website yet, so the next setup step is the website.
    const needs = section(res.body, 'needs');
    expect(needs).toContain('data-need="SETUP"');
    expect(needs).toContain(`href="/admin/dealerships/${motors}/setup?open=inventory#step-inventory"`);
    expect(needs).toContain('Continue setup');
    for (const name of ['box', 'inventory', 'accounts', 'posting', 'replies', 'appointments']) expect(statusRow(res.body, name), name).not.toBe('');
    expect(statusRow(res.body, 'box')).toContain('data-tone="good"');
    expect(statusRow(res.body, 'box')).toContain('Online');
    expect(statusRow(res.body, 'inventory')).toContain('3 cars · no website connected');
    expect(statusRow(res.body, 'accounts')).toContain('1 of 2 signed in');
    expect(statusRow(res.body, 'accounts')).toContain('data-tone="warn"');
    expect(statusRow(res.body, 'posting')).toContain('Not started');
    expect(statusRow(res.body, 'replies')).toContain('Off');
    expect(statusRow(res.body, 'appointments')).toContain('Not connected yet');
    expect(res.body).not.toMatch(/box\(es\)|\(s\)/);
    expect(res.body.match(/<form/g)?.length ?? 0).toBe(1);
  });

  it('counts only finished work: a queued reply or listing is not counted as posted or sent', async () => {
    const res = await page(adminA, one(motors));
    const today = section(res.body, 'today');
    expect(today).toContain('data-stat="posted"><b>0</b>');
    expect(today).toContain('data-stat="messages"><b>1</b><span>new message</span>');
    expect(today).toContain('data-stat="booked"><b>0</b>');
    const activity = section(res.body, 'activity');
    expect(activity).toContain('New buyer message on');
    expect(activity).not.toContain('Sent a reply');
    expect(activity).not.toContain('Posted a car');
  });

  it('shows the cloud version and the release each box reported, in small print', async () => {
    const res = await page(adminA, one(motors));
    expect(res.body).toMatch(/data-testid="versions">Versions: Cloud \d+\.\d+[^<]*2026\.11\.22-synthetic/);
  });

  it('says so when the box goes offline, with what to do', async () => {
    await sql(`UPDATE devices SET last_seen_at = now() - interval '3 hours' WHERE dealership_id = $1`, [motors]);
    try {
      const res = await page(adminA, one(motors));
      expect(statusRow(res.body, 'box')).toContain('data-tone="bad"');
      expect(statusRow(res.body, 'box')).toContain('Offline · last seen 3 hours ago');
      expect(section(res.body, 'needs')).toContain('data-need="BOX_OFFLINE"');
      expect(res.body).toContain('class="pill bad" data-testid="headline"');
    } finally {
      await sql(`UPDATE devices SET last_seen_at = now() WHERE dealership_id = $1`, [motors]);
    }
  });

  it("never shows another tenant's data", async () => {
    const a = (await page(adminA, '/admin/overview')).body;
    expect(a).not.toContain('Bravo Hidden Motors');
    // Tenant B has one dealership, so its Overview opens on it directly.
    const b = (await page(adminB, '/admin/overview')).body;
    expect(b).toContain('data-testid="dealership-name">Bravo Hidden Motors<');
    expect(b).not.toContain('Overview Motors');
    expect(b).not.toContain('2026.11.22-synthetic');
    expect(statusRow(b, 'appointments')).toMatch(/Connected|Paused/);
    expect(statusRow(b, 'appointments')).not.toContain('Not connected yet');
    expect(section(b, 'today')).toContain('data-stat="booked"><b>1</b>');
    expect((await page(adminB, one(motors))).status).toBe(404);
  });

  it('gives an empty tenant an honest empty state, never "all fine"', async () => {
    const res = await page(adminEmpty, '/admin/overview');
    expect(res.status).toBe(200);
    expect(section(res.body, 'empty')).toContain('No dealership yet');
    expect(res.body).not.toContain('data-testid="headline"');
    expect(res.body).not.toMatch(/all fine|everything is fine|all good|All working/i);
  });

  it('shows an operator the same tenant overview without admin-only links', async () => {
    const op = await page(operatorA, one(motors));
    expect(op.status).toBe(200);
    expect(statusRow(op.body, 'accounts')).toContain('1 of 2 signed in');
    expect(op.body).not.toContain('href="/admin/staff"');
    expect((await page(operatorA, '/admin/overview')).body).not.toContain('Add a dealership');
    const admin = (await page(adminA, '/admin/overview')).body;
    expect(admin).toContain('href="/admin/staff"');
    expect(admin).toContain('Add a dealership');
  });

  it('shows the Dreidas admin every tenant', async () => {
    const res = await page(platform, '/admin/overview');
    const list = section(res.body, 'dealerships');
    expect(list).toContain('Overview Motors');
    expect(list).toContain('Bravo Hidden Motors');
    expect((await page(platform, one(motors))).status).toBe(200);
  });
});

describe('Sidebar navigation', () => {
  const admin: StaffPrincipal = { kind: 'staff', userId: 'usr_x', tenantId: 'ten_x', role: 'tenant_admin' };
  const operator: StaffPrincipal = { kind: 'staff', userId: 'usr_y', tenantId: 'ten_x', role: 'operator' };

  it('lists the five everyday pages in order, then everything else under Advanced', () => {
    const { primary, secondary } = navEntries(admin);
    expect(primary.map((e) => e.label)).toEqual(['Overview', 'Setup', 'Replies', 'Cars and listings', 'Problems']);
    expect(primary.find((e) => e.label === 'Setup')!.href).toBe('/admin/dealerships');
    expect(primary.find((e) => e.label === 'Problems')!.href).toBe('/admin/exceptions');
    const labels = secondary.map((e) => e.label);
    for (const label of ['Accounts', 'Browsers', 'Leads', 'Appointments', 'System health', 'Alerts', 'Devices', 'Vehicles', 'Inventory', 'Inventory sources', 'Data issues', 'Listing policy', 'Jobs', 'Listing plans', 'Staff', 'Password']) {
      expect(labels).toContain(label);
    }
    expect(navEntries(operator).secondary.map((e) => e.label)).not.toContain('Staff');
    // Advanced is closed on an everyday page and open on one of its own pages.
    expect(renderPage({ title: 'Overview', staff: admin, csrf: 'c', body: '', path: '/admin/overview' })).toContain('<details class="adv"><summary>Advanced</summary>');
    expect(renderPage({ title: 'Jobs', staff: admin, csrf: 'c', body: '', path: '/admin/jobs' })).toContain('<details class="adv" open><summary>Advanced</summary>');
  });

  it('every nav href answers with a page for an admin (no 404, no redirect away)', async () => {
    const { primary, secondary } = navEntries(admin);
    const hrefs = [...new Set([...primary, ...secondary].map((e) => e.href))];
    expect(hrefs.length).toBeGreaterThan(15);
    for (const href of hrefs) {
      const res = await page(adminA, href);
      expect(res.status, href).toBe(200);
    }
    // The rendered page carries exactly these hrefs in its sidebar.
    const body = (await page(adminA, '/admin/overview')).body;
    for (const href of hrefs) expect(body).toContain(`href="${href}"`);
  });

  it('every nav href an operator is shown answers for an operator', async () => {
    const { primary, secondary } = navEntries(operator);
    for (const href of new Set([...primary, ...secondary].map((e) => e.href))) {
      expect((await page(operatorA, href)).status, href).toBe(200);
    }
  });

  it('existing deep links still answer', async () => {
    for (const href of ['/admin/jobs', '/admin/jobs?state=UNKNOWN', '/admin/inventory?filter=new', '/admin/vehicles/new', '/admin/inventory/sources/new', '/admin/2fa']) {
      expect((await page(adminA, href)).status, href).toBe(200);
    }
  });

  it('nav labels agree with the page titles (Listing plans, Inventory sources)', async () => {
    const plans = await page(adminA, '/admin/plans');
    expect(plans.body).toContain('<h1>Listing plans</h1>');
    expect(plans.body).toContain('>Listing plans</a>');
    const sources = await page(adminA, '/admin/inventory/sources');
    expect(sources.body).toContain('<h1>Inventory sources</h1>');
    expect(sources.body).toContain('>Inventory sources</a>');
    expect(plans.body).not.toMatch(/>Plans<\/a>|>Sources<\/a>/);
  });

  it('marks the current page, picking the longest matching entry', () => {
    expect(activeNavHref('/admin/inventory')).toBe('/admin/inventory');
    expect(activeNavHref('/admin/inventory/sources/src_1')).toBe('/admin/inventory/sources');
    expect(activeNavHref('/admin/jobs/job_1')).toBe('/admin/jobs');
    expect(activeNavHref('/admin/jobsx')).toBe('');
    expect(activeNavHref('')).toBe('');
    const html = renderPage({ title: 'Job', staff: operator, csrf: 'c', body: '', path: '/admin/jobs/job_1' });
    expect(html).toContain('<a href="/admin/jobs" aria-current="page">Jobs</a>');
    // Without a path the entry whose label is the page title is marked (the Browsers page renders that way).
    expect(renderPage({ title: 'Browsers', staff: operator, csrf: 'c', body: '' })).toContain('<a href="/admin/browsers" aria-current="page">Browsers</a>');
  });

  it('collapses to a menu toggle on narrow screens without any script', () => {
    const html = renderPage({ title: 'Overview', staff: admin, csrf: 'c', body: '', path: '/admin/overview' });
    expect(html).toContain('<input type="checkbox" id="nav-toggle"');
    expect(html).toContain('<label for="nav-toggle"');
    expect(html).toContain('@media (max-width:');
    expect(html).toContain('#7851A9');
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('name="viewport" content="width=device-width');
  });
});
