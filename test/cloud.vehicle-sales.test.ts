// SIMULATED, testmarket only (task sold-1-mark-sold-cloud, owner decision D56). Staff mark a vehicle sold: the sale is
// recorded once, the vehicle turns SOLD, its listing's retire is asked for through the planner and its gates, and every
// other buyer who asked about it gets one SOLD_FOLLOW_UP draft waiting on the Replies page. Every Facebook account is a
// row in the test database, every "send" is a SEND_REPLY job this test looks at (nothing is claimed by a real box), and
// the model is an in-process fake adapter: no real model API, no Facebook, no GHL, no G10, no cloudhost.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachConversationRuntime, pauseConversation, type ModelAdapter } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { countWaitingReplies, listReplyCards, sendReplyDraft, setReplyMode, skipReplyDraft } from '../src/cloud/services/reply-drafts.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { listVehicleSales, markVehicleSold, sendSoldFollowUps, undoVehicleSale } from '../src/cloud/services/vehicle-sales.js';
import { applySyncedVehicleChanges, createVehicle } from '../src/cloud/services/vehicles.js';
import { startCloudServer } from '../src/cloud/server.js';
import { newId } from '../src/shared/ids.js';
import type { Logger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';

let t: TestCloud;
let counter = 0;
let vin = 500000;
const admins = new Map<string, StaffPrincipal>();

const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };
/** The buyer of record, as staff typed it. Personal data: it must never reach a log, an audit entry, a job or another buyer. */
const BUYER_NAME = 'Jordan Quillfeather';
const BUYER_TEXT = 'Is this still available?';

const adapter: ModelAdapter = {
  api: 'anthropic',
  complete: async () => ({ ok: true, text: JSON.stringify({ intent: 'vehicle_availability', confidence: 0.9, reply: 'Hi there, yes it is still here.' }) }),
};

beforeAll(async () => {
  t = await openTestCloud();
  attachConversationRuntime(t.cloud, { adapter });
});
afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});
afterAll(async () => {
  attachConversationRuntime(t.cloud, null);
  await t.close();
});

const BASE = new Date('2026-11-18T16:00:00Z'); // 10:00 in America/Chicago
const at = (hours: number) => new Date(BASE.getTime() + hours * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

async function adminOf(tenantId: string): Promise<StaffPrincipal> {
  const known = admins.get(tenantId);
  if (known) return known;
  const staff = principalForUser(await createStaffUser(t.cloud, { tenantId, email: `owner-${++counter}@sold.test`, role: 'tenant_admin', password: 'owner-pass-SOLD-1' }));
  admins.set(tenantId, staff);
  return staff;
}
const operatorOf = async (tenantId: string) =>
  principalForUser(await createStaffUser(t.cloud, { tenantId, email: `op-${++counter}@sold.test`, role: 'operator', password: 'op-pass-SOLD-1' }));

/** A READY Facebook account with one live (SIMULATED) listing of a 2021 Toyota Camry SE at $23,995; supervised. */
async function pilotListing(opts: { tenantId?: string; mode?: 'OFF' | 'REVIEW' | 'AUTO' } = {}) {
  const tenantId = opts.tenantId ?? t.tenantId;
  const owner = await adminOf(tenantId);
  const d = (await createDealership(t.cloud, tenantId, `Sold Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Sold Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `sold.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, owner, id(account), {
    allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
    active_hours: '00:00-24:00',
    replies_per_hour: 10,
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'sold-1 SIMULATED run 2026-12-02' }, BASE);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
  const externalId = `fb_sim_sold_${++counter}`;
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, envelope!.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'supervised (test)' }, BASE);
  const mode = opts.mode ?? 'REVIEW';
  if (mode !== 'OFF') await setReplyMode(t.cloud, owner, id(account), mode);
  const listing = (await t.cloud.db.one('SELECT * FROM listings WHERE account_id = $1', [id(account)]))!;
  return { device, account, dealershipId: d, tenantId, owner, externalId, vehicleId: vehicle['vehicle_id'] as string, listingId: listing['listing_id'] as string };
}

const message = (externalListingId: string, n: number, m: number, body = BUYER_TEXT, direction: 'IN' | 'OUT' = 'IN') => ({
  external_message_id: `fbm_${externalListingId}_${n}_${m}`,
  direction,
  body,
  sent_at: new Date(Date.parse('2026-11-18T15:00:00.000Z') + m * 60_000).toISOString(),
});
const thread = (externalListingId: string, n = 1, messages: InboxThread['messages'] = [message(externalListingId, n, 1)]): InboxThread => ({
  external_thread_id: `fbt_${externalListingId}_${n}`,
  external_listing_id: externalListingId,
  buyer_handle: `Pat Buyer${n}`,
  messages,
});
const reportOf = (account: Row, ...threads: InboxThread[]) => ({ account_id: id(account), threads });
const ingest = (device: DevicePrincipal, report: ReturnType<typeof reportOf>, hours = 1) =>
  ingestInbox(t.cloud, device, report, { now: () => at(hours), env: RUNTIME_ONLY });

/** The listing plus buyers 1..n asking about it; buyer 1 is the one who bought. */
async function soldCase(opts: { tenantId?: string; mode?: 'OFF' | 'REVIEW' | 'AUTO'; buyers?: number } = {}) {
  const p = await pilotListing(opts);
  const threads = Array.from({ length: opts.buyers ?? 3 }, (_, i) => thread(p.externalId, i + 1));
  await ingest(p.device, reportOf(p.account, ...threads));
  const leads = await t.cloud.db.query('SELECT * FROM leads WHERE account_id = $1 ORDER BY buyer_handle', [id(p.account)]);
  expect(leads.map((l) => [l['buyer_handle'], l['vehicle_id']])).toEqual(threads.map((th) => [th.buyer_handle, p.vehicleId]));
  return { ...p, leads };
}

async function addVehicle(dealershipId: string, v: { year: number; make: string; model: string; trim?: string; priceCents: number; mileage?: number; status?: string }) {
  const row = await createVehicle(t.cloud, t.admin, {
    dealershipId,
    vin: `2T1BURHE${String(++vin).padStart(9, '0')}`,
    stockNumber: `S${vin}`,
    year: v.year,
    make: v.make,
    model: v.model,
    trim: v.trim ?? '',
    mileage: v.mileage ?? 0,
    priceCents: v.priceCents,
  });
  if (v.status) await t.cloud.db.query('UPDATE vehicles SET status = $2 WHERE vehicle_id = $1', [row['vehicle_id'], v.status]);
  return row['vehicle_id'] as string;
}

const followUps = (dealershipId: string) =>
  t.cloud.db.query("SELECT * FROM reply_drafts WHERE dealership_id = $1 AND kind = 'SOLD_FOLLOW_UP' ORDER BY created_at, draft_id", [dealershipId]);
const replyJobs = (dealershipId: string) =>
  t.cloud.db.query("SELECT j.*, o.operation_key FROM jobs j JOIN business_operations o ON o.operation_id = j.operation_id WHERE j.dealership_id = $1 AND j.kind = 'SEND_REPLY' ORDER BY j.created_at, j.job_id", [dealershipId]);
const vehicleStatus = async (vehicleId: string) => (await t.cloud.db.one('SELECT status FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!['status'];
const everythingStored = async (tenantId: string) =>
  JSON.stringify([
    await t.cloud.db.query('SELECT action, actor_id, target, data FROM audit_events WHERE tenant_id = $1', [tenantId]),
    await t.cloud.db.query('SELECT payload FROM jobs WHERE tenant_id = $1', [tenantId]),
    await t.cloud.db.query('SELECT payload FROM business_operations WHERE tenant_id = $1', [tenantId]),
    await t.cloud.db.query('SELECT text FROM reply_drafts WHERE tenant_id = $1', [tenantId]),
    await t.cloud.db.query('SELECT * FROM listing_plans WHERE tenant_id = $1', [tenantId]),
  ]);

async function refusal(p: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await p;
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    return { status: e.status ?? 0, code: e.code ?? String(err), message: String(e.message ?? '') };
  }
  throw new Error('expected a refusal');
}

// ---- recording the sale ----

describe('markVehicleSold', () => {
  it('records the sale once, sets the vehicle SOLD, and asks the retire only through the planner and its gate', async () => {
    const c = await soldCase();
    const first = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    expect(first.created).toBe(true);
    expect(first.sale).toMatchObject({ vehicle_id: c.vehicleId, dealership_id: c.dealershipId, listing_id: c.listingId, account_id: id(c.account), buyer_name: BUYER_NAME, buyer_lead_id: c.leads[0]!['lead_id'], recorded_by: c.owner.userId, undone_at: null });
    expect(await vehicleStatus(c.vehicleId)).toBe('SOLD');

    // The retire is the planner's RETIRE plan; on a supervised Facebook pilot account it waits for the pil-3 approval
    // (HELD) exactly as a website-driven retire would. No RETIRE_LISTING job is made around the gate.
    const plans = await t.cloud.db.query("SELECT intent, state, hold_reasons FROM listing_plans WHERE vehicle_id = $1 AND intent = 'RETIRE'", [c.vehicleId]);
    expect(plans).toHaveLength(1);
    expect(plans[0]!['state']).toBe('HELD');
    expect(first.retire.held).toHaveLength(1);
    expect(first.retire.queued).toEqual([]);
    expect(await t.cloud.db.query("SELECT 1 FROM jobs WHERE dealership_id = $1 AND kind = 'RETIRE_LISTING'", [c.dealershipId])).toEqual([]);

    // Idempotent: a second call (another name typed) returns the first sale and changes nothing.
    const drafted = (await followUps(c.dealershipId)).length;
    const again = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: 'Somebody Else' }, at(2.5));
    expect(again.created).toBe(false);
    expect(again.sale.sale_id).toBe(first.sale.sale_id);
    expect(again.sale.buyer_name).toBe(BUYER_NAME);
    expect(await t.cloud.db.query('SELECT sale_id FROM vehicle_sales WHERE vehicle_id = $1', [c.vehicleId])).toHaveLength(1);
    expect(await followUps(c.dealershipId)).toHaveLength(drafted);
    expect(await t.cloud.db.query("SELECT 1 FROM listing_plans WHERE vehicle_id = $1 AND intent = 'RETIRE'", [c.vehicleId])).toHaveLength(1);
    const audits = await t.cloud.db.query("SELECT target, data FROM audit_events WHERE action = 'VEHICLE_MARKED_SOLD' AND target = $1", [first.sale.sale_id]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['data']).toMatchObject({ sale_id: first.sale.sale_id, vehicle_id: c.vehicleId, dealership_id: c.dealershipId });

    // The planner drops it: no create plan is ever queued for a SOLD vehicle.
    await planListings(t.cloud, c.dealershipId, at(3));
    expect(await t.cloud.db.query("SELECT 1 FROM jobs WHERE dealership_id = $1 AND kind = 'CREATE_LISTING' AND state = 'QUEUED'", [c.dealershipId])).toEqual([]);
    expect(await vehicleStatus(c.vehicleId)).toBe('SOLD');

    const listed = await listVehicleSales(t.cloud, c.owner, { dealershipId: c.dealershipId });
    expect(listed.map((s) => [s.sale_id, s.vehicle_title, s.salesperson, s.buyer_name])).toEqual([[first.sale.sale_id, '2021 Toyota Camry SE', 'Sold Seller', BUYER_NAME]]);
  });

  it('refuses another tenant, a buyer conversation of another dealership, a blank name; operators may record a sale', async () => {
    const c = await soldCase({ buyers: 1 });
    const other = (await createTenant(t.cloud, `Sold Tenant X ${newId('x')}`))['tenant_id'] as string;
    const stranger = await adminOf(other);
    expect(await refusal(markVehicleSold(t.cloud, stranger, { vehicleId: c.vehicleId, buyerName: BUYER_NAME }, at(2)))).toMatchObject({ status: 404 });
    const elsewhere = await soldCase({ buyers: 1 });
    expect(await refusal(markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: elsewhere.leads[0]!['lead_id'] }, at(2)))).toMatchObject({
      status: 400,
      code: 'BAD_BUYER_LEAD',
    });
    const blank = await refusal(markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: '   ' }, at(2)));
    expect(blank).toMatchObject({ status: 400, code: 'BAD_BUYER_NAME' });
    const long = await refusal(markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: `${BUYER_NAME} ${'x'.repeat(200)}` }, at(2)));
    expect(long).toMatchObject({ status: 400, code: 'BAD_BUYER_NAME' });
    expect(long.message).not.toContain(BUYER_NAME);
    expect(await vehicleStatus(c.vehicleId)).toBe('IN_STOCK');

    const sale = await markVehicleSold(t.cloud, await operatorOf(c.tenantId), { vehicleId: c.vehicleId, buyerName: BUYER_NAME }, at(2));
    expect(sale.created).toBe(true);
    expect(await listVehicleSales(t.cloud, stranger, {})).toEqual([]);
    expect(await refusal(listVehicleSales(t.cloud, stranger, { dealershipId: c.dealershipId }))).toMatchObject({ status: 404 });
    expect(await refusal(undoVehicleSale(t.cloud, stranger, sale.sale.sale_id, at(3)))).toMatchObject({ status: 404 });
    expect(await refusal(sendSoldFollowUps(t.cloud, stranger, sale.sale.sale_id))).toMatchObject({ status: 404 });
  });

  it('keeps a staff-sold vehicle SOLD when the inventory sync still sees it on the website', async () => {
    const c = await soldCase({ buyers: 1 });
    await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME }, at(2));
    const sourceId = `src_${c.dealershipId}`;
    const runId = `run_${c.dealershipId}`;
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id)
       VALUES ($1, $2, $3, 'website_html', 'Site', 'https://dealer.example', 'test', $4)`,
      [sourceId, c.tenantId, c.dealershipId, c.owner.userId],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, finished_at)
       VALUES ($1, $2, $3, $4, 'MANUAL', 'SUCCEEDED', now())`,
      [runId, c.tenantId, c.dealershipId, sourceId],
    );
    const ctx = { sourceId, runId, at: at(3), reason: 'seen on the source again (test)' };
    await t.cloud.db.tx(async (tx) => {
      const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1 FOR UPDATE', [c.vehicleId]))!;
      await applySyncedVehicleChanges(tx, vehicle, { status: 'IN_STOCK', price_cents: 2_299_500 }, undefined, 'RESTORED', ctx);
    });
    const after = (await t.cloud.db.one('SELECT status, price_cents FROM vehicles WHERE vehicle_id = $1', [c.vehicleId]))!;
    expect(after).toEqual({ status: 'SOLD', price_cents: 2_299_500 });
  });
});

// ---- the follow-ups ----

describe('sold follow-ups', () => {
  it('one SOLD_FOLLOW_UP per other inquirer on every account, none for the buyer or a paused conversation, naming in-stock similar vehicles', async () => {
    const c = await soldCase({ buyers: 3 });
    await pauseConversation(t.cloud, { tenantId: c.tenantId, dealershipId: c.dealershipId, leadId: c.leads[2]!['lead_id'], reason: 'TEST_PAUSE' });
    // A second (testmarket, reply mode OFF) account of the dealership with a conversation about the same vehicle.
    const second = await addTestAccount(t, c.device);
    await ingestInbox(t.cloud, c.device, { account_id: id(second), threads: [{ ...thread('tm_other', 9), external_listing_id: 'tm_other' }] }, { now: () => at(1), env: RUNTIME_ONLY });
    await t.cloud.db.query('UPDATE leads SET vehicle_id = $2 WHERE account_id = $1', [id(second), c.vehicleId]);

    await addVehicle(c.dealershipId, { year: 2020, make: 'Toyota', model: 'Camry', trim: 'LE', priceCents: 2_100_000, mileage: 30_500 });
    await addVehicle(c.dealershipId, { year: 2022, make: 'Toyota', model: 'Corolla', trim: 'LE', priceCents: 2_250_000, mileage: 12_000 });
    await addVehicle(c.dealershipId, { year: 2021, make: 'Honda', model: 'Accord', priceCents: 2_400_000 });
    await addVehicle(c.dealershipId, { year: 2022, make: 'Toyota', model: 'RAV4', priceCents: 4_000_000 });
    await addVehicle(c.dealershipId, { year: 2019, make: 'Toyota', model: 'Camry', priceCents: 2_000_000, status: 'SOLD' });
    await addVehicle(c.dealershipId, { year: 2023, make: 'Toyota', model: 'Camry', priceCents: 2_300_000, status: 'IN_TRANSIT' });

    const sale = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    const rows = await followUps(c.dealershipId);
    expect(rows.map((r) => [r['lead_id'], r['state'], r['sale_id']]).sort()).toEqual(
      [
        [c.leads[1]!['lead_id'], 'PENDING', sale.sale.sale_id],
        [(await t.cloud.db.one('SELECT lead_id FROM leads WHERE account_id = $1', [id(second)]))!['lead_id'], 'PENDING', sale.sale.sale_id],
      ].sort(),
    );
    expect(sale.follow_ups).toBe(2);
    const text = String(rows.find((r) => r['lead_id'] === c.leads[1]!['lead_id'])!['text']);
    expect(text).toMatch(/^Hi Pat,/);
    expect(text).toContain('2021 Toyota Camry SE');
    expect(text).toMatch(/sold/i);
    expect(text).toContain('2020 Toyota Camry LE at $21,000');
    expect(text).toContain('2022 Toyota Corolla LE at $22,500');
    for (const absent of ['Accord', 'RAV4', '2019', '2023', BUYER_NAME, 'Jordan', 'Buyer1']) expect(text).not.toContain(absent);
    expect(rows.every((r) => r['anchor_external_message_id'] !== null)).toBe(true);

    // The Replies page: one group for the sale, apart from the ordinary waiting replies; the OFF account's card cannot be sent.
    const cards = await listReplyCards(t.cloud, c.owner);
    expect(cards.waiting.some((w) => rows.some((r) => r['draft_id'] === w.draft_id))).toBe(false);
    const group = cards.sold.find((g) => g.sale_id === sale.sale.sale_id)!;
    expect(group.vehicle_title).toBe('2021 Toyota Camry SE');
    expect(group.cards).toHaveLength(2);
    expect(group.cards.map((x) => x.can_send).sort()).toEqual([false, true]);
    expect(JSON.stringify(group)).not.toContain(BUYER_NAME);
    expect(await countWaitingReplies(t.cloud.db, c.owner)).toBeGreaterThanOrEqual(2);
  });

  it('says only that it sold, with no claim of similar stock, when nothing similar is in stock', async () => {
    const c = await soldCase({ buyers: 2 });
    await addVehicle(c.dealershipId, { year: 2021, make: 'Honda', model: 'Accord', priceCents: 2_400_000 });
    await addVehicle(c.dealershipId, { year: 2023, make: 'Toyota', model: 'Camry', priceCents: 2_300_000, status: 'IN_TRANSIT' });
    await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    const [draft] = await followUps(c.dealershipId);
    expect(draft!['state']).toBe('PENDING');
    const text = String(draft!['text']);
    expect(text).toContain('2021 Toyota Camry SE');
    expect(text).toMatch(/sold/i);
    for (const claim of ['$', 'similar', 'We do have', 'in stock', 'Accord', '2023']) expect(text).not.toContain(claim);
  });

  it('Send all queues one SEND_REPLY job per draft through the one-click path, within the hourly reply limit; nothing goes by itself', async () => {
    const c = await soldCase({ buyers: 4 });
    await setPilotPolicy(t.cloud, c.owner, id(c.account), { replies_per_hour: 2 });
    const sale = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    expect(await followUps(c.dealershipId)).toHaveLength(3);
    expect(await replyJobs(c.dealershipId)).toEqual([]);

    expect(await refusal(sendSoldFollowUps(t.cloud, await operatorOf(c.tenantId), sale.sale.sale_id))).toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    const first = await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id);
    expect(first).toMatchObject({ waiting_for_limit: 1, redrafted: 0, refused: [] });
    expect(first.sent).toHaveLength(2);
    let jobs = await replyJobs(c.dealershipId);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job['operation_key']).toMatch(new RegExp(`^sold_follow_up:${sale.sale.sale_id}:`));
      expect(job['payload']['in_reply_to_external_message_id']).toMatch(/^fbm_/);
      expect(job['payload']['text']).toMatch(/sold/i);
    }
    // Each through the pil-3 gate: one approval per exact payload, consumed by its job.
    const approvals = await t.cloud.db.query('SELECT used_job_id FROM pilot_approvals WHERE account_id = $1', [id(c.account)]);
    expect(approvals.map((a) => a['used_job_id']).sort()).toEqual(jobs.map((j) => j['job_id']).sort());

    expect(await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id)).toMatchObject({ sent: [], waiting_for_limit: 1 });
    // An hour later the limit has room again.
    await t.cloud.db.query("UPDATE jobs SET created_at = created_at - interval '2 hours' WHERE dealership_id = $1 AND kind = 'SEND_REPLY'", [c.dealershipId]);
    const later = await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id);
    expect(later).toMatchObject({ waiting_for_limit: 0 });
    expect(later.sent).toHaveLength(1);
    jobs = await replyJobs(c.dealershipId);
    expect(jobs).toHaveLength(3);
    expect((await followUps(c.dealershipId)).map((r) => r['state'])).toEqual(['SENT', 'SENT', 'SENT']);
    expect(await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id)).toMatchObject({ sent: [], waiting_for_limit: 0 });
    expect(await everythingStored(c.tenantId)).not.toContain(BUYER_NAME);
  });

  it('in AUTO the follow-ups still wait for a person; in OFF they are drafted but cannot be sent', async () => {
    const auto = await soldCase({ mode: 'AUTO', buyers: 2 });
    const sale = await markVehicleSold(t.cloud, auto.owner, { vehicleId: auto.vehicleId, buyerName: BUYER_NAME, buyerLeadId: auto.leads[0]!['lead_id'] }, at(2));
    await ingest(auto.device, reportOf(auto.account, thread(auto.externalId, 1), thread(auto.externalId, 2)), 3);
    expect((await followUps(auto.dealershipId)).map((r) => r['state'])).toEqual(['PENDING']);
    expect(await replyJobs(auto.dealershipId)).toEqual([]);
    expect((await sendSoldFollowUps(t.cloud, auto.owner, sale.sale.sale_id)).sent).toHaveLength(1);

    const off = await soldCase({ mode: 'OFF', buyers: 2 });
    const offSale = await markVehicleSold(t.cloud, off.owner, { vehicleId: off.vehicleId, buyerName: BUYER_NAME, buyerLeadId: off.leads[0]!['lead_id'] }, at(2));
    const [draft] = await followUps(off.dealershipId);
    expect(draft!['state']).toBe('PENDING');
    const r = await sendSoldFollowUps(t.cloud, off.owner, offSale.sale.sale_id);
    expect(r.sent).toEqual([]);
    expect(r.refused).toEqual([{ draft_id: draft!['draft_id'], code: 'REVIEW_OFF' }]);
    expect(await refusal(sendReplyDraft(t.cloud, off.owner, { draftId: draft!['draft_id'], text: draft!['text'] }))).toMatchObject({ status: 409, code: 'REVIEW_OFF' });
    expect(await replyJobs(off.dealershipId)).toEqual([]);
  });

  it('a newer buyer message redrafts the follow-up instead of sending it blind; an edit naming the buyer is refused', async () => {
    const c = await soldCase({ buyers: 2 });
    const sale = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    const [draft] = await followUps(c.dealershipId);
    expect(draft!['anchor_external_message_id']).toBe(`fbm_${c.externalId}_2_1`);
    expect(await refusal(sendReplyDraft(t.cloud, c.owner, { draftId: draft!['draft_id'], text: `Hi Pat, it went to ${BUYER_NAME} today.` }))).toMatchObject({ status: 409, code: 'NAMES_BUYER' });

    await ingest(c.device, reportOf(c.account, thread(c.externalId, 2, [message(c.externalId, 2, 1), message(c.externalId, 2, 2, 'Hello? Any news?')])), 3);
    expect((await followUps(c.dealershipId))[0]!['state']).toBe('PENDING');
    const r = await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id);
    expect(r).toMatchObject({ sent: [], redrafted: 1 });
    const [redrafted] = await followUps(c.dealershipId);
    expect(redrafted).toMatchObject({ state: 'PENDING', anchor_external_message_id: `fbm_${c.externalId}_2_2` });
    expect(await replyJobs(c.dealershipId)).toEqual([]);
    // A single Send of a stale draft is refused the same way (409) after the redraft is stored.
    await ingest(c.device, reportOf(c.account, thread(c.externalId, 2, [message(c.externalId, 2, 1), message(c.externalId, 2, 2, 'Hello? Any news?'), message(c.externalId, 2, 3, 'Hello??')])), 4);
    expect(await refusal(sendReplyDraft(t.cloud, c.owner, { draftId: draft!['draft_id'], text: redrafted!['text'] }))).toMatchObject({ status: 409, code: 'FOLLOW_UP_REDRAFTED' });
    expect((await followUps(c.dealershipId))[0]!['anchor_external_message_id']).toBe(`fbm_${c.externalId}_2_3`);

    const sent = await sendSoldFollowUps(t.cloud, c.owner, sale.sale.sale_id);
    expect(sent.sent).toHaveLength(1);
    const [job] = await replyJobs(c.dealershipId);
    expect(job!['payload']['in_reply_to_external_message_id']).toBe(`fbm_${c.externalId}_2_3`);
  });
});

// ---- undo ----

describe('undoVehicleSale', () => {
  it('the same day: restores IN_STOCK, skips the unsent follow-ups and is recorded; a sent one stays sent', async () => {
    const c = await soldCase({ buyers: 3 });
    const sale = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME, buyerLeadId: c.leads[0]!['lead_id'] }, at(2));
    const [one, two] = await followUps(c.dealershipId);
    await sendReplyDraft(t.cloud, c.owner, { draftId: one!['draft_id'], text: one!['text'] });
    const undone = await undoVehicleSale(t.cloud, c.owner, sale.sale.sale_id, at(5));
    expect(undone).toMatchObject({ sale_id: sale.sale.sale_id, vehicle_id: c.vehicleId, follow_ups_skipped: 1 });
    expect(await vehicleStatus(c.vehicleId)).toBe('IN_STOCK');
    const states = Object.fromEntries((await followUps(c.dealershipId)).map((r) => [r['draft_id'], [r['state'], r['reason_code']]]));
    expect(states[one!['draft_id']]![0]).toBe('SENT');
    expect(states[two!['draft_id']]).toEqual(['SKIPPED', 'SALE_UNDONE']);
    const row = (await t.cloud.db.one('SELECT undone_at, undone_by FROM vehicle_sales WHERE sale_id = $1', [sale.sale.sale_id]))!;
    expect(row['undone_by']).toBe(c.owner.userId);
    expect(row['undone_at']).not.toBeNull();
    const audits = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'VEHICLE_SALE_UNDONE' AND target = $1", [sale.sale.sale_id]);
    expect(audits).toHaveLength(1);
    expect(await refusal(undoVehicleSale(t.cloud, c.owner, sale.sale.sale_id, at(5)))).toMatchObject({ status: 409, code: 'SALE_ALREADY_UNDONE' });
    expect(await skipReplyDraft(t.cloud, c.owner, two!['draft_id'])).toEqual({ draft_id: two!['draft_id'], state: 'SKIPPED' }); // already skipped: no error
    // A new sale may be recorded after an undo.
    const again = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME }, at(6));
    expect(again.created).toBe(true);
    expect(again.sale.sale_id).not.toBe(sale.sale.sale_id);
    expect(await everythingStored(c.tenantId)).not.toContain(BUYER_NAME);
  });

  it('is refused the next day (dealership time)', async () => {
    const c = await soldCase({ buyers: 1 });
    const sale = await markVehicleSold(t.cloud, c.owner, { vehicleId: c.vehicleId, buyerName: BUYER_NAME }, at(2));
    expect(await refusal(undoVehicleSale(t.cloud, c.owner, sale.sale.sale_id, at(30)))).toMatchObject({ status: 409, code: 'UNDO_TOO_LATE' });
    expect(await vehicleStatus(c.vehicleId)).toBe('SOLD');
  });
});

// ---- the API and logs ----

describe('the admin API', () => {
  it('mark-sold, sales and undo-sold work over HTTP and the buyer name never reaches the log', async () => {
    const lines: string[] = [];
    const capture: Logger = { log: (level, msg, data) => void lines.push(JSON.stringify([level, msg, data ?? null])), child: () => capture };
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: capture });
    try {
      const c = await soldCase({ buyers: 2 });
      const login = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }) });
      const token = ((await login.json()) as { token: string }).token;
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`${server.url}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

      const bad = await call('POST', `/v1/admin/vehicles/${c.vehicleId}/mark-sold`, { buyer_name: `${BUYER_NAME} ${'y'.repeat(300)}` });
      expect(bad.status).toBe(400);
      expect(await bad.text()).not.toContain(BUYER_NAME);
      const marked = await call('POST', `/v1/admin/vehicles/${c.vehicleId}/mark-sold`, { buyer_name: BUYER_NAME, buyer_lead_id: c.leads[0]!['lead_id'] });
      expect(marked.status).toBe(201);
      const sale = ((await marked.json()) as { sale: { sale_id: string } }).sale;
      expect((await call('POST', `/v1/admin/vehicles/${c.vehicleId}/mark-sold`, { buyer_name: BUYER_NAME })).status).toBe(200);
      const list = (await (await call('GET', `/v1/admin/sales?dealership_id=${c.dealershipId}`)).json()) as { sale_id: string }[];
      expect(list.map((s) => s.sale_id)).toEqual([sale.sale_id]);
      const sendAll = await call('POST', `/v1/admin/sales/${sale.sale_id}/send-follow-ups`, {});
      expect(sendAll.status).toBe(200);
      const undo = await call('POST', `/v1/admin/sales/${sale.sale_id}/undo`, {});
      expect([200, 409]).toContain(undo.status); // the real clock decides the day; the service test covers both
      // The server writes no line per request (only unhandled errors and background work), so the name must be in
      // none of the lines that were written, and in nothing stored besides the sale itself.
      expect(lines.join('\n')).not.toContain(BUYER_NAME);
      expect(await everythingStored(c.tenantId)).not.toContain(BUYER_NAME);
    } finally {
      await server.close();
    }
  });
});
