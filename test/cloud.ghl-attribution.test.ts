// SIMULATED, fake GHL only (issue #362, part B). Lead attribution in GHL for real-buyer (pilot) leads:
//  - the contact carries "Dreidas Marketplace" and "Marketplace - <salesperson>" (with "meta-lister"; never
//    "ml-testmarket"), and on create only source "Facebook Marketplace" and the buyer's first and last name;
//  - the same buyer through a second account gets that account's tag on the same contact (E-11), no second contact,
//    and nothing on the contact is overwritten (no E-10);
//  - each lead gets its own note: account, salesperson, lead, conversation, listing, VIN, vehicle and dealership;
//  - the appointment is titled "Test drive: <year make model> · <salesperson> · ML-xxxxxx" with no testmarket wording.
// Every value comes from the account, lead, listing, vehicle and route rows. Testmarket leads keep their old labels.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { availability, bookAppointment } from '../src/cloud/ghl/booking.js';
import type { GhlBookingResult, LeadSyncActor } from '../src/cloud/ghl/contracts.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { addTestAccount } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';

const CHI = 'America/Chicago';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(async () => {
  delete h.t.cloud.ghl!.pilotLeads;
  await setFacebookPostingList(h.t.cloud, []);
});
afterAll(async () => {
  await h?.close();
});

let seq = 0;
const staffActor: () => LeadSyncActor = () => ({ type: 'staff', staff: h.t.admin });
const applied = (from: number, endpoint: string) => h.fake.requests.slice(from).filter((r) => r.endpoint === endpoint && r.applied);

/** A dealership with a sandbox TESTMARKET link, a 60-minute link calendar and one salesperson calendar. */
async function setup(): Promise<{ d: Dealer; link: LinkRow; cal: string; dealershipName: string }> {
  const d = await h.dealer(`Attribution Motors ${++seq}`);
  const created = await h.link(d, { loc: ALPHA });
  const cal = `calAttr${String(seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Sales ${seq}` });
  await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
    created.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  return { d, link, cal, dealershipName: `Attribution Motors ${seq}` };
}

/** A second Facebook account of the same dealership, on the same box. */
async function secondFacebookAccount(d: Dealer, displayName: string): Promise<Dealer> {
  const { device_id } = (await h.db.one<{ device_id: string }>('SELECT device_id FROM accounts WHERE account_id = $1', [d.facebookAccountId]))!;
  const acct = await addTestAccount(h.t, { deviceId: device_id } as DevicePrincipal);
  await h.db.query("UPDATE accounts SET platform = 'facebook_marketplace', display_name = $2 WHERE account_id = $1", [acct.account_id, displayName]);
  return { ...d, facebookAccountId: acct.account_id };
}

function book(lead: Lead, slotStart: string): Promise<GhlBookingResult> {
  return bookAppointment(
    h.t.cloud,
    staffActor(),
    { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId, slotStart, requestId: `attr-book-${++seq}`, approvedBy: 'operator', approvalRef: 'synthetic-approval-1' },
    { runner: h.runner() },
  );
}
async function firstSlot(lead: Lead): Promise<string> {
  const r = await availability(h.t.cloud, staffActor(), { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId });
  if (!r.ok) throw new Error(`availability failed: ${JSON.stringify(r.error)}`);
  return r.slots[0]!.start;
}
const vehicleOf = async (lead: Lead) =>
  (await h.db.one<{ vin: string; year: number; make: string; model: string }>('SELECT vin, year, make, model FROM vehicles WHERE vehicle_id = $1', [lead.vehicleId]))!;

describe('real-buyer leads are attributed to the Dreidas Marketplace and the salesperson', () => {
  it('one buyer through two accounts about two vehicles: one contact, both tags, two notes, nothing overwritten', async () => {
    const { d, link, cal, dealershipName } = await setup();
    await h.db.query("UPDATE accounts SET display_name = 'Founder B FB' WHERE account_id = $1", [d.facebookAccountId]);
    const d2 = await secondFacebookAccount(d, 'Pat FB');
    await setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, d.facebookAccountId, { salesperson_name: 'Founder B', calendar_id: cal, ghl_user_id: 'usrFounderB01' });
    await setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, d2.facebookAccountId, { salesperson_name: 'Pilot Dealer', calendar_id: cal, ghl_user_id: 'usrPat01' });
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId, d2.facebookAccountId]);
    const phone = h.phone();
    const from = h.fake.requests.length;

    const first = await h.lead(d, { platform: 'facebook_marketplace' });
    await h.sync(first, { displayName: 'Jordan Buyer', phoneE164: phone });
    await h.drain(h.runner());
    const second = await h.lead(d2, { platform: 'facebook_marketplace' });
    await h.sync(second, { displayName: 'Somebody Else', phoneE164: phone });
    await h.drain(h.runner());

    const v1 = await h.view(first);
    const v2 = await h.view(second);
    expect(v1.ghl).toMatchObject({ status: 'SYNCED' });
    expect(v2.ghl).toMatchObject({ status: 'SYNCED' });
    const contactId = (v1.ghl as { contactId: string }).contactId;
    expect((v2.ghl as { contactId: string }).contactId).toBe(contactId);

    // One contact: created once, with source and name; the second account only added its tag.
    expect(applied(from, 'E-09')).toHaveLength(1);
    expect(applied(from, 'E-10')).toHaveLength(0);
    expect(applied(from, 'E-11')).toHaveLength(1);
    const contact = h.fake.location(ALPHA).contacts.get(contactId)!;
    expect(contact).toMatchObject({ source: 'Facebook Marketplace', firstName: 'Jordan', lastName: 'Buyer' });
    expect([...(contact['tags'] as string[])].sort()).toEqual(['Dreidas Marketplace', 'Marketplace - Founder B', 'Marketplace - Pilot Dealer', 'meta-lister']);

    // Two notes, one per lead, from the system rows; no testmarket wording and no buyer phone.
    const notes = h.fake.location(ALPHA).notes.get(contactId)!.map((n) => n.body as string);
    expect(notes).toHaveLength(2);
    for (const [lead, account, salesperson, note] of [
      [first, 'Founder B FB', 'Founder B', notes.find((n) => n.includes(first.leadId))],
      [second, 'Pat FB', 'Pilot Dealer', notes.find((n) => n.includes(second.leadId))],
    ] as const) {
      const v = await vehicleOf(lead);
      expect(note).toBeDefined();
      expect(note).toContain(`Facebook account: ${account} (${lead.accountId})`);
      expect(note).toContain(`Salesperson: ${salesperson}`);
      expect(note).toContain(`Dreidas lead: ${lead.leadId}`);
      expect(note).toContain(`Conversation: ${lead.threadId}`);
      expect(note).toMatch(/Marketplace listing: listing-\d+/);
      expect(note).toContain(`VIN: ${v.vin}`);
      expect(note).toContain(`Vehicle: ${v.year} ${v.make} ${v.model}`);
      expect(note).toContain(`Dealership: ${dealershipName}`);
      expect(note!.toLowerCase()).not.toContain('testmarket');
      expect(note).not.toContain(phone);
    }

    // The appointment: the salesperson's title, no testmarket wording.
    const r = await book(first, await firstSlot(first));
    if (!r.ok) throw new Error(JSON.stringify(r));
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    const v = await vehicleOf(first);
    expect(event['title']).toMatch(new RegExp(`^Test drive: ${v.year} ${v.make} ${v.model} · Founder B · ML-[A-Z2-7]{6}$`));
    expect(String(event['description']).toLowerCase()).not.toContain('testmarket');
  });
});

describe('testmarket leads keep their old labels', () => {
  it('tags meta-lister and ml-testmarket, no source, the testmarket note and the old appointment title', async () => {
    const { d } = await setup();
    const from = h.fake.requests.length;
    const lead = await h.lead(d);
    await h.sync(lead, { displayName: 'Test Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());
    const view = await h.view(lead);
    expect(view.ghl).toMatchObject({ status: 'SYNCED' });
    const contactId = (view.ghl as { contactId: string }).contactId;
    const contact = h.fake.location(ALPHA).contacts.get(contactId)!;
    expect(contact['tags']).toEqual(['meta-lister', 'ml-testmarket']);
    expect(contact['source']).toBeUndefined();
    expect(applied(from, 'E-11')).toHaveLength(0);
    const notes = h.fake.location(ALPHA).notes.get(contactId)!.map((n) => n.body as string);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Meta Lister lead \(testmarket\)\./);

    const r = await book(lead, await firstSlot(lead));
    if (!r.ok) throw new Error(JSON.stringify(r));
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    expect(event['title']).toMatch(/^Appointment ML-[A-Z2-7]{6}$/);
    expect(String(event['description'])).toContain('testmarket only');
  });
});
