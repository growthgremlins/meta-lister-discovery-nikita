// SIMULATED: the `conversation` stage of the live GHL verification tool (scripts/ghl/live-verify.ts, issue #364) run
// in-process against the localhost fake GHL and a local cloud data folder seeded here. It seeds a READY Facebook pilot
// account with posting on, its salesperson route, a lead on an in-stock vehicle, turns both D66 switches on for this
// process only, and drives draftConversationReply with the scripted (deterministic) model: an inquiry, two verified
// free times, the buyer's agreement, the ask for name and cell, the name and cell, the booking verified in that turn,
// and the exact confirmation. The report reads every GHL id back on its own. Then replay (zero new writes), the three
// drills (slot taken, link paused, invalid phone: no false confirmation), and cleanup by status (E-24). The test buyer's
// and the salesperson's phones come from files and never show in any output line or report (only the last 4 digits).
// No real GHL host, no real customer, no model call.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveVerify, type ToolResult } from '../scripts/ghl/live-verify-lib.js';
import { defaultConfig, type Cloud } from '../src/cloud/context.js';
import { openDb } from '../src/cloud/db/db.js';
import { runMigrations } from '../src/cloud/db/migrate.js';
import { createLink, updateLink } from '../src/cloud/ghl/links.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { createVehicle } from '../src/cloud/services/vehicles.js';
import { generateEd25519 } from '../src/shared/crypto.js';
import { solidPng } from './helpers/png.js';
import { FAST_TIMING } from './tools/fake-ghl-crm.js';
import { startFakeGhl, type FakeGhl } from './tools/fake-ghl.js';
import { configOf, e2eLocations, LOC_A, TOKEN_A } from './tools/ghl-e2e.js';

const ADMIN = 'lv-conv-admin@synthetic.test';
const RUN = 'lv-conv-abcd';
// Synthetic numbers in the 555-01xx fiction range (TEST FIXTURES). Only the last 4 digits may ever be printed.
const BUYER_PHONE = '+12145550142';
const NOTIFY_PHONE = '+12145550177';
const SALESPERSON = 'Founder B Testman';
const GHL_USER = 'usrFounderBTest01';
const CAL = configOf('A').calendar_id;

let fake: FakeGhl;
let dir: string;
let dataDir: string;
let keyFile: string;
let pit: string;
let buyerFile: string;
let notifyFile: string;
let linkId: string;
const lines: string[] = [];
const reports: string[] = [];

beforeAll(async () => {
  fake = await startFakeGhl({ locations: e2eLocations(), burstMax: 100_000 });
  fake.addUser(LOC_A, { id: GHL_USER, name: SALESPERSON });
  fake.location(LOC_A).calendars[0]!.teamMembers = [{ userId: GHL_USER }];
  dir = mkdtempSync(path.join(os.tmpdir(), 'ghl-live-conv-'));
  dataDir = path.join(dir, 'cloud-data');
  mkdirSync(dataDir);
  keyFile = path.join(dir, 'ghl.key');
  writeFileSync(keyFile, randomBytes(32).toString('base64'));
  pit = path.join(dir, 'ghl-a.env');
  writeFileSync(pit, `GHL_PIT=${TOKEN_A}\nGHL_LOCATION_ID=${LOC_A}\n`);
  buyerFile = path.join(dir, 'buyer-phone.txt');
  writeFileSync(buyerFile, '(214) 555-0142\n');
  notifyFile = path.join(dir, 'notify-phone.txt');
  writeFileSync(notifyFile, `${NOTIFY_PHONE}\n`);

  // The seed the operator's local cloud already has: a platform admin, a Chicago dealership with in-stock inventory, and
  // a production link to the location (the conversation stage turns the local copy into a sandbox TESTMARKET link).
  const db = await openDb({ kind: 'pglite', dataDir: path.join(dataDir, 'pglite') });
  await runMigrations(db);
  const cloud: Cloud = { db, config: defaultConfig(generateEd25519()) };
  const tenant = await createTenant(cloud, 'Synthetic Conversation Group');
  const admin = principalForUser(await createStaffUser(cloud, { tenantId: null, email: ADMIN, role: 'platform_admin', password: 'synthetic-pass-1' }));
  const d = await createDealership(cloud, tenant.tenant_id as string, 'Synthetic Alpha Motors', 'America/Chicago');
  await createVehicle(cloud, admin, {
    dealershipId: d.dealership_id as string,
    vin: '1M8GDM9AXKP364001',
    stockNumber: 'T364001',
    year: 2022,
    make: 'Toyota',
    model: 'Tacoma',
    trim: 'SR5',
    mileage: 31234,
    priceCents: 3_199_500,
    description: 'Synthetic vehicle for the live-verify conversation test.',
    photos: [{ contentType: 'image/png', bytes: solidPng(8, 6, [30, 90, 200]) }],
  });
  const a = await createLink(cloud, admin, { dealership_id: d.dealership_id as string, ghl_location_id: LOC_A, environment: 'production' });
  await updateLink(cloud, admin, a.link_id, configOf('A'));
  await db.query(`UPDATE ghl_location_links SET details = details || $2::jsonb WHERE link_id = $1`, [
    a.link_id,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 30 } }),
  ]);
  linkId = a.link_id;
  await db.close();
});

afterAll(async () => {
  // Nothing is ever deleted in GHL; no token and no full phone number ever left the process.
  if (fake) expect(fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  for (const text of [...lines, ...reports]) {
    expect(text).not.toContain(TOKEN_A);
    for (const digits of ['2145550142', '5550142', '2145550177', '5550177']) expect(text.replace(/\D/g, ' ')).not.toMatch(new RegExp(`\\b${digits}\\b`));
    expect(text).not.toContain('555-0142');
    expect(text).not.toContain('555-0177');
  }
  await fake?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function run(stage: string, extra: string[] = []): Promise<ToolResult & { out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const argv = [stage, '--data-dir', dataDir, '--key-file', keyFile, '--pit-file', pit, '--link', linkId, '--admin-email', ADMIN, '--simulator-url', fake.url, ...extra];
  const r = await liveVerify(argv, { out: (l) => (out.push(l), lines.push(l)), err: (l) => (err.push(l), lines.push(l)) }, { timing: FAST_TIMING, settleTimeoutMs: 5_000 });
  if (r.report) reports.push(JSON.stringify(r.report));
  return { ...r, out, err };
}

const confirm = ['--i-confirm-no-workflows', '--confirm-location', LOC_A];
const route = ['--salesperson-name', SALESPERSON, '--calendar-id', CAL, '--ghl-user-id', GHL_USER, '--appointment-minutes', '30'];
const files = () => ['--notify-phone-file', notifyFile, '--buyer-phone-file', buyerFile];
const count = (endpoint: string) => fake.requests.filter((r) => r.endpoint === endpoint && r.status !== null && r.status >= 200 && r.status < 300).length;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let report: any;

describe('scripts/ghl/live-verify.ts conversation (SIMULATED, issue #364)', () => {
  it('refuses without the phone files, a phone file in the repo, the typed location, or a run id the name check would refuse', async () => {
    expect((await run('read')).code).toBe(0);
    const before = fake.requests.filter((r) => r.method !== 'GET').length;
    const noBuyer = await run('conversation', [...confirm, ...route, '--run-id', RUN, '--notify-phone-file', notifyFile]);
    expect(noBuyer.code).toBe(2);
    expect(noBuyer.err.join('\n')).toContain('--buyer-phone-file');
    const inRepo = path.join(process.cwd(), 'test', `.tmp-buyer-${process.pid}.txt`);
    writeFileSync(inRepo, `${BUYER_PHONE}\n`);
    try {
      const r = await run('conversation', [...confirm, ...route, '--run-id', RUN, '--notify-phone-file', notifyFile, '--buyer-phone-file', inRepo]);
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toContain('PHONE_FILE_IN_REPO');
    } finally {
      rmSync(inRepo, { force: true });
    }
    expect((await run('conversation', ['--i-confirm-no-workflows', ...route, '--run-id', RUN, ...files()])).err.join('\n')).toContain('NEEDS_CONFIRM_LOCATION');
    expect((await run('conversation', [...confirm, ...route, '--run-id', 'lv-conv-0042', ...files()])).err.join('\n')).toContain('BAD_RUN_ID');
    expect(fake.requests.filter((r) => r.method !== 'GET').length).toBe(before);
  });

  it('happy path: two verified times, agree, name and cell, one verified booking on the route calendar and user, the exact confirmation, one SMS', async () => {
    const e22 = count('E-22');
    const e26 = count('E-26');
    const reportFile = path.join(dir, 'conversation.json');
    const r = await run('conversation', [...confirm, ...route, '--run-id', RUN, ...files(), '--report', reportFile]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    report = r.report;
    expect(report).toMatchObject({ label: 'SIMULATED', stage: 'conversation', run_id: RUN, target: 'SIMULATED', model: 'SCRIPTED', outcome: 'PASSED', conversation: 'RUN_NOW' });
    expect(Object.values(report.checks).every((v) => v === true)).toBe(true);
    expect(report.link_local).toMatchObject({ environment: 'sandbox', write_mode: 'TESTMARKET', state: 'ACTIVE' });
    expect(report.switches).toEqual({ META_LISTER_GHL_PILOT_LEADS: 'enabled', META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES: 'enabled' });

    // The transcript: the offer names only free times GHL listed; the agreement holds; the ask; the confirmation.
    const turns = report.turns as { step: string; buyer: string; result: string; reply?: string }[];
    expect(turns.map((t) => [t.step, t.result])).toEqual([
      ['inquiry', 'draft'],
      ['agree', 'draft'],
      ['name_and_phone', 'draft'],
    ]);
    expect(report.offered_slots.every((s: { listed_by_ghl: boolean }) => s.listed_by_ghl)).toBe(true);
    expect(turns[1]!.reply).toMatch(/full name and cell/);
    expect(turns.map((t) => t.buyer).join('\n')).toContain('•••0142');

    expect(report.contact).toMatchObject({ name: `Dreidas TEST ${RUN}`, phone: '•••0142', read_back: 'E-08' });
    expect(report.contact.tags).toEqual(expect.arrayContaining(['Dreidas Marketplace', `Marketplace - ${SALESPERSON}`]));
    expect(report.opportunity).toMatchObject({ stage_name: 'Appointment Booked', pipeline_id: configOf('A').pipeline_id, read_back: 'E-16' });
    expect(report.appointment).toMatchObject({ calendar_id: CAL, assigned_user_id: GHL_USER, state: 'BOOKED', verified: true, read_back: 'E-23', status: 'confirmed' });
    expect(report.confirmation.text).toBe(turns[2]!.reply);
    expect(report.confirmation.text).toContain(report.appointment.start_local_words);
    expect(report.salesperson_notify).toMatchObject({ state: 'DELIVERED', read_back: 'E-27', delivery_status: 'delivered', to_phone: '•••0177' });
    expect(report.salesperson_notify.message_id).toBeTruthy();
    expect(report.availability).toMatchObject({ calendar_id: CAL, timezone: 'America/Chicago' });
    expect(report.availability.slots.length).toBeGreaterThan(0);

    // Exactly one appointment create and exactly one SMS in GHL.
    expect(count('E-22') - e22).toBe(1);
    expect(count('E-26') - e26).toBe(1);
    expect(fake.messagesOf(LOC_A)).toHaveLength(1);
    const event = fake.eventsOf(LOC_A).find((e) => e['id'] === report.appointment.ghl_event_id)!;
    expect(event).toMatchObject({ calendarId: CAL, assignedUserId: GHL_USER });
    expect(JSON.parse(readFileSync(reportFile, 'utf8')).run_id).toBe(RUN);
  });

  it('replay: the same booking turn again makes zero GHL writes and no second appointment (operation ledger counts before and after)', () => {
    expect(report.replay).toMatchObject({ ghl_writes_sent: 0, same_appointment: true });
    expect(report.replay.operations_after).toEqual(report.replay.operations_before);
  });

  it('drills: slot taken, link paused and invalid phone each end with no false confirmation and no appointment', () => {
    const drills = Object.fromEntries((report.drills as { name: string; false_confirmation: boolean; appointments_created: number; passed: boolean }[]).map((d) => [d.name, d]));
    expect(Object.keys(drills).sort()).toEqual(['invalid-phone', 'link-paused', 'slot-taken']);
    for (const d of Object.values(drills) as { false_confirmation: boolean; appointments_created: number; passed: boolean }[]) {
      expect(d).toMatchObject({ false_confirmation: false, appointments_created: 0, passed: true });
    }
    expect(report.drills_passed).toBe(true);
    expect(fake.eventsOf(LOC_A).filter((e) => String(e['appointmentStatus']) !== 'cancelled')).toHaveLength(1);
    expect(fake.messagesOf(LOC_A)).toHaveLength(1);
  });

  it('a second run of the same run id books nothing new and does not claim a pass it did not see', async () => {
    const e22 = count('E-22');
    const e26 = count('E-26');
    const again = await run('conversation', [...confirm, ...route, '--run-id', RUN, ...files()]);
    const a = again.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(a.appointment.id).toBe(report.appointment.id);
    expect(count('E-22')).toBe(e22);
    expect(count('E-26')).toBe(e26);
    // The conversation (and so the confirmation) happened in the earlier run: every other check holds, but no pass.
    expect(a).toMatchObject({ conversation: 'BOOKED_IN_AN_EARLIER_RUN', outcome: 'PASSED_EXCEPT_CONFIRMATION', confirmation: null });
    expect(a.checks.confirmation).toBe('NOT_SEEN_THIS_RUN');
    expect(again.code).toBe(1);
    expect(again.out.join(' ')).toContain('Not a pass');
  });

  it('GHL keeps tags in lower case: the contact check compares them without case (live run 2026-12-08)', async () => {
    const contact = fake.location(LOC_A).contacts.get(report.contact.id)!;
    const tags = contact['tags'];
    contact['tags'] = (tags as string[]).map((t) => t.toLowerCase());
    try {
      const r = await run('conversation', [...confirm, ...route, '--run-id', RUN, ...files()]);
      const a = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(a.contact.tags).toEqual(expect.arrayContaining(['dreidas marketplace', `marketplace - ${SALESPERSON.toLowerCase()}`]));
      expect(a.checks.contact).toBe(true);
      expect(a.salesperson_notify).toMatchObject({ state: 'DELIVERED' });
    } finally {
      contact['tags'] = tags;
    }
  });

  it('an appointment GHL reads back without an assigned user fails the check (AC2: assigned to the salesperson)', async () => {
    const event = fake.eventsOf(LOC_A).find((e) => e['id'] === report.appointment.ghl_event_id)!;
    const assigned = event['assignedUserId'];
    delete event['assignedUserId'];
    try {
      const e22 = count('E-22');
      const r = await run('conversation', [...confirm, ...route, '--run-id', RUN, ...files()]);
      const a = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(a.appointment).toMatchObject({ assigned_user_id: null, assigned_user_echoed: false });
      expect(a.checks.appointment).toBe(false);
      expect(a.outcome).toBe('FAILED');
      expect(r.code).toBe(1);
      expect(count('E-22')).toBe(e22);
    } finally {
      event['assignedUserId'] = assigned;
    }
  });

  it('cleanup cancels this run\'s appointment by status (E-24) and reads it back; nothing is deleted', async () => {
    const r = await run('cleanup', [...confirm, '--run-id', RUN]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const c = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(c.cancelled).toEqual([expect.objectContaining({ appointment_id: report.appointment.id, ghl_event_id: report.appointment.ghl_event_id, status: 'CANCELLED', read_back: { status: 'cancelled', exists: true } })]);
    expect(c.ghl_writes_sent).toEqual({ 'E-24': 1 });
    expect(String(fake.eventsOf(LOC_A).find((e) => e['id'] === report.appointment.ghl_event_id)!['appointmentStatus'])).toBe('cancelled');
  });
});
