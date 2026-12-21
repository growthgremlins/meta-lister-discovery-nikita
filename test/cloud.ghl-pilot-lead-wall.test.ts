// SIMULATED, fake GHL only (task ghl-14; owner decisions D38, D40, D41; gates P3, P5, P7, P8). The GHL platform wall
// with the pilot-lead setting (META_LISTER_GHL_PILOT_LEADS, src/cloud/ghl/pilot-leads.ts):
//  - absent (the default): every non-testmarket lead is refused exactly as before (REFUSED_ENVIRONMENT, REJECTED);
//  - on: a lead of a Facebook pilot account on the pil-4a list, READY, of the lead's own tenant and dealership gets one
//    contact, opportunity, appointment and stage on the fake GHL, read back; any other non-testmarket lead is refused;
//  - the sandbox-link wall still wins, an UNKNOWN appointment is settled only by a read, a retry never duplicates a
//    contact, opportunity or appointment, and the audit holds no secret.
// Nothing here touches Facebook, real GHL, a real calendar or a real model. Live use stays owner-gated (P3, P7).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ASSISTANT_CONTRACT_VERSION } from '../src/cloud/assistant/contracts.js';
import { openConversationPrincipal, type ConversationPrincipal, type ConversationPrincipalOptions } from '../src/cloud/assistant/principal.js';
import type { Cloud } from '../src/cloud/context.js';
import { availability, bookAppointment } from '../src/cloud/ghl/booking.js';
import type { GhlBookingResult, GhlSlot, LeadSyncActor } from '../src/cloud/ghl/contracts.js';
import { runEngagedSweep } from '../src/cloud/ghl/engaged.js';
import { opKey, prepareOp } from '../src/cloud/ghl/ledger.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { GHL_PILOT_LEADS_SETTING, parseGhlPilotLeadsSetting, platformWallAdmits, type WallAccount } from '../src/cloud/ghl/pilot-leads.js';
import { ghlFromEnv } from '../src/cloud/ghl/runtime.js';
import { createLogger } from '../src/shared/log.js';
import { ALPHA, ALPHA_TOKEN, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

const V = ASSISTANT_CONTRACT_VERSION;
const CHI = 'America/Chicago';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(async () => {
  h.fake.clearFaults();
  h.clearStubs();
  setPilotLeads(undefined);
  await listPilots([]);
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  if (h) expect(h.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  await h?.close();
});

// ---- helpers ----

let seq = 0;
/** The setting as the cloud read it at start; undefined is "absent". */
function setPilotLeads(on: boolean | undefined): void {
  const rt = h.t.cloud.ghl!;
  if (on === undefined) delete rt.pilotLeads;
  else rt.pilotLeads = on;
}
/** The pilot list: exactly these accounts have Facebook posting switched on in the database (D47). */
async function listPilots(ids: string[]): Promise<void> {
  await setFacebookPostingList(h.t.cloud, ids);
}
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
const since = (from: number, endpoint?: string) => h.fake.requests.slice(from).filter((r) => endpoint === undefined || r.endpoint === endpoint);
const applied = (from: number, endpoint: string) => since(from, endpoint).filter((r) => r.applied);
const staffActor: () => LeadSyncActor = () => ({ type: 'staff', staff: h.t.admin });
const rowsFor = async (leadId: string) => {
  const q = async (sql: string) => Number((await h.db.one<{ n: number }>(sql, [leadId]))!.n);
  return {
    sync: await q('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1'),
    ops: await q('SELECT count(*)::int AS n FROM ghl_operations WHERE subject_ref = $1'),
    appts: await q('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1'),
  };
};
const NONE = { sync: 0, ops: 0, appts: 0 };

/** A dealership with a sandbox TESTMARKET ALPHA link, a link calendar and booking rules, and a salesperson route for its Facebook account (#362: a pilot lead books only through one). */
async function bookable(d?: Dealer): Promise<{ d: Dealer; link: LinkRow; cal: string }> {
  const dealer = d ?? (await h.dealer());
  const created = await h.link(dealer, { loc: ALPHA });
  const cal = `calPilot${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Pilot ${seq}` });
  await h.db.query(`UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`, [
    created.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  await setSalespersonRoute(h.t.cloud, h.t.admin, created.link_id, dealer.facebookAccountId, { salesperson_name: 'Pilot Seller', calendar_id: cal, ghl_user_id: 'usrPilotSeller01', appointment_minutes: 60 });
  return { d: dealer, link: (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!, cal };
}

async function open(l: Lead, opts: ConversationPrincipalOptions = {}, cloud: Cloud = h.t.cloud): Promise<ConversationPrincipal> {
  const r = await openConversationPrincipal(cloud, { tenantId: l.tenantId, dealershipId: l.dealershipId, accountId: l.accountId, externalThreadId: l.threadId }, { runner: h.runner(), ...opts });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.principal;
}

function book(lead: Lead, slotStart: string, requestId: string, runner = h.runner()): Promise<GhlBookingResult> {
  return bookAppointment(
    h.t.cloud,
    staffActor(),
    { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId, slotStart, requestId, approvedBy: 'operator', approvalRef: 'synthetic-approval-1' },
    { runner },
  );
}

async function slots(lead: Lead): Promise<GhlSlot[]> {
  const r = await availability(h.t.cloud, staffActor(), { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId });
  if (!r.ok) throw new Error(`availability failed: ${JSON.stringify(r.error)}`);
  expect(r.slots.length).toBeGreaterThan(3);
  return r.slots;
}

/** A contact create for the lead forced into the ledger, bypassing the boundary on purpose (as a bug would). */
async function forcedOp(link: LinkRow, leadId: string) {
  return prepareOp(h.db, link, {
    subjectKind: 'LEAD',
    subjectRef: leadId,
    kind: 'CONTACT_CREATE',
    key: opKey.contact(leadId),
    payload: { locationId: link.ghl_location_id, tags: ['meta-lister', 'ml-testmarket'] },
  });
}
const opState = async (opId: string) => (await h.db.one<{ state: string; failure_reason: string | null; attempt_no: number }>('SELECT state, failure_reason, attempt_no FROM ghl_operations WHERE ghl_op_id = $1', [opId]))!;

/** Every refusal answer for one lead, with nothing written and no request: sync, status view, availability, booking, runner. */
async function expectWalled(lead: Lead, link: LinkRow, reason = 'PLATFORM_NOT_TESTMARKET'): Promise<void> {
  const from = h.fake.requests.length;
  expect(await h.sync(lead, { displayName: 'Pilot Buyer', phoneE164: h.phone() })).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason });
  expect((await h.view(lead)).ghl).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason });
  expect(await availability(h.t.cloud, staffActor(), { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId })).toMatchObject({ ok: false, error: { code: 'REJECTED', reason } });
  expect(await book(lead, '2026-11-25T10:00:00-06:00', `walled-${++seq}`)).toMatchObject({ ok: false, error: { code: 'REJECTED', reason } });
  expect(since(from)).toEqual([]);
  expect(await rowsFor(lead.leadId)).toEqual(NONE);
  // The runner's own wall: an operation forced into the ledger is REJECTED before any read.
  const op = await forcedOp(link, lead.leadId);
  await h.drain(h.runner());
  expect(await opState(op.ghl_op_id)).toMatchObject({ state: 'REJECTED', failure_reason: 'PLATFORM_REFUSED', attempt_no: 0 });
  expect(since(from)).toEqual([]);
  await h.db.query('DELETE FROM ghl_operations WHERE ghl_op_id = $1', [op.ghl_op_id]);
}

// ---- the setting ----

describe('the setting: absent or off by default, read once at start, a bad value keeps it off', () => {
  it('parses only enabled and disabled; absent and empty are off', () => {
    expect(GHL_PILOT_LEADS_SETTING).toBe('META_LISTER_GHL_PILOT_LEADS');
    expect(parseGhlPilotLeadsSetting(undefined)).toEqual({ enabled: false });
    expect(parseGhlPilotLeadsSetting('')).toEqual({ enabled: false });
    expect(parseGhlPilotLeadsSetting(' disabled ')).toEqual({ enabled: false });
    expect(parseGhlPilotLeadsSetting('enabled')).toEqual({ enabled: true });
    for (const bad of ['1', 'true', 'ENABLED', 'on']) {
      const r = parseGhlPilotLeadsSetting(bad);
      expect(r).toHaveProperty('problem');
      expect(JSON.stringify(r)).not.toContain(`"${bad}"`);
    }
  });

  it('ghlFromEnv: absent leaves it off, enabled turns it on, a bad value warns (without the value) and keeps it off', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ghl14-'));
    try {
      const keyFile = path.join(dir, 'ghl.key');
      writeFileSync(keyFile, randomBytes(32).toString('base64'));
      const lines: string[] = [];
      const logger = createLogger({}, (l) => lines.push(l));
      const base = { META_LISTER_GHL_ENABLED: '1', META_LISTER_GHL_KEY_FILE: keyFile, META_LISTER_GHL_SIMULATOR_URL: 'http://127.0.0.1:9' };
      expect(ghlFromEnv(base, h.db, logger)?.pilotLeads).toBe(false);
      expect(ghlFromEnv({ ...base, META_LISTER_GHL_PILOT_LEADS: 'enabled' }, h.db, logger)?.pilotLeads).toBe(true);
      const before = lines.length;
      const rt = ghlFromEnv({ ...base, META_LISTER_GHL_PILOT_LEADS: 'yes-please' }, h.db, logger);
      expect(rt).toBeDefined();
      expect(rt!.pilotLeads).toBe(false);
      const warned = lines.slice(before).join('\n');
      expect(warned).toContain('META_LISTER_GHL_PILOT_LEADS');
      expect(warned).not.toContain('yes-please');
      // Without GHL there is no runtime, so no pilot lead either.
      expect(ghlFromEnv({ META_LISTER_GHL_PILOT_LEADS: 'enabled' }, h.db, logger)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- setting absent: exactly as before ----

describe('setting absent: a listed, READY Facebook pilot lead is refused exactly as today', () => {
  it('REFUSED_ENVIRONMENT at the boundary, REJECTED for availability and booking, PLATFORM_REFUSED in the runner', async () => {
    const { d, link } = await bookable();
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    expect(h.t.cloud.ghl!.pilotLeads).toBeUndefined();
    await expectWalled(fb, link);
    setPilotLeads(false);
    await expectWalled(fb, link);
  });
});

// ---- setting on: the pilot lead's chain ----

describe('setting on: a Facebook pilot lead gets one contact, opportunity, appointment and stage, read back', () => {
  it('through the assistant principal (with its own real-customer switch on): sync, book, stage; a retry adds nothing', async () => {
    const { d, link, cal } = await bookable();
    await listPilots([d.facebookAccountId]);
    setPilotLeads(true);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const p = await open(fb, { realCustomerWrites: true });
    const from = h.fake.requests.length;

    const phone = h.phone();
    const msg = await h.message(fb, 'IN', `You can text me at ${phone}`, '2026-11-13T10:05:00Z');
    const syncReq = { contractVersion: V, requestId: `pilot-sync-${++seq}`, contact: { displayName: 'Pilot Buyer', phoneE164: phone, messageId: msg } };
    expect(codeOf(await p.requestContactSync(syncReq))).toBe('OK');
    await h.drain(h.runner());
    const status = await p.contactSyncStatus({ contractVersion: V });
    if (!status.ok || status.sync.status !== 'SYNCED') throw new Error(`not synced: ${JSON.stringify(status)}`);
    const { contactId, opportunityId } = status.sync;
    // Read back from the fake GHL: the contact and the opportunity exist, once.
    expect(h.fake.location(ALPHA).contacts.get(contactId)).toBeDefined();
    expect(h.fake.location(ALPHA).opportunities.get(opportunityId)).toMatchObject({ contactId });
    expect(applied(from, 'E-09')).toHaveLength(1);
    expect(applied(from, 'E-17')).toHaveLength(1);
    expect((await h.view(fb)).ghl).toMatchObject({ status: 'SYNCED', contactId, opportunityId });

    const free = await slots(fb);
    const slot = free[1]!;
    const agreed = await h.message(fb, 'IN', `Yes, ${slot.display} works for me`, '2026-11-13T10:10:00Z');
    const bookReq = { contractVersion: V, slotStart: slot.start, requestId: `pilot-book-${++seq}`, agreement: { messageId: agreed } };
    const r = await p.book(bookReq);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ status: 'BOOKED', verified: true, simulated: true });
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)).toMatchObject({ calendarId: cal, contactId });
    await h.drain(h.runner());
    expect(h.fake.location(ALPHA).opportunities.get(opportunityId)!['pipelineStageId']).toBe('stgAlphaBooked');
    expect(applied(from, 'E-22')).toHaveLength(1);

    // A retry of every request (same ids), and a new sync request: nothing new is written.
    const mark = h.fake.requests.length;
    expect(codeOf(await p.requestContactSync(syncReq))).toBe('OK');
    expect(codeOf(await p.requestContactSync({ ...syncReq, requestId: `pilot-sync-${++seq}` }))).toBe('OK');
    const again = await p.book(bookReq);
    expect(again.ok && again.appointmentId).toBe(r.appointmentId);
    await h.drain(h.runner());
    for (const e of ['E-09', 'E-17', 'E-22']) expect(applied(mark, e)).toHaveLength(0);
    expect(h.fake.eventsOf(ALPHA).filter((e) => e['calendarId'] === cal)).toHaveLength(1);
    expect(await rowsFor(fb.leadId)).toMatchObject({ sync: 1, appts: 1 });

    // Audit: the pilot admission is named, and no audit row holds the phone, the token or the message text.
    const audits = await h.db.query<{ action: string; data: Record<string, unknown> }>(
      'SELECT action, data FROM audit_events WHERE target = $1 OR data::text LIKE $2 ORDER BY at',
      [fb.leadId, `%${fb.leadId}%`],
    );
    const requested = audits.filter((a) => a.action === 'GHL_LEAD_SYNC_REQUESTED');
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((a) => a.data['platform_wall'] === 'PILOT_ACCOUNT')).toBe(true);
    const text = JSON.stringify(audits);
    expect(text).not.toContain(phone);
    expect(text).not.toContain(ALPHA_TOKEN);
    expect(text).not.toContain('text me at');
  });

  it('the assistant principal keeps its own D31 switch: off, a pilot lead write is still REAL_TRAFFIC_DISABLED', async () => {
    const { d } = await bookable();
    await listPilots([d.facebookAccountId]);
    setPilotLeads(true);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const p = await open(fb);
    const from = h.fake.requests.length;
    const msg = await h.message(fb, 'IN', 'Saturday at 10 works', '2026-11-13T10:10:00Z');
    expect(codeOf(await p.requestContactSync({ contractVersion: V, requestId: `d31-${++seq}`, contact: { phoneE164: h.phone(), messageId: msg } }))).toBe('REAL_TRAFFIC_DISABLED');
    expect(since(from)).toEqual([]);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);
  });

  it('a testmarket lead is unchanged with the setting on, and its audit carries no pilot mark', async () => {
    const { d } = await bookable();
    await listPilots([d.facebookAccountId]);
    setPilotLeads(true);
    const lead = await h.lead(d);
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'QUEUED' });
    await h.drain(h.runner());
    expect((await h.view(lead)).ghl).toMatchObject({ status: 'SYNCED' });
    const rows = await h.db.query<{ data: Record<string, unknown> }>("SELECT data FROM audit_events WHERE action = 'GHL_LEAD_SYNC_REQUESTED' AND target = $1", [lead.leadId]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => !('platform_wall' in r.data))).toBe(true);
  });
});

// ---- setting on: every other non-testmarket lead is still refused ----

describe('setting on: every other non-testmarket lead is refused exactly as today', () => {
  it('a Facebook account taken off the pilot list (removed) is refused', async () => {
    const { d, link } = await bookable();
    setPilotLeads(true);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    await listPilots([]);
    await expectWalled(fb, link);
  });

  it('an unlisted Facebook account is refused while another account is on the list', async () => {
    const other = await h.dealer();
    const { d, link } = await bookable();
    setPilotLeads(true);
    await listPilots([other.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    await expectWalled(fb, link);
  });

  it('a listed pilot account that is not READY (paused, NEEDS_ATTENTION or DISABLED) is refused', async () => {
    const { d, link } = await bookable();
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    for (const status of ['NEEDS_ATTENTION', 'DISABLED']) {
      await h.db.query('UPDATE accounts SET status = $2 WHERE account_id = $1', [d.facebookAccountId, status]);
      await expectWalled(fb, link);
    }
    await h.db.query("UPDATE accounts SET status = 'READY' WHERE account_id = $1", [d.facebookAccountId]);
  });

  it('the rule itself: only the pilot door of the setting, a facebook_marketplace platform, READY and listed open it', () => {
    const cloud = h.t.cloud;
    const acct = (over: Partial<WallAccount> = {}): WallAccount => ({
      platform: 'facebook_marketplace',
      account_id: 'acc_pilot_1',
      account_status: 'READY',
      facebook_posting: true,
      ...over,
    });
    expect(platformWallAdmits(cloud, acct({ platform: 'testmarket' }))).toBe('testmarket');
    expect(platformWallAdmits(cloud, acct({ platform: 'testmarket', facebook_posting: false }))).toBe('testmarket');
    expect(platformWallAdmits(cloud, acct())).toBeNull(); // setting absent
    setPilotLeads(false);
    expect(platformWallAdmits(cloud, acct())).toBeNull();
    setPilotLeads(true);
    expect(platformWallAdmits(cloud, acct())).toBe('pilot');
    expect(platformWallAdmits(cloud, acct({ platform: 'some_other_platform' }))).toBeNull();
    expect(platformWallAdmits(cloud, acct({ account_status: 'PENDING_ENROLLMENT' }))).toBeNull();
    // D47: an account whose Facebook posting switch is off is not listed (what another id outside the old list was).
    expect(platformWallAdmits(cloud, acct({ account_id: 'acc_pilot_2', facebook_posting: false }))).toBeNull();
    expect(platformWallAdmits(cloud, acct({ facebook_posting: false }))).toBeNull();
    // Without a GHL runtime there is no setting at all.
    expect(platformWallAdmits({ ...cloud, ghl: undefined } as unknown as Cloud, acct())).toBeNull();
  });

  it('a lead of another dealership that points at a listed pilot account is refused (404 at the boundary, PLATFORM_REFUSED in the runner)', async () => {
    const a = await h.dealer();
    const { d: b, link: linkB } = await bookable();
    setPilotLeads(true);
    await listPilots([a.facebookAccountId]);
    const leadB = await h.lead(b, { platform: 'facebook_marketplace' });
    await h.db.query('UPDATE leads SET account_id = $2 WHERE lead_id = $1', [leadB.leadId, a.facebookAccountId]);
    await h.db.query('UPDATE messages SET account_id = $2 WHERE message_id = $1', [leadB.firstMessageId, a.facebookAccountId]);
    const from = h.fake.requests.length;
    await expect(h.sync(leadB, { phoneE164: h.phone() })).rejects.toMatchObject({ status: 404 });
    await expect(book({ ...leadB, accountId: a.facebookAccountId }, '2026-11-25T10:00:00-06:00', `xd-${++seq}`)).rejects.toMatchObject({ status: 404 });
    const op = await forcedOp(linkB, leadB.leadId);
    await h.drain(h.runner());
    expect(await opState(op.ghl_op_id)).toMatchObject({ state: 'REJECTED', failure_reason: 'PLATFORM_REFUSED', attempt_no: 0 });
    expect(since(from)).toEqual([]);
  });

  it('another tenant: its staff cannot reach a pilot lead, and its lead pointing at our pilot account is refused', async () => {
    const { d, link } = await bookable();
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const t2 = await h.tenant();
    let from = h.fake.requests.length;
    await expect(h.sync(fb, { phoneE164: h.phone() }, { staff: t2.admin })).rejects.toMatchObject({ status: 404 });
    expect(since(from)).toEqual([]);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);

    const other = await h.dealer(undefined, t2.tenantId);
    const otherLink = await h.link(other, { loc: ALPHA }); // link setup reads the location (E-14, E-19, ...)
    from = h.fake.requests.length;
    const foreign = await h.lead(other, { platform: 'facebook_marketplace' });
    await h.db.query('UPDATE leads SET account_id = $2 WHERE lead_id = $1', [foreign.leadId, d.facebookAccountId]);
    await expect(h.sync(foreign, { phoneE164: h.phone() }, { staff: t2.admin })).rejects.toMatchObject({ status: 404 });
    const op = await forcedOp(otherLink, foreign.leadId);
    await h.drain(h.runner());
    expect(await opState(op.ghl_op_id)).toMatchObject({ state: 'REJECTED', failure_reason: 'PLATFORM_REFUSED', attempt_no: 0 });
    expect(since(from)).toEqual([]);
    expect(await rowsFor(foreign.leadId)).toMatchObject({ sync: 0, appts: 0 });
    void link;
  });

  it('the ENGAGED auto-sync sweep still picks only testmarket leads', async () => {
    const { d, link } = await bookable();
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    await h.db.query("UPDATE ghl_location_links SET auto_sync_trigger = 'ENGAGED' WHERE link_id = $1", [link.link_id]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    await h.message(fb, 'OUT', 'Yes, it is.', '2026-11-13T10:05:00Z');
    await h.message(fb, 'IN', 'Can I see it today?', '2026-11-13T10:10:00Z');
    expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);
  });
});

// ---- the sandbox-link wall still wins ----

describe('setting on: the sandbox-link wall and D33 still win for a pilot lead', () => {
  it('a production link takes no pilot lead (REFUSED_ENVIRONMENT PRODUCTION_LINK_TAKES_NO_LEADS), with no request or row', async () => {
    const d = await h.dealer();
    const link = await h.link(d, { environment: 'production' });
    expect(link.write_mode).toBe('SYNTHETIC_ONLY');
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const from = h.fake.requests.length;
    expect(await h.sync(fb, { phoneE164: h.phone() })).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' });
    expect(await book(fb, '2026-11-25T10:00:00-06:00', `prod-${++seq}`)).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' } });
    // An operation forced into the ledger on the production link is refused by the database itself.
    await expect(forcedOp(link, fb.leadId)).rejects.toThrow(/ghl_ops_leads_only_sandbox/);
    expect(since(from)).toEqual([]);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);
  });

  it('a sandbox link not in TESTMARKET mode refuses a pilot lead (DISABLED WRITE_MODE_OFF)', async () => {
    const d = await h.dealer();
    await h.link(d, { writeMode: 'OFF' });
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const from = h.fake.requests.length;
    expect(await h.sync(fb, { phoneE164: h.phone() })).toMatchObject({ status: 'DISABLED', reason: 'WRITE_MODE_OFF' });
    expect(since(from)).toEqual([]);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);
  });
});

// ---- failure and recovery ----

describe('setting on: failure and recovery for a pilot lead', () => {
  it('a contact create whose runner died after the send is settled by a read: one contact, one opportunity', async () => {
    const { d } = await bookable();
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const from = h.fake.requests.length;
    expect(await h.sync(fb, { displayName: 'Pilot Buyer', phoneE164: h.phone() })).toMatchObject({ status: 'QUEUED' });
    const dying = h.runner({
      hooks: {
        afterSend: () => {
          throw new Error('runner died after the send');
        },
      },
    });
    await dying.tick();
    expect(applied(from, 'E-09')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the strict lease: the reaper makes it UNKNOWN
    await h.drain(h.runner());
    const view = await h.view(fb);
    expect(view.ghl).toMatchObject({ status: 'SYNCED' });
    expect(applied(from, 'E-09')).toHaveLength(1);
    expect(applied(from, 'E-17')).toHaveLength(1);
    const contact = await h.db.one<{ state: string; failure_reason: string | null; result: Record<string, unknown> | null }>(
      "SELECT state, failure_reason, result FROM ghl_operations WHERE subject_ref = $1 AND kind = 'CONTACT_CREATE'",
      [fb.leadId],
    );
    expect(contact?.state).toBe('CONFIRMED');
  });

  it('an UNKNOWN appointment is settled only by the ledger read, never rebooked', async () => {
    const { d, cal } = await bookable();
    setPilotLeads(true);
    await listPilots([d.facebookAccountId]);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    expect(await h.sync(fb, { displayName: 'Pilot Buyer', phoneE164: h.phone() })).toMatchObject({ status: 'QUEUED' });
    await h.drain(h.runner());
    expect((await h.view(fb)).ghl).toMatchObject({ status: 'SYNCED' });
    const [slot] = await slots(fb);
    const dying = h.runner({
      hooks: {
        afterSend: (op) => {
          if (op.kind === 'APPOINTMENT_CREATE') throw new Error('runner died after the send');
        },
      },
    });
    const requestId = `pilot-unknown-${++seq}`;
    const from = h.fake.requests.length;
    await expect(book(fb, slot!.start, requestId, dying)).rejects.toThrow('runner died');
    expect(h.fake.eventsOf(ALPHA).filter((e) => e['calendarId'] === cal)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the strict lease
    const runner = h.runner();
    const meanwhile = await book(fb, slot!.start, requestId, runner);
    expect(['BOOKING_UNKNOWN', 'IN_PROGRESS', 'OK']).toContain(codeOf(meanwhile));
    await h.drain(runner);
    const r = await book(fb, slot!.start, requestId, runner);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.status).toBe('BOOKED');
    // One create was sent, ever; the outcome came from reads (E-21 or E-23), and GHL holds one event.
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(since(from).filter((x) => x.endpoint === 'E-21' || x.endpoint === 'E-23').length).toBeGreaterThan(0);
    expect(h.fake.eventsOf(ALPHA).filter((e) => e['calendarId'] === cal)).toHaveLength(1);
    expect(await rowsFor(fb.leadId)).toMatchObject({ appts: 1 });
  });
});
