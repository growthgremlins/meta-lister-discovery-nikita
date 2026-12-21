// Reply latency figures (#471, owner decision 2026-12-12 §6): per account and per day, the median and the 90th
// percentile of detection -> draft, awaiting approval, approval -> dispatch and dispatch -> confirmed, from the
// timestamps the cloud already keeps (no new table). SIMULATED: fixture rows with set timestamps in PGlite; the only
// server is the cloud on 127.0.0.1 port 0. Nothing talks to Facebook or a model.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import {
  approvalWaitToday,
  LATENCY_STAGES,
  parseLatencyDays,
  percentile,
  replyLatencies,
  salespersonKey,
  summarizeSeconds,
  waitWords,
} from '../src/cloud/services/reply-latency.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

// Noon in Chicago (the fixture dealership's time zone): every stage below ends the same local day. Long past, so the rows
// the page tests add for the real today never mix in.
const NOW = new Date('2025-06-10T17:00:00.000Z');
const DAY = '2025-06-10';
const PASSWORD = 'fixture-staff-password-1';
const min = (n: number) => n * 60_000;

let t: TestCloud;
let server: CloudServer;
let tenantB = '';
let staffA: StaffPrincipal;
let adminToken = '';
let tenantToken = '';
let seq = 0;

interface Seller {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  deviceId: string;
  listingId: string;
}
let a1: Seller;
let a2: Seller;
let b1: Seller;

async function seller(dealershipId: string, name?: string): Promise<Seller> {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  if (name) await t.cloud.db.query('UPDATE accounts SET display_name = $2 WHERE account_id = $1', [account['account_id'], name]);
  const vehicle = await addTestVehicle(t, dealershipId);
  const listingId = newId('lst');
  await t.cloud.db.query(`INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status) VALUES ($1, $2, $3, $4, $5, 'LIVE')`, [
    listingId, device.tenantId, dealershipId, account['account_id'], vehicle['vehicle_id'],
  ]);
  return { tenantId: device.tenantId, dealershipId, accountId: account['account_id'], deviceId: device.deviceId, listingId };
}

/**
 * One reply: the buyer message seen at `seen`, the draft row after `draft` ms, decided after `wait` ms, claimed by the box
 * after `dispatch` ms and confirmed after `confirm` ms (each optional: the reply stopped there).
 */
async function reply(s: Seller, o: { seen: Date; draft: number; wait?: number; state?: string; dispatch?: number; confirm?: number; jobState?: string; linked?: boolean; kind?: string }) {
  const db = t.cloud.db;
  const n = ++seq;
  const thread = `th${n}`;
  const msg = `m${n}`;
  const leadId = newId('lead');
  await db.query(
    `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, listing_id, buyer_handle, first_external_message_id, first_message_body, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'Fixture Buyer', $7, 'hello', 'NEW')`,
    [leadId, s.tenantId, s.dealershipId, s.accountId, thread, o.linked === false ? null : s.listingId, msg],
  );
  await db.query(
    `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, observed_at) VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'hello', $7)`,
    [newId('msg'), s.tenantId, s.dealershipId, s.accountId, thread, msg, o.seen],
  );
  const created = new Date(o.seen.getTime() + o.draft);
  const decided = o.wait === undefined ? null : new Date(created.getTime() + o.wait);
  const state = o.state ?? (decided ? 'SENT' : 'PENDING');
  let jobId: string | null = null;
  if (state === 'SENT' && decided) {
    const operationId = newId('op');
    jobId = newId('job');
    const claimed = o.dispatch === undefined ? null : new Date(decided.getTime() + o.dispatch);
    const finished = claimed && o.confirm !== undefined ? new Date(claimed.getTime() + o.confirm) : null;
    await db.query(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
       VALUES ($1, $2, $3, $4, 'SEND_REPLY', $5, $6, '{}'::jsonb, $7, 'PENDING')`,
      [operationId, s.tenantId, s.dealershipId, s.accountId, `send_reply:${n}`, `thread:${thread}`, 'e'.repeat(64)],
    );
    await db.query(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state, created_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'SEND_REPLY', $7, true, '{}'::jsonb, $8, $9, $10, $11)`,
      [jobId, s.tenantId, s.dealershipId, s.deviceId, s.accountId, operationId, `thread:${thread}`, 'e'.repeat(64), o.jobState ?? (finished ? 'VERIFIED' : claimed ? 'SENDING' : 'QUEUED'), decided, finished],
    );
    if (claimed) {
      // The box's first claim, and a later claim of a retry: the first one counts.
      for (const [i, at] of [claimed, new Date(claimed.getTime() + min(30))].entries()) {
        await db.query(
          `INSERT INTO audit_events (audit_id, tenant_id, actor_type, actor_id, action, target, data, at) VALUES ($1, $2, 'device', $3, 'JOB_CLAIMED', $4, $5::jsonb, $6)`,
          [newId('aud'), s.tenantId, s.deviceId, jobId, JSON.stringify({ attempt_no: i + 1 }), at],
        );
      }
    }
  }
  let saleId: string | null = null;
  if (o.kind === 'SOLD_FOLLOW_UP') {
    saleId = newId('sale');
    await db.query(
      `INSERT INTO vehicle_sales (sale_id, tenant_id, dealership_id, vehicle_id, listing_id, account_id, buyer_name, recorded_by, sold_at)
       SELECT $1, tenant_id, dealership_id, vehicle_id, listing_id, account_id, 'Fixture Buyer Of Record', 'fixture', $3 FROM listings WHERE listing_id = $2`,
      [saleId, s.listingId, o.seen],
    );
  }
  await db.query(
    `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, job_id, decided_at, created_at, updated_at, kind, sale_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [newId('rdr'), s.tenantId, s.dealershipId, s.accountId, leadId, thread, msg, state, jobId, decided, created, decided ?? created, o.kind ?? 'REPLY', saleId],
  );
}

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  tenantB = (await createTenant(t.cloud, 'Latency Tenant B'))['tenant_id'] as string;
  const dealershipB = (await createDealership(t.cloud, tenantB, 'Latency Motors B'))['dealership_id'] as string;
  staffA = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'latency-a@synthetic.test', role: 'tenant_admin', password: PASSWORD }));
  a1 = await seller(t.dealershipId, 'Latency Seller One');
  a2 = await seller(t.dealershipId, 'Latency Seller Two');
  b1 = await seller(dealershipB, 'Latency Seller B');
  const at = (hoursBeforeNow: number) => new Date(NOW.getTime() - hoursBeforeNow * 3_600_000);
  // a1 today: four replies decided after 10, 20, 15 and 5 (skipped) minutes.
  await reply(a1, { seen: at(5), draft: 30_000, wait: min(10), dispatch: min(2), confirm: min(1) });
  await reply(a1, { seen: at(4), draft: 90_000, wait: min(20), dispatch: min(4), confirm: min(3) });
  await reply(a1, { seen: at(3), draft: 60_000, wait: min(15), dispatch: min(6), jobState: 'UNKNOWN' });
  await reply(a1, { seen: at(2), draft: 0, wait: min(5), state: 'SKIPPED' });
  await reply(a1, { seen: at(1), draft: 45_000 }); // still waiting: only detection -> draft
  // Never counted: an unlinked conversation and a sold follow-up (no buyer message started it).
  await reply(a1, { seen: at(1), draft: 0, wait: min(500), linked: false, state: 'SKIPPED' });
  await reply(a1, { seen: at(1), draft: 0, wait: min(500), kind: 'SOLD_FOLLOW_UP', state: 'SKIPPED' });
  // a1 three days ago, a2 today, and tenant B today.
  await reply(a1, { seen: at(72), draft: 0, wait: min(60), state: 'SKIPPED' });
  await reply(a2, { seen: at(2), draft: 0, wait: min(40), state: 'SKIPPED' });
  await reply(b1, { seen: at(2), draft: 0, wait: min(2), state: 'SKIPPED' });
  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
  tenantToken = (await staffLogin(t.cloud, 'latency-a@synthetic.test', PASSWORD))!.token;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('the arithmetic', () => {
  it('median and 90th percentile with linear interpolation; nothing is null', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([300, 600, 900, 1200], 0.5)).toBe(750);
    expect(percentile([300, 600, 900, 1200], 0.9)).toBe(1110);
    expect(summarizeSeconds([1200, 300, 900, 600])).toEqual({ count: 4, median_seconds: 750, p90_seconds: 1110 });
    expect(summarizeSeconds([])).toEqual({ count: 0, median_seconds: null, p90_seconds: null });
  });

  it('a wait in words', () => {
    expect(waitWords(null)).toBe('no figure yet');
    expect(waitWords(42)).toBe('42 s');
    expect(waitWords(14 * 60)).toBe('14 min');
    expect(waitWords(14 * 60 + 29)).toBe('14 min');
    expect(waitWords(2 * 3600 + 5 * 60)).toBe('2 h 5 min');
  });

  it('days: 7 by default, 1 to 31', () => {
    expect(parseLatencyDays(null)).toBe(7);
    expect(parseLatencyDays('3')).toBe(3);
    for (const bad of ['0', '32', 'x', '-1']) expect(() => parseLatencyDays(bad)).toThrow();
  });
});

describe('replyLatencies', () => {
  it('per account and local day: the four stages from the existing timestamps', async () => {
    const report = await replyLatencies(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW, days: 7 });
    expect(report.stages).toEqual([...LATENCY_STAGES]);
    const today = report.rows.find((r) => r.account_id === a1.accountId && r.day === DAY)!;
    expect(today).toMatchObject({ account_name: 'Latency Seller One', tenant_id: t.tenantId, dealership_id: t.dealershipId });
    expect(today.detection_to_draft).toEqual({ count: 5, median_seconds: 45, p90_seconds: 78 });
    expect(today.awaiting_approval).toEqual({ count: 4, median_seconds: 750, p90_seconds: 1110 });
    expect(today.approval_to_dispatch).toEqual({ count: 3, median_seconds: 240, p90_seconds: 336 });
    expect(today.dispatch_to_confirmed).toEqual({ count: 2, median_seconds: 120, p90_seconds: 168 });
    const earlier = report.rows.find((r) => r.account_id === a1.accountId && r.day === '2025-06-07')!;
    expect(earlier.awaiting_approval).toEqual({ count: 1, median_seconds: 3600, p90_seconds: 3600 });
    expect(report.rows.find((r) => r.account_id === a2.accountId)!.awaiting_approval.median_seconds).toBe(2400);
    expect(report.rows.some((r) => r.tenant_id === tenantB)).toBe(false);
  });

  it('the window: one day leaves the older day out; all tenants for the Dreidas admin without a tenant', async () => {
    const one = await replyLatencies(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW, days: 1 });
    expect(one.rows.some((r) => r.day === '2025-06-07')).toBe(false);
    const all = await replyLatencies(t.cloud, t.admin, { now: NOW, days: 7 });
    expect(all.rows.some((r) => r.tenant_id === tenantB)).toBe(true);
    const narrow = await replyLatencies(t.cloud, t.admin, { accountId: a2.accountId, now: NOW, days: 7 });
    expect(narrow.rows.map((r) => r.account_id)).toEqual([a2.accountId]);
  });

  it('dealership staff see their own tenant only', async () => {
    const own = await replyLatencies(t.cloud, staffA, { now: NOW, days: 7 });
    expect(own.rows.every((r) => r.tenant_id === t.tenantId)).toBe(true);
    await expect(replyLatencies(t.cloud, staffA, { tenantId: tenantB, now: NOW })).rejects.toMatchObject({ status: 404 });
    await expect(replyLatencies(t.cloud, staffA, { accountId: b1.accountId, now: NOW })).rejects.toMatchObject({ status: 404 });
  });

  it('the typical wait for approval today, for one account or for everyone the person sees', async () => {
    expect(await approvalWaitToday(t.cloud, staffA, { accountId: a1.accountId, now: NOW })).toEqual({ count: 4, median_seconds: 750, p90_seconds: 1110 });
    expect((await approvalWaitToday(t.cloud, staffA, { now: NOW })).count).toBe(5);
    expect((await approvalWaitToday(t.cloud, t.admin, { now: NOW })).count).toBe(6);
    await expect(approvalWaitToday(t.cloud, staffA, { accountId: b1.accountId, now: NOW })).rejects.toMatchObject({ status: 404 });
  });
});

describe('the admin API route', () => {
  it('401 without a token, 403 for dealership staff, the JSON for the Dreidas admin', async () => {
    const url = `${server.url}/v1/admin/reply-latencies?tenant_id=${t.tenantId}&days=31`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: `Bearer ${tenantToken}` } })).status).toBe(403);
    const res = await fetch(url, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ days: 31, stages: [...LATENCY_STAGES] });
    expect(body.rows.every((r: { tenant_id: string }) => r.tenant_id === t.tenantId)).toBe(true);
    expect((await fetch(`${server.url}/v1/admin/reply-latencies?days=99`, { headers: { authorization: `Bearer ${adminToken}` } })).status).toBe(400);
  });
});

describe('the pages', () => {
  async function signedIn(tenantId: string | null, role: 'platform_admin' | 'tenant_admin'): Promise<CookieClient> {
    const email = `latency-page-${++seq}@dashboard.test`;
    await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    expect((await client.postForm('/admin/login', { email, password: PASSWORD, csrf, next: '' })).status).toBe(303);
    return client;
  }

  it('the Replies page says the typical wait for approval today for the chosen salesperson', async () => {
    // A reply decided a moment ago after 14 minutes, so "today" is today wherever the test runs.
    const now = new Date();
    await reply(a2, { seen: new Date(now.getTime() - min(14) - 2_000), draft: 0, wait: min(14), state: 'SKIPPED' });
    const staff = await signedIn(t.tenantId, 'tenant_admin');
    const page = await (await staff.request(`/admin/replies?who=${salespersonKey(a2.accountId)}`)).text();
    expect(page).toContain('Typical wait for approval today: 14 min');
    expect(page).toContain('Latency Seller Two');
    expect(page).not.toContain(a2.accountId);
    const all = await (await staff.request('/admin/replies')).text();
    expect(all).toMatch(/Typical wait for approval today: \d+ (s|min)|No reply was decided yet today/);
    // Another tenant's account is not offered and not shown.
    const other = await staff.request(`/admin/replies?who=${salespersonKey(b1.accountId)}`);
    expect(other.status).toBe(404);
  });

  it('the System health page shows the full figures to the Dreidas admin only', async () => {
    await reply(a1, { seen: new Date(Date.now() - min(30)), draft: 0, wait: min(3), state: 'SKIPPED' });
    const root = await signedIn(null, 'platform_admin');
    const page = await (await root.request('/admin/health')).text();
    expect(page).toContain('id="reply-wait-times"');
    expect(page).toContain('Latency Seller One');
    expect(page).toContain('Waiting for approval');
    const staff = await signedIn(t.tenantId, 'tenant_admin');
    expect(await (await staff.request('/admin/health')).text()).not.toContain('id="reply-wait-times"');
  });
});
