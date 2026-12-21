import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { addTestAccount, pairTestDevice } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';
import { Stack } from './helpers/stack.js';
import { attachGhl, configOf, LOC_A, LOC_B, staffCall, staffLogin, TOKEN_A, TOKEN_B, type GhlE2e, type HttpAnswer } from './tools/ghl-e2e.js';
import { SCOPE_PROBE_MESSAGE_ID } from '../src/cloud/ghl/staff-contacts.js';

/**
 * GHL on the lean slice, end to end (task ghl-5). SIMULATED GHL, TESTMARKET only: the real cloud server, the real
 * worker process and the testmarket app, with the localhost fake GHL as two sandbox locations. Nothing here talks to
 * the real GHL host, to Facebook or to a real customer.
 *
 * listing -> buyer inquiry -> inbox sync (lead, deduped) -> GHL lead sync (contact, opportunity) -> availability ->
 * an approved booking -> read-back -> status; then a duplicate delivery, a lost acknowledgement across a cloud restart,
 * GHL down on a write, missing contact data, cross-tenant isolation and invalid credentials.
 */

const LABEL = 'SIMULATED GHL, TESTMARKET';
const VIN = '4T1G11AK5MU600001';
// Words that must not appear in any GHL path this run calls (rule 16): no messaging or automation endpoint.
const FORBIDDEN = /conversations|messages|sms|email|workflow|campaign/i;

let s: Stack;
let g: GhlE2e;
let listingExternalId = '';
let linkA = '';
const leads: Record<string, string> = {};
const threads: Record<string, string> = {};

/** The platform admin over HTTP, at the cloud that serves GHL now (the stack's, or the restarted one). */
const api = (method: string, p: string, body?: unknown): Promise<HttpAnswer> => staffCall(g.url, s.adminToken, method, p, body);
const dA = () => `/v1/admin/ghl/dealerships/${s.t.dealershipId}`;
const e22Applied = (loc: string) => g.fake.requests.filter((r) => r.endpoint === 'E-22' && r.applied && r.tokenLocation === loc).length;
const e22Sent = () => g.fake.requests.filter((r) => r.endpoint === 'E-22').length;

async function linkLocation(dealershipId: string, loc: string, token: string, prefix: 'A' | 'B'): Promise<string> {
  const link = await api('POST', '/v1/admin/ghl/links', { dealership_id: dealershipId, ghl_location_id: loc, environment: 'sandbox' });
  expect(link.status).toBe(201);
  // A new link starts read-only (write mode OFF).
  expect(link.json.write_mode).toBe('OFF');
  const cred = await api('PUT', `/v1/admin/ghl/links/${link.json.link_id}/credential`, { token });
  expect(cred.status).toBe(200);
  expect(JSON.stringify(cred.json)).not.toContain(token);
  const patched = await api('PATCH', `/v1/admin/ghl/links/${link.json.link_id}`, { ...configOf(prefix), write_mode: 'TESTMARKET' });
  expect(patched.status).toBe(200);
  const verified = await api('POST', `/v1/admin/ghl/links/${link.json.link_id}/verify`, {});
  expect(verified.status).toBe(200);
  expect(verified.json).toMatchObject({ target: 'SIMULATED', connection: 'OK', missing: [] });
  return link.json.link_id as string;
}

async function syncLead(leadId: string, requestId: string, contact?: Record<string, unknown>): Promise<HttpAnswer> {
  return api('POST', `${dA()}/leads/${leadId}/sync`, { request_id: requestId, ...(contact ? { contact: { ...contact, provenance: { kind: 'staff' } } } : {}) });
}

async function leadView(leadId: string) {
  return (await api('GET', `${dA()}/leads/${leadId}/sync`)).json.ghl;
}

async function firstSlot(leadId: string, skip = 0): Promise<string> {
  const a = await api('GET', `${dA()}/availability?lead_id=${leadId}`);
  expect(a.status).toBe(200);
  expect(a.json.timezone).toBe('America/Chicago');
  return a.json.slots[skip].start as string;
}

async function waitUntil<T>(what: string, probe: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  s = await Stack.start('ghl-testmarket');
  await s.startWorker();
  g = await attachGhl(s.t.cloud);
  g.url = s.cloud.url;
}, 180_000);

afterAll(async () => {
  if (g) await g.close();
  if (!s) return;
  s.evidence.writeSummary([`${LABEL}: listing -> inquiry -> lead -> GHL contact/opportunity -> booking -> read-back, with faults and isolation.`]);
  await s.close();
});

describe(`GHL on the testmarket slice (${LABEL})`, () => {
  it('turns a testmarket inquiry into a deduped lead, a GHL contact and opportunity, and a verified booking', async () => {
    const ev = s.evidence;
    // 1. A synthetic listing exists in testmarket.
    const vehicle = await s.admin('POST', '/v1/admin/vehicles', {
      dealership_id: s.t.dealershipId,
      vin: VIN,
      stock_number: 'GHL5001',
      year: 2021,
      make: 'Toyota',
      model: 'Camry',
      trim: 'SE',
      mileage: 30_100,
      price_cents: 2_199_500,
      description: 'Synthetic testmarket vehicle (TESTMARKET).',
      photos: [solidPng(32, 24, [20, 160, 20])].map((p) => ({ content_type: 'image/png', data_base64: p.toString('base64') })),
    });
    const created = await s.admin('POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: vehicle.vehicle_id });
    await s.waitForJob(created.job.job_id, ['VERIFIED']);
    const listing = (await s.admin('GET', '/v1/admin/listings')).find((l: { listing_id: string }) => l.listing_id === created.listing.listing_id);
    listingExternalId = listing.external_listing_id;
    expect(s.truth().listings.filter((l) => l.vin === VIN)).toHaveLength(1);

    // 2. Buyer inquiries arrive (one per scenario below; synthetic buyers).
    for (const name of ['main', 'lostack', 'down', 'nocontact', 'auth']) {
      const inquiry = await s.controlTm('/__control/buyer-message', { listingId: listingExternalId, buyerName: `Synthetic ${name}`, body: `Is the Camry still available? (${name})` });
      threads[name] = inquiry.threadId;
    }

    // 3. Inbox sync records each lead once; a second sync records no duplicate.
    const sync = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    await s.waitForJob(sync.job.job_id, ['VERIFIED']);
    const all = await s.admin('GET', '/v1/admin/leads');
    for (const [name, thread] of Object.entries(threads)) {
      const lead = all.find((l: { external_thread_id: string }) => l.external_thread_id === thread);
      expect(lead).toMatchObject({ tenant_id: s.t.tenantId, dealership_id: s.t.dealershipId, account_id: s.accountId, vehicle_id: vehicle.vehicle_id });
      leads[name] = lead.lead_id;
    }
    const again = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    await s.waitForJob(again.job.job_id, ['VERIFIED']);
    const after = (await s.admin('GET', '/v1/admin/leads')).filter((l: { external_thread_id: string }) => Object.values(threads).includes(l.external_thread_id));
    expect(after).toHaveLength(5);
    ev.record('ghl.leads', { label: LABEL, leads });

    // 4. The lead enters the GHL boundary: a sandbox link, verified, write mode TESTMARKET.
    linkA = await linkLocation(s.t.dealershipId, LOC_A, TOKEN_A, 'A');

    // 5-6. Contact and opportunity: lookup, then create.
    const requested = await syncLead(leads['main']!, 'e2e-sync-main', { display_name: 'Synthetic Buyer Main', email: 'synthetic-main@example.com' });
    expect(requested.status).toBe(200);
    expect(requested.json.status).toBe('QUEUED');
    await g.drain();
    const view = await waitUntil('the main lead SYNCED', async () => {
      const v = await leadView(leads['main']!);
      return v.status === 'SYNCED' ? v : null;
    });
    expect(view.contactId).toBeTruthy();
    expect(view.opportunityId).toBeTruthy();
    expect(g.fake.calls('E-06').length + g.fake.calls('E-07').length).toBeGreaterThan(0); // looked up first
    expect(g.fake.writes({ endpoint: 'E-09' })).toHaveLength(1);
    expect(g.fake.writes({ endpoint: 'E-17' })).toHaveLength(1);
    const opp = g.fake.requests.find((r) => r.endpoint === 'E-17' && r.applied)!;
    expect(opp.tokenLocation).toBe(LOC_A);

    // 7. Calendar availability, in the dealership's zone.
    const slot = await firstSlot(leads['main']!);
    expect(slot).toMatch(/-0[56]:00$/);

    // 8. An explicitly approved synthetic booking.
    const booked = await api('POST', `${dA()}/leads/${leads['main']}/bookings`, { request_id: 'e2e-book-main', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(booked.status).toBe(200);
    expect(booked.json).toMatchObject({ ok: true, status: 'BOOKED', verified: true, simulated: true });

    // 9. Read-back verification: GHL holds exactly this event, read back by id.
    const events = g.fake.eventsOf(LOC_A);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: booked.json.ghlEventId, calendarId: configOf('A').calendar_id, contactId: view.contactId });
    expect(Date.parse(String(events[0]!['startTime']))).toBe(Date.parse(slot));
    expect(g.fake.calls('E-23').some((r) => r.path.endsWith(booked.json.ghlEventId))).toBe(true);

    // 10. The final result is recorded.
    const status = await api('GET', `${dA()}/bookings?lead_id=${leads['main']}`);
    expect(status.json.bookings).toEqual([expect.objectContaining({ state: 'BOOKED', verified: true, ghlEventId: booked.json.ghlEventId, requestId: 'e2e-book-main' })]);
    const ghl = (await api('GET', `${dA()}/status`)).json;
    expect(ghl.connection).toMatchObject({ locationId: LOC_A, state: 'ACTIVE', writeMode: 'TESTMARKET', authErrors: 0 });
    expect(ghl.operations.bookings).toEqual({ BOOKED: 1 });
    expect(ghl.operations.leadSync).toMatchObject({ synced: 1 });

    // 11. A duplicate delivery changes nothing: the same sync and booking requests, and the lead synced again.
    // The booking moves the opportunity to "Appointment Booked" (an E-18 update the runner sends after the booking).
    await g.drain();
    await waitUntil('the opportunity in Appointment Booked', async () => g.fake.location(LOC_A).opportunities.get(view.opportunityId)?.['pipelineStageId'] === configOf('A').stage_appointment_booked_id);
    const writesBefore = g.fake.writes().length;
    const dupSync = await syncLead(leads['main']!, 'e2e-sync-main', { display_name: 'Synthetic Buyer Main', email: 'synthetic-main@example.com' });
    expect(dupSync.status).toBe(200);
    const dupBook = await api('POST', `${dA()}/leads/${leads['main']}/bookings`, { request_id: 'e2e-book-main', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(dupBook.status).toBe(200);
    expect(dupBook.json.appointmentId).toBe(booked.json.appointmentId);
    expect(dupBook.json.ghlEventId).toBe(booked.json.ghlEventId);
    await g.drain();
    expect(g.fake.writes().length).toBe(writesBefore);
    expect(g.fake.writes({ endpoint: 'E-22' })).toHaveLength(1);
    expect(g.fake.eventsOf(LOC_A)).toHaveLength(1);
    ev.gate('GHL-booked', `${LABEL}: inquiry -> lead -> contact -> opportunity -> booked and read back; a duplicate changed nothing`, true, {
      lead_id: leads['main'],
      appointment_id: booked.json.appointmentId,
      ghl_event_id: booked.json.ghlEventId,
      writes: g.fake.writes().length,
    });
  }, 180_000);

  it('reconciles a lost acknowledgement across a cloud restart without a second write', async () => {
    const lead = leads['lostack']!;
    expect((await syncLead(lead, 'e2e-sync-lostack', { display_name: 'Synthetic Buyer Lostack', email: 'synthetic-lostack@example.com' })).status).toBe(200);
    await g.drain();
    await waitUntil('lostack SYNCED', async () => (await leadView(lead)).status === 'SYNCED');
    const slot = await firstSlot(lead);
    const appliedBefore = e22Applied(LOC_A);
    // GHL applies the create, then the connection drops before the answer.
    g.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-22' });
    const r = await api('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'e2e-book-lostack', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(r.status).toBe(202);
    expect(r.json.error.code).toBe('BOOKING_UNKNOWN');
    expect(e22Applied(LOC_A)).toBe(appliedBefore + 1);
    const sentBefore = e22Sent();

    // The cloud restarts (a new Cloud, runtime and server on the same database) and only reads resolve the row.
    await g.restart();
    // The reconcile timer the booking set is due now (the test does not wait the production 30 s).
    await s.t.cloud.db.query("UPDATE ghl_operations SET next_reconcile_at = now() WHERE kind = 'APPOINTMENT_CREATE' AND state = 'UNKNOWN'");
    await g.drain();
    const status = await waitUntil('lostack BOOKED', async () => {
      const b = (await api('GET', `${dA()}/bookings?request_id=e2e-book-lostack`)).json.bookings[0];
      return b?.state === 'BOOKED' ? b : null;
    });
    expect(status.verified).toBe(true);
    expect(e22Sent()).toBe(sentBefore);
    expect(e22Applied(LOC_A)).toBe(appliedBefore + 1);
    // The same request again answers the stored result and sends nothing.
    const again = await api('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'e2e-book-lostack', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(again.json).toMatchObject({ ok: true, status: 'BOOKED', ghlEventId: status.ghlEventId });
    expect(e22Sent()).toBe(sentBefore);
    s.evidence.gate('GHL-lost-ack', `${LABEL}: a lost acknowledgement plus a cloud restart was reconciled by a read with no duplicate`, true, { ghl_event_id: status.ghlEventId });
  }, 120_000);

  it('marks a write UNKNOWN when GHL is down, never re-sends it, and resolves it by a read after recovery', async () => {
    const lead = leads['down']!;
    expect((await syncLead(lead, 'e2e-sync-down', { display_name: 'Synthetic Buyer Down', email: 'synthetic-down@example.com' })).status).toBe(200);
    await g.drain();
    await waitUntil('down SYNCED', async () => (await leadView(lead)).status === 'SYNCED');
    const slot = await firstSlot(lead);
    const sentBefore = e22Sent();
    // GHL applies the create and answers 500.
    g.fake.inject({ kind: 'status-after-apply', status: 500 }, { endpoint: 'E-22' });
    const r = await api('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'e2e-book-down', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(r.status).toBe(202);
    expect(r.json.error.code).toBe('BOOKING_UNKNOWN');
    expect(e22Sent()).toBe(sentBefore + 1);

    // GHL is now down altogether: reads answer PROVIDER_UNAVAILABLE and the row stays UNKNOWN across sweeps.
    await g.fake.refuseConnections();
    const avail = await api('GET', `${dA()}/availability?lead_id=${lead}`);
    expect(avail.status).toBe(503);
    expect(avail.json.error.code).toBe('PROVIDER_UNAVAILABLE');
    const due = "UPDATE ghl_operations SET next_reconcile_at = now() WHERE kind = 'APPOINTMENT_CREATE' AND state = 'UNKNOWN'";
    for (let i = 0; i < 3; i++) {
      await s.t.cloud.db.query(due);
      await g.runner.tick();
    }
    await g.restart();
    for (let i = 0; i < 3; i++) {
      await s.t.cloud.db.query(due);
      await g.runner.tick();
    }
    const unknown = (await api('GET', `${dA()}/bookings?request_id=e2e-book-down`)).json.bookings[0];
    expect(unknown.state).toBe('UNKNOWN');
    // The same request while unknown sends nothing either.
    const repeat = await api('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'e2e-book-down', slot_start: slot, approval_ref: `operator approval (${LABEL})` });
    expect(repeat.status).toBe(202);
    expect((await api('GET', `${dA()}/status`)).json.operations.unknown).toBeGreaterThanOrEqual(1);

    // Recovery: only a read resolves it; the write count stays 1.
    await g.fake.acceptConnections();
    await s.t.cloud.db.query(due);
    await g.drain();
    const resolved = await waitUntil('down BOOKED', async () => {
      const b = (await api('GET', `${dA()}/bookings?request_id=e2e-book-down`)).json.bookings[0];
      return b?.state === 'BOOKED' ? b : null;
    });
    expect(resolved.verified).toBe(true);
    expect(e22Sent()).toBe(sentBefore + 1);
    s.evidence.gate('GHL-down', `${LABEL}: a write during an outage stayed UNKNOWN, was never re-sent, and a read resolved it`, true, { ghl_event_id: resolved.ghlEventId });
  }, 120_000);

  it('answers NEEDS_CONTACT_INFO for a lead without phone or email and creates no contact', async () => {
    const before = g.fake.calls('E-09').length;
    const r = await syncLead(leads['nocontact']!, 'e2e-sync-nocontact');
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('NEEDS_CONTACT_INFO');
    await g.drain();
    expect((await leadView(leads['nocontact']!)).status).toBe('NEEDS_CONTACT_INFO');
    expect(g.fake.calls('E-09').length).toBe(before);
  });

  it('keeps a second dealership and location apart: dealership A staff cannot read, change, book or cancel B', async () => {
    const db = s.t.cloud.db;
    const cloud = s.t.cloud;
    // Tenant B with its own dealership, worker account, testmarket lead and sandbox location.
    const tenantB = await createTenant(cloud, 'Synthetic Tenant B');
    const dealerB = await createDealership(cloud, tenantB.tenant_id, 'Synthetic Bravo Autos', 'America/Chicago');
    const { device } = await pairTestDevice(s.t, dealerB.dealership_id);
    const accountB = await addTestAccount(s.t, device);
    const linkB = await linkLocation(dealerB.dealership_id, LOC_B, TOKEN_B, 'B');
    const leadB = 'lead_e2e_bravo_1';
    await db.query(
      `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
       VALUES ('msg_e2e_bravo_1', $1, $2, $3, 'thread-bravo-1', 'ext-bravo-1', 'IN', 'Is it available?', now())`,
      [tenantB.tenant_id, dealerB.dealership_id, accountB.account_id],
    );
    await db.query(
      `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, buyer_handle, first_external_message_id, first_message_body, status)
       VALUES ($1, $2, $3, $4, 'thread-bravo-1', 'listing-bravo-1', 'Synthetic Bravo Buyer', 'ext-bravo-1', 'Is it available?', 'NEW')`,
      [leadB, tenantB.tenant_id, dealerB.dealership_id, accountB.account_id],
    );
    const dB = `/v1/admin/ghl/dealerships/${dealerB.dealership_id}`;
    expect((await api('POST', `${dB}/leads/${leadB}/sync`, { request_id: 'e2e-sync-bravo', contact: { display_name: 'Synthetic Bravo Buyer', email: 'synthetic-bravo@example.com', provenance: { kind: 'staff' } } })).status).toBe(200);
    await g.drain();
    await waitUntil('bravo SYNCED', async () => (await api('GET', `${dB}/leads/${leadB}/sync`)).json.ghl.status === 'SYNCED');
    const slotB = (await api('GET', `${dB}/availability?lead_id=${leadB}`)).json.slots[0].start as string;
    const bookedB = await api('POST', `${dB}/leads/${leadB}/bookings`, { request_id: 'e2e-book-bravo', slot_start: slotB, approval_ref: `operator approval (${LABEL})` });
    expect(bookedB.json).toMatchObject({ ok: true, status: 'BOOKED' });
    expect(g.fake.eventsOf(LOC_B)).toHaveLength(1);

    await waitUntil('B opportunity in Appointment Booked', async () => {
      await g.drain();
      return [...g.fake.location(LOC_B).opportunities.values()].some((o) => o['pipelineStageId'] === configOf('B').stage_appointment_booked_id);
    });
    // Dealership A's tenant admin signs in.
    await createStaffUser(cloud, { tenantId: s.t.tenantId, email: 'admin-a@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-a1' });
    const tokenA = await staffLogin(g.url, 'admin-a@synthetic.test', 'synthetic-pass-a1');
    const asA = (method: string, p: string, body?: unknown) => staffCall(g.url, tokenA, method, p, body);
    // A sees its own dealership.
    expect((await asA('GET', `${dA()}/status`)).status).toBe(200);
    const writesBefore = g.fake.writes().length;
    // ... and nothing of B: read, change, sync, book, cancel all answer 404.
    const tries: [string, string, unknown?][] = [
      ['GET', `/v1/admin/ghl/links/${linkB}`],
      ['GET', `${dB}/status`],
      ['GET', `${dB}/availability?lead_id=${leadB}`],
      ['GET', `${dB}/bookings?lead_id=${leadB}`],
      ['GET', `${dB}/leads/${leadB}/sync`],
      ['PATCH', `/v1/admin/ghl/links/${linkB}`, { calendar_id: 'calE2eATest' }],
      ['POST', `/v1/admin/ghl/links/${linkB}/pause`, { reason: 'cross-tenant probe' }],
      ['PUT', `/v1/admin/ghl/links/${linkB}/credential`, { token: TOKEN_A }],
      ['GET', `/v1/admin/ghl/links/${linkB}/operations`],
      ['POST', `${dB}/leads/${leadB}/sync`, { request_id: 'e2e-cross-sync' }],
      ['POST', `${dB}/leads/${leadB}/bookings`, { request_id: 'e2e-cross-book', slot_start: slotB, approval_ref: 'cross-tenant probe' }],
      ['POST', `${dB}/appointments/${bookedB.json.ghlEventId}/cancel`, {}],
    ];
    for (const [method, p, body] of tries) {
      const r = await asA(method, p, body);
      expect(r.status, `${method} ${p}`).toBe(404);
    }
    // Through A's own dealership, B's lead and B's event are not found either.
    expect((await asA('POST', `${dA()}/leads/${leadB}/bookings`, { request_id: 'e2e-cross-book-2', slot_start: slotB, approval_ref: 'cross-tenant probe' })).status).not.toBe(200);
    expect((await asA('POST', `${dA()}/appointments/${bookedB.json.ghlEventId}/cancel`, {})).status).not.toBe(200);
    expect(g.fake.writes().length).toBe(writesBefore);
    const eventB = g.fake.eventsOf(LOC_B)[0]!;
    expect(eventB['appointmentStatus']).not.toBe('cancelled');
    // Every request to location B used B's token, and A's token was never used for B.
    expect(g.fake.requests.filter((r) => r.path.includes(LOC_B) || r.query['locationId'] === LOC_B).every((r) => r.tokenLocation === LOC_B)).toBe(true);
    const link = (await api('GET', `/v1/admin/ghl/links/${linkB}`)).json;
    expect(link.state).toBe('ACTIVE');
    expect(link.calendar_id).toBe(configOf('B').calendar_id);
    s.evidence.gate('GHL-isolation', `${LABEL}: dealership A staff got 404 for every read, change, booking and cancel of dealership B`, true, { tries: tries.length });
  }, 120_000);

  it('turns invalid credentials into a typed auth error with one request, no write and a plain-words status', async () => {
    g.fake.revokeToken(TOKEN_A);
    const seqBefore = g.fake.requests.length;
    const writesBefore = g.fake.writes().length;
    const r = await syncLead(leads['auth']!, 'e2e-sync-auth', { display_name: 'Synthetic Buyer Auth', email: 'synthetic-auth@example.com' });
    expect(r.status).toBe(200);
    await g.drain(20);
    for (let i = 0; i < 5; i++) await g.runner.tick();
    const tried = g.fake.requests.slice(seqBefore).filter((x) => x.tokenLocation === null || x.tokenLocation === LOC_A);
    const unauthorized = tried.filter((x) => x.status === 401);
    expect(unauthorized).toHaveLength(1);
    expect(tried).toHaveLength(1);
    expect(g.fake.writes().length).toBe(writesBefore);
    const view = await leadView(leads['auth']!);
    expect(view.status).not.toBe('SYNCED');
    const status = (await api('GET', `${dA()}/status`)).json;
    expect(status.connection.authErrors).toBeGreaterThanOrEqual(1);
    const auth = status.attention.find((a: { reason: string }) => a.reason === 'GHL_AUTH_REQUIRED');
    expect(auth.summary).toBe('The GHL token of this link no longer works; staff need to put a new one.');
    // Availability now answers a typed error without calling GHL again.
    const avail = await api('GET', `${dA()}/availability`);
    expect(avail.status).toBe(503);
    expect(g.fake.requests.length - seqBefore).toBe(1);
    const link = (await api('GET', `/v1/admin/ghl/links/${linkA}`)).json;
    expect(link.credentials.some((c: { state: string }) => c.state === 'INVALID')).toBe(true);
    expect(JSON.stringify(link)).not.toContain(TOKEN_A);
  }, 60_000);

  it('never called a messaging or automation endpoint and sent toNotify false on every appointment create', async () => {
    expect(g.fake.requests.length).toBeGreaterThan(0);
    // Issue #363: verifyLink's message-scope probe (a GET of an id no message has, answered 404) is the one allowed
    // conversations call here; no salesperson route is set on this slice, so no text (E-26) is ever sent.
    const probe = (r: { method: string; path: string }) => r.method === 'GET' && r.path === `/conversations/messages/${SCOPE_PROBE_MESSAGE_ID}`;
    expect(g.fake.requests.filter((r) => FORBIDDEN.test(r.path) && !probe(r))).toEqual([]);
    expect(g.fake.requests.filter((r) => r.endpoint === 'E-26')).toEqual([]);
    expect(g.fake.requests.filter((r) => r.endpoint === null)).toEqual([]);
    const creates = g.sent.filter((c) => c.endpoint === 'E-22');
    expect(creates.length).toBeGreaterThanOrEqual(4);
    for (const c of creates) expect((c.body as { toNotify?: unknown }).toNotify).toBe(false);
    expect(g.txCalls).toEqual([]);
    // No GHL token value reached the fake's log or any API answer we kept.
    expect(JSON.stringify(g.fake.requests)).not.toContain(TOKEN_A);
    s.evidence.gate('GHL-no-messaging', `${LABEL}: no conversations, messages, SMS, email, workflow or campaign call (only the read-only message-scope probe); toNotify false on every create`, true, {
      requests: g.fake.requests.length,
      appointment_creates: creates.length,
    });
  });
});
