// SIMULATED: the synthetic verification subject of the live GHL tool (task ghl-5, owner decision D33) against the
// localhost fake GHL. A platform admin creates one clearly labelled "Dreidas TEST" contact and opportunity on a link in
// SYNTHETIC_ONLY mode, books one explicit slot (BOOKED only after a read-back; a repeated request sends nothing), and
// cancels only the appointment this run created. Every wall refuses before any request. No lead, no phone, no real
// address: an example.com address at most.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, StaffPrincipal } from '../src/cloud/context.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import {
  bookSynthetic,
  cancelSynthetic,
  ensureSyntheticContact,
  ensureSyntheticOpportunity,
  syntheticRunStatus,
  syntheticSlots,
  syntheticSubjectRef,
} from '../src/cloud/ghl/synthetic.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer } from './tools/fake-ghl-crm.js';

const CHI = 'America/Chicago';

let h: CrmHarness;
let bodies: { endpoint: string; body: unknown }[] = [];
beforeAll(async () => {
  h = await openCrmHarness();
  // Records every request body the cloud builds (the fake keeps only some fields, toNotify not among them).
  const client = h.t.cloud.ghl!.client;
  const call = client.call.bind(client);
  client.call = async (id, input, ctx, options) => {
    bodies.push({ endpoint: id, body: input.body === undefined ? null : JSON.parse(JSON.stringify(input.body)) });
    return call(id, input, ctx, options);
  };
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  bodies = [];
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  // Across the whole suite: nothing is ever deleted in GHL.
  if (h) expect(h.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  await h?.close();
});

let seq = 0;
const sent = (endpoint: string) => bodies.filter((b) => b.endpoint === endpoint);
const writesSince = (from: number) => h.fake.requests.slice(from).filter((r) => r.method !== 'GET' && !(r.method === 'POST' && r.endpoint === 'E-07'));

interface Setup {
  d: Dealer;
  link: LinkRow;
  cal: string;
}

async function setup(opts: { writeMode?: 'OFF' | 'SYNTHETIC_ONLY' | 'TESTMARKET'; environment?: 'sandbox' | 'production' } = {}): Promise<Setup> {
  const d = await h.dealer();
  const environment = opts.environment ?? 'production';
  const created = await h.link(d, { loc: ALPHA, environment, writeMode: opts.writeMode ?? 'SYNTHETIC_ONLY' });
  const cal = `calSyn${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Synthetic Test Drive ${seq} (TEST)` });
  await h.db.query(`UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`, [
    created.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 30 } }),
  ]);
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  return { d, link, cal };
}

const runId = () => `run-${'abcdefghijklmnopqrstuvwxyz'[seq % 26]}${'zyxwvutsrqponmlkjihgfedcba'[(seq * 7) % 26]}-syn${String.fromCharCode(97 + (++seq % 26))}`;

async function firstSlot(s: Setup): Promise<string> {
  const r = await syntheticSlots(h.t.cloud, h.t.admin, { linkId: s.link.link_id });
  if (!r.ok) throw new Error(`no slots: ${JSON.stringify(r.error)}`);
  expect(r.slots.length).toBeGreaterThan(0);
  return r.slots[0]!.start;
}

async function staff(role: 'tenant_admin' | 'operator', tenantId: string | null = h.t.tenantId): Promise<StaffPrincipal> {
  return principalForUser(await createStaffUser(h.t.cloud, { tenantId, email: `syn-${role}-${++seq}@synthetic.test`, role, password: 'synthetic-pass-1' }));
}

describe('the synthetic verification subject (SIMULATED)', () => {
  it('creates a Dreidas TEST contact and opportunity, books one slot once, and cancels only that appointment', async () => {
    const s = await setup();
    const run = runId();
    const ref = syntheticSubjectRef(run);
    expect(ref).toBe(`dreidas-test-${run}`);
    const runner = h.runner();

    // The contact: a synthetic name, no phone, an example.com address, the synthetic tags and our lead-ref marker.
    const c = await ensureSyntheticContact(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run, email: `${ref}@example.com` }, { runner });
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    expect(c).toMatchObject({ status: 'CONFIRMED', label: 'SIMULATED', subjectRef: ref, displayName: `Dreidas TEST ${run}`, matchBasis: 'CREATED' });
    const created = sent('E-09');
    expect(created).toHaveLength(1);
    const body = created[0]!.body as Record<string, unknown>;
    expect(body['phone']).toBeUndefined();
    expect(body['email']).toBe(`${ref}@example.com`);
    expect(body).toMatchObject({ firstName: 'Dreidas', lastName: `TEST ${run}`, locationId: ALPHA, customFields: [{ id: 'cfAlphaLeadRef', fieldValue: ref }] });
    expect(body['tags']).toEqual(expect.arrayContaining(['ml-synthetic']));
    const inFake = h.fake.location(ALPHA).contacts.get(c.contactId)!;
    expect(inFake['firstName']).toBe('Dreidas');
    // The attribution note is labelled as a Dreidas TEST record, too.
    await h.drain(runner);
    const notes = sent('E-11').map((n) => JSON.stringify(n.body));
    for (const n of notes) expect(n).toContain('Dreidas TEST');

    // The same run again matches the contact it made: no second create.
    const again = await ensureSyntheticContact(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run, email: `${ref}@example.com` }, { runner });
    expect(again).toMatchObject({ ok: true, contactId: c.contactId });
    expect(sent('E-09')).toHaveLength(1);

    // The opportunity: the mapped pipeline at the New Lead stage, named after the run.
    const o = await ensureSyntheticOpportunity(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run }, { runner });
    if (!o.ok) throw new Error(JSON.stringify(o.error));
    expect(o).toMatchObject({ label: 'SIMULATED', pipelineId: 'pipeAlphaSales', stageId: 'stgAlphaNew', contactId: c.contactId });
    expect(sent('E-17')).toHaveLength(1);
    expect(sent('E-17')[0]!.body).toMatchObject({ name: `Dreidas TEST ${run}`, pipelineId: 'pipeAlphaSales', pipelineStageId: 'stgAlphaNew', contactId: c.contactId, status: 'open' });
    const o2 = await ensureSyntheticOpportunity(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run }, { runner });
    expect(o2).toMatchObject({ ok: true, opportunityId: o.opportunityId });
    expect(sent('E-17')).toHaveLength(1);

    // The booking: one explicit slot, BOOKED only after the read-back, toNotify false, labelled Dreidas TEST.
    const slotStart = await firstSlot(s);
    const req = { linkId: s.link.link_id, runId: run, slotStart, requestId: `syn-book-${run}` };
    const b = await bookSynthetic(h.t.cloud, h.t.admin, req, { runner });
    if (!b.ok) throw new Error(JSON.stringify(b.error));
    expect(b).toMatchObject({ status: 'BOOKED', verified: true, simulated: true });
    expect(Date.parse(b.slot.start)).toBe(Date.parse(slotStart));
    const creates = sent('E-22');
    expect(creates).toHaveLength(1);
    const ev = creates[0]!.body as Record<string, unknown>;
    expect(ev['toNotify']).toBe(false);
    expect(String(ev['title'])).toMatch(/^Dreidas TEST /);
    expect(String(ev['description'])).toContain('Not a real customer');
    expect(ev).toMatchObject({ calendarId: s.cal, contactId: c.contactId, locationId: ALPHA });
    expect(sent('E-23').length).toBeGreaterThan(0);

    // The same request again: the stored answer, no second create.
    const replay = await bookSynthetic(h.t.cloud, h.t.admin, req, { runner });
    expect(replay).toEqual(b);
    expect(sent('E-22')).toHaveLength(1);
    // Another request for the same run while it is booked: refused, nothing sent.
    const second = await bookSynthetic(h.t.cloud, h.t.admin, { ...req, requestId: `syn-book-${run}-2` }, { runner });
    expect(second).toMatchObject({ ok: false, error: { code: 'ALREADY_BOOKED' } });
    expect(sent('E-22')).toHaveLength(1);

    const status = await syntheticRunStatus(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run });
    expect(status.contact?.ghl_contact_id).toBe(c.contactId);
    expect(status.opportunity?.ghl_opportunity_id).toBe(o.opportunityId);
    expect(status.appointments.map((a) => a.state)).toEqual(['BOOKED']);

    // Cancel: by status (E-24), read back, never a delete.
    const x = await cancelSynthetic(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run, appointmentId: b.appointmentId }, { runner });
    expect(x).toMatchObject({ ok: true, status: 'CANCELLED', appointmentId: b.appointmentId, readBack: { status: 'cancelled', exists: true } });
    expect(sent('E-24')).toHaveLength(1);
    expect(sent('E-24')[0]!.body).toMatchObject({ appointmentStatus: 'cancelled' });

    // Every row of the run is a SYNTHETIC subject with no lead; the contact and opportunity stay in place.
    const ops = await h.ops(s.link.link_id);
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) expect({ kind: op.subject_kind, lead: op.lead_id, ref: op.subject_ref }).toEqual({ kind: 'SYNTHETIC', lead: null, ref });
    expect(h.fake.location(ALPHA).contacts.has(c.contactId)).toBe(true);
    expect(h.fake.location(ALPHA).opportunities.has(o.opportunityId)).toBe(true);
    const audits = await h.db.query<{ action: string }>("SELECT action FROM audit_events WHERE action LIKE 'GHL_SYNTHETIC%' ORDER BY at");
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(['GHL_SYNTHETIC_CONTACT_REQUESTED', 'GHL_SYNTHETIC_OPPORTUNITY_REQUESTED', 'GHL_SYNTHETIC_APPOINTMENT_REQUESTED', 'GHL_SYNTHETIC_CANCEL_REQUESTED']));
  }, 60_000);

  it('refuses without SYNTHETIC_ONLY, an active link, cloud GHL or a platform admin, before any request', async () => {
    const before = h.fake.requests.length;
    const off = await setup({ writeMode: 'OFF' });
    const runner = h.runner();
    const ask = (cloud: Cloud, who: StaffPrincipal, linkId: string) => ensureSyntheticContact(cloud, who, { linkId, runId: runId() }, { runner });
    expect(await ask(h.t.cloud, h.t.admin, off.link.link_id)).toMatchObject({ ok: false, error: { code: 'DISABLED', reason: 'WRITE_MODE_OFF' } });
    const tm = await setup({ environment: 'sandbox', writeMode: 'TESTMARKET' });
    expect(await ask(h.t.cloud, h.t.admin, tm.link.link_id)).toMatchObject({ ok: false, error: { code: 'DISABLED', reason: 'WRITE_MODE_TESTMARKET' } });
    const on = await setup();
    expect(await ask({ ...h.t.cloud, ghl: undefined }, h.t.admin, on.link.link_id)).toMatchObject({ ok: false, error: { code: 'DISABLED', reason: 'GHL_DISABLED' } });
    await h.db.query("UPDATE ghl_location_links SET state = 'PAUSED', paused_reason = 'synthetic pause' WHERE link_id = $1", [on.link.link_id]);
    expect(await ask(h.t.cloud, h.t.admin, on.link.link_id)).toMatchObject({ ok: false, error: { code: 'DISABLED', reason: 'LINK_NOT_ACTIVE' } });
    await h.db.query("UPDATE ghl_location_links SET state = 'ACTIVE', paused_reason = NULL WHERE link_id = $1", [on.link.link_id]);
    // Staff below platform admin (of this tenant or another) are refused; an unknown link is a 404.
    await expect(ask(h.t.cloud, await staff('tenant_admin'), on.link.link_id)).rejects.toMatchObject({ status: 403 });
    const other = await h.tenant();
    await expect(ask(h.t.cloud, other.admin, on.link.link_id)).rejects.toMatchObject({ status: 403 });
    await expect(ask(h.t.cloud, h.t.admin, 'gll_no_such_link')).rejects.toMatchObject({ status: 404 });
    // A bad run id or an address outside the reserved example domains is refused.
    const bad = (input: { runId: string; email?: string }) => ensureSyntheticContact(h.t.cloud, h.t.admin, { linkId: on.link.link_id, ...input }, { runner });
    expect(await bad({ runId: 'x' })).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'BAD_RUN_ID' } });
    expect(await bad({ runId: 'run-20261113' })).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'BAD_RUN_ID' } });
    expect(await bad({ runId: runId(), email: 'someone@gmail.com' })).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'EMAIL_NOT_EXAMPLE_DOMAIN' } });
    // The opportunity and booking need the run's contact first.
    const r = runId();
    expect(await ensureSyntheticOpportunity(h.t.cloud, h.t.admin, { linkId: on.link.link_id, runId: r }, { runner })).toMatchObject({ ok: false, error: { code: 'NEEDS_CONTACT_INFO' } });
    expect(
      await bookSynthetic(h.t.cloud, h.t.admin, { linkId: on.link.link_id, runId: r, slotStart: '2026-11-20T10:00:00-06:00', requestId: `syn-none-${r}` }, { runner }),
    ).toMatchObject({ ok: false, error: { code: 'NEEDS_CONTACT_INFO' } });
    expect(writesSince(before)).toEqual([]);
    expect(await h.db.query("SELECT 1 FROM ghl_operations WHERE subject_kind = 'SYNTHETIC' AND link_id IN ($1, $2, $3)", [off.link.link_id, tm.link.link_id, on.link.link_id])).toEqual([]);
  }, 60_000);

  it('never links an existing contact it did not create (D33: no non-test record altered)', async () => {
    const s = await setup();
    const run = runId();
    const email = `${syntheticSubjectRef(run)}@example.com`;
    // A contact already in the location with the same reserved address and no marker of ours.
    h.fake.location(ALPHA).contacts.set('ctForeignSyn01', { id: 'ctForeignSyn01', locationId: ALPHA, firstName: 'Someone', email, visibleAt: 0 });
    const before = h.fake.requests.length;
    const runner = h.runner();
    const c = await ensureSyntheticContact(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: run, email }, { runner });
    await h.drain(runner);
    expect(c).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'SYNTHETIC_MATCHES_EXISTING_CONTACT' } });
    expect(writesSince(before)).toEqual([]);
    expect(await h.db.query('SELECT 1 FROM ghl_contacts WHERE link_id = $1', [s.link.link_id])).toEqual([]);
    expect(h.fake.location(ALPHA).contacts.get('ctForeignSyn01')).toMatchObject({ firstName: 'Someone' });
  }, 60_000);

  it('cancels only an appointment this run created, with its marker; anything else is refused with no request', async () => {
    const s = await setup();
    const runner = h.runner();
    const runA = runId();
    const runB = runId();
    for (const r of [runA, runB]) {
      const c = await ensureSyntheticContact(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: r }, { runner });
      expect(c).toMatchObject({ ok: true });
    }
    const slots = await syntheticSlots(h.t.cloud, h.t.admin, { linkId: s.link.link_id });
    if (!slots.ok) throw new Error(JSON.stringify(slots.error));
    const bookedB = await bookSynthetic(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: runB, slotStart: slots.slots[1]!.start, requestId: `syn-b-${runB}` }, { runner });
    if (!bookedB.ok) throw new Error(JSON.stringify(bookedB.error));
    const bookedA = await bookSynthetic(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: runA, slotStart: slots.slots[3]!.start, requestId: `syn-a-${runA}` }, { runner });
    if (!bookedA.ok) throw new Error(JSON.stringify(bookedA.error));
    await h.drain(runner);

    const before = h.fake.requests.length;
    const cancel = (r: string, appointmentId: string) => cancelSynthetic(h.t.cloud, h.t.admin, { linkId: s.link.link_id, runId: r, appointmentId }, { runner });
    // Run A may not cancel run B's appointment, nor an id it does not know.
    expect(await cancel(runA, bookedB.appointmentId)).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'NOT_THIS_RUN' } });
    expect(await cancel(runA, 'gap_no_such_appointment')).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'NOT_THIS_RUN' } });
    // A marker that is not the one this run's create operation wrote: refused.
    await h.db.query("UPDATE ghl_appointments SET marker = 'ML-tampered' WHERE appointment_id = $1", [bookedA.appointmentId]);
    expect(await cancel(runA, bookedA.appointmentId)).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'NOT_THIS_RUN' } });
    // On another link of the same location: refused.
    const elsewhere = await setup();
    expect(await cancelSynthetic(h.t.cloud, h.t.admin, { linkId: elsewhere.link.link_id, runId: runB, appointmentId: bookedB.appointmentId }, { runner })).toMatchObject({
      ok: false,
      error: { code: 'REJECTED', reason: 'NOT_THIS_RUN' },
    });
    expect(writesSince(before)).toEqual([]);
    expect(h.fake.eventsOf(ALPHA).filter((e) => e['id'] === bookedB.ghlEventId || e['id'] === bookedA.ghlEventId).map((e) => e['appointmentStatus'])).not.toContain('cancelled');
  }, 60_000);
});
