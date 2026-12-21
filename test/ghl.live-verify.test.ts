// SIMULATED: the live GHL verification tool (scripts/ghl/live-verify.ts, task ghl-5, owner decisions D32 and D33)
// run in-process against the localhost fake GHL and a local cloud data folder seeded here. Each stage in order (read,
// arm, crm-write, booking, cleanup, off), and every gate: missing flags, the typed location, SYNTHETIC_ONLY, a published
// workflow, a foreign appointment, a sandbox TESTMARKET link, a running cloud, a PIT file inside the repo or for another
// location. The token in the PIT file never shows in any output line or report. No real GHL host, no real customer.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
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
import { generateEd25519 } from '../src/shared/crypto.js';
import { FAST_TIMING } from './tools/fake-ghl-crm.js';
import { startFakeGhl, type FakeGhl } from './tools/fake-ghl.js';
import { configOf, e2eLocations, LOC_A, LOC_B, TOKEN_A, TOKEN_B } from './tools/ghl-e2e.js';

const ADMIN = 'lv-admin@synthetic.test';
let fake: FakeGhl;
let dir: string;
let dataDir: string;
let keyFile: string;
let pitA: string;
let pitB: string;
let linkA: string;
let linkB: string;
const lines: string[] = [];
const reports: string[] = [];

beforeAll(async () => {
  fake = await startFakeGhl({ locations: e2eLocations(), burstMax: 100_000 });
  dir = mkdtempSync(path.join(os.tmpdir(), 'ghl-live-verify-'));
  dataDir = path.join(dir, 'cloud-data');
  mkdirSync(dataDir);
  keyFile = path.join(dir, 'ghl.key');
  writeFileSync(keyFile, randomBytes(32).toString('base64'));
  // Both PIT file forms: KEY=VALUE lines with comments, and the bare token.
  pitA = path.join(dir, 'ghl-a.env');
  writeFileSync(pitA, `# synthetic test token (TEST FIXTURE)\n\nGHL_PIT="${TOKEN_A}"\nGHL_LOCATION_ID=${LOC_A}\n`);
  pitB = path.join(dir, 'ghl-b.txt');
  writeFileSync(pitB, `${TOKEN_B}\n`);

  // The seed: one platform admin, two synthetic dealerships; A is a production link (the pilot's shape), B a sandbox
  // link that takes testmarket leads.
  const db = await openDb({ kind: 'pglite', dataDir: path.join(dataDir, 'pglite') });
  await runMigrations(db);
  const cloud: Cloud = { db, config: defaultConfig(generateEd25519()) };
  const tenant = await createTenant(cloud, 'Synthetic Live Verify Group');
  const admin = principalForUser(await createStaffUser(cloud, { tenantId: null, email: ADMIN, role: 'platform_admin', password: 'synthetic-pass-1' }));
  await createStaffUser(cloud, { tenantId: tenant.tenant_id as string, email: 'lv-tenant-admin@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-1' });
  const dA = await createDealership(cloud, tenant.tenant_id as string, 'Synthetic Alpha Motors');
  const dB = await createDealership(cloud, tenant.tenant_id as string, 'Synthetic Bravo Autos');
  const a = await createLink(cloud, admin, { dealership_id: dA.dealership_id as string, ghl_location_id: LOC_A, environment: 'production' });
  await updateLink(cloud, admin, a.link_id, configOf('A'));
  await db.query(`UPDATE ghl_location_links SET details = details || $2::jsonb WHERE link_id = $1`, [
    a.link_id,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 30 } }),
  ]);
  const b = await createLink(cloud, admin, { dealership_id: dB.dealership_id as string, ghl_location_id: LOC_B, environment: 'sandbox' });
  await updateLink(cloud, admin, b.link_id, { ...configOf('B'), write_mode: 'TESTMARKET' });
  linkA = a.link_id;
  linkB = b.link_id;
  await db.close();
});

afterAll(async () => {
  // Across the whole suite: nothing is ever deleted in GHL, and the token never left the process.
  if (fake) expect(fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  for (const text of [...lines, ...reports]) {
    expect(text).not.toContain(TOKEN_A);
    expect(text).not.toContain(TOKEN_B);
  }
  await fake?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function run(stage: string, extra: string[] = [], opts: { link?: string; pit?: string; settleTimeoutMs?: number } = {}): Promise<ToolResult & { out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const argv = [stage, '--data-dir', dataDir, '--key-file', keyFile, '--pit-file', opts.pit ?? pitA, '--link', opts.link ?? linkA, '--admin-email', ADMIN, '--simulator-url', fake.url, ...extra];
  const r = await liveVerify(argv, { out: (l) => (out.push(l), lines.push(l)), err: (l) => (err.push(l), lines.push(l)) }, { timing: FAST_TIMING, settleTimeoutMs: opts.settleTimeoutMs ?? 5_000 });
  if (r.report) reports.push(JSON.stringify(r.report));
  return { ...r, out, err };
}

const writes = () => fake.requests.filter((r) => r.method !== 'GET' && !(r.method === 'POST' && r.endpoint === 'E-07'));
const confirm = ['--i-confirm-no-workflows', '--confirm-location', LOC_A];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let readReport: any;
let runId: string;

describe('scripts/ghl/live-verify.ts against the fake (SIMULATED)', () => {
  it('refuses bad arguments, a token on the command line, a PIT file in the repo or for another location, and a running cloud', async () => {
    expect((await liveVerify([], { out: () => {}, err: (l) => lines.push(l) })).code).toBe(2);
    expect((await run('read', ['--token', TOKEN_A])).code).toBe(2);
    const loose = await run('read', [TOKEN_A]);
    expect(loose.code).toBe(2);
    expect(loose.err.join('\n')).toContain('--pit-file');

    const inRepo = path.join(process.cwd(), 'test', `.tmp-pit-${process.pid}.env`);
    writeFileSync(inRepo, `GHL_PIT=${TOKEN_A}\n`);
    try {
      const r = await run('read', [], { pit: inRepo });
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toContain('PIT_FILE_IN_REPO');
    } finally {
      rmSync(inRepo, { force: true });
    }

    const before = fake.requests.length;
    const wrongLoc = path.join(dir, 'ghl-wrong.env');
    writeFileSync(wrongLoc, `GHL_PIT=${TOKEN_A}\nGHL_LOCATION_ID=${LOC_B}\n`);
    const mismatch = await run('read', [], { pit: wrongLoc });
    expect(mismatch.code).toBe(3);
    expect(mismatch.err.join('\n')).toContain('PIT_LOCATION_MISMATCH');

    // Another live process holds the data folder (the parent of this test process stands in for a running cloud).
    const pidFile = path.join(dataDir, 'cloud.pid');
    writeFileSync(pidFile, String(process.ppid));
    try {
      const busy = await run('read');
      expect(busy.code).toBe(3);
      expect(busy.err.join('\n')).toContain('CLOUD_RUNNING');
    } finally {
      rmSync(pidFile, { force: true });
    }
    expect(fake.requests.length).toBe(before);
  });

  it('read: stores the token from the file, maps the pipeline, stages and calendar, reads slots and workflows, probes permissions, writes nothing', async () => {
    const before = writes().length;
    const reportFile = path.join(dir, 'read-report.json');
    const r = await run('read', ['--report', reportFile]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    readReport = r.report;
    expect(readReport.label).toBe('SIMULATED');
    expect(readReport.credential.action).toBe('STORED');
    expect(readReport.location).toMatchObject({ id: LOC_A, timezone: 'America/Chicago' });
    expect(readReport.pipeline).toMatchObject({ id: configOf('A').pipeline_id, name: 'Synthetic Marketplace Leads', found: true });
    expect(readReport.pipeline.stages.map((s: { name: string; found: boolean }) => [s.name, s.found])).toEqual([
      ['New Lead', true],
      ['Engaged', true],
      ['Appointment Booked', true],
      ['Appointment Completed', true],
    ]);
    expect(readReport.calendar).toMatchObject({ id: configOf('A').calendar_id, name: 'Synthetic Test Drive (TEST)', found: true });
    expect(readReport.lead_ref_field.found).toBe(true);
    expect(readReport.free_slots.slots.length).toBeGreaterThan(0);
    expect(readReport.booking_settings).toEqual({ duration_min: 30, min_lead_minutes: 120, max_days_ahead: 7 });
    expect(readReport.workflows).toEqual({ status: 'CHECKED', total: 0, not_draft: [] });
    const probe = Object.fromEntries(readReport.permission_probe.map((p: { endpoint: string; status: string }) => [p.endpoint, p.status]));
    for (const e of ['E-04', 'E-05', 'E-06', 'E-14', 'E-15', 'E-19', 'E-20', 'E-21', 'E-25']) expect(probe[e]).toBe('OK');
    expect(probe['E-22']).toMatch(/^NOT_PROBED_WRITE/);
    // ghl-7: the E-15 probe sends the v3 camelCase names LIVE GHL accepts, and nothing was refused.
    const e15 = fake.requests.filter((q) => q.endpoint === 'E-15').at(-1)!;
    expect(e15.version).toBe('v3');
    expect(e15.status).toBe(200);
    expect(e15.query).toEqual({ locationId: LOC_A, pipelineId: configOf('A').pipeline_id, contactId: 'dreidasProbeNoContact', limit: '1' });
    expect(readReport.ghl_refusals).toEqual([]);
    expect(readReport.d33).toHaveLength(9);
    expect(readReport.ghl_writes_sent).toEqual({});
    expect(writes().length).toBe(before);
    expect(JSON.parse(readFileSync(reportFile, 'utf8')).label).toBe('SIMULATED');

    // Run again: the stored token is the file's, nothing is stored again.
    const again = await run('read');
    expect(again.report!['credential']).toMatchObject({ action: 'MATCHED_STORED' });
  });

  it('read: a workflow list GHL refuses is NOT_CHECKED, never a guess', async () => {
    fake.inject({ kind: 'status-before-apply', status: 403 }, { endpoint: 'E-25', times: 10 });
    try {
      const r = await run('read');
      expect(r.code).toBe(0);
      expect(r.report!['workflows']).toEqual({ status: 'NOT_CHECKED', reason: 'FORBIDDEN' });
    } finally {
      fake.clearFaults();
    }
  });

  it('read: a probe GHL refuses shows the HTTP status and GHL\'s message array, scrubbed of any address, number or token', async () => {
    // The live 422 shape (2026-11-13), plus one message that carries what the report must never show.
    const message = [
      'property location_id should not exist',
      'locationId should not be empty',
      `contact jane.roe@example.com +1 (312) 555-0199 refused for ${TOKEN_A}`,
    ];
    fake.inject({ kind: 'status-before-apply', status: 422, body: { statusCode: 422, message, error: 'Unprocessable Entity' } }, { endpoint: 'E-15', times: 1 });
    try {
      const r = await run('read');
      expect(r.code).toBe(0);
      const scrubbed = ['property location_id should not exist', 'locationId should not be empty', 'contact [email] [number] refused for [redacted]'];
      const probe = (r.report!['permission_probe'] as { endpoint: string }[]).find((p) => p.endpoint === 'E-15');
      expect(probe).toEqual({ endpoint: 'E-15', status: 'REJECTED', http_status: 422, messages: scrubbed });
      expect(r.report!['ghl_refusals']).toEqual([{ endpoint: 'E-15', kind: 'REJECTED', http_status: 422, messages: scrubbed, count: 1 }]);
      expect(r.out).toContain(`GHL refused E-15: REJECTED, HTTP 422: ${JSON.stringify(scrubbed)}`);
      const text = [...r.out, ...r.err, JSON.stringify(r.report)].join('\n');
      expect(text).not.toContain('jane.roe');
      expect(text).not.toContain('555-0199');
    } finally {
      fake.clearFaults();
    }
  });

  it('crm-write refuses without --i-confirm-no-workflows, without or with a wrong --confirm-location, and while the link is OFF', async () => {
    const before = writes().length;
    const noFlag = await run('crm-write', ['--confirm-location', LOC_A]);
    expect(noFlag.code).toBe(3);
    expect(noFlag.err.join('\n')).toContain('NEEDS_CONFIRM_NO_WORKFLOWS');
    const noLoc = await run('crm-write', ['--i-confirm-no-workflows']);
    expect(noLoc.err.join('\n')).toContain('NEEDS_CONFIRM_LOCATION');
    const wrongLoc = await run('crm-write', ['--i-confirm-no-workflows', '--confirm-location', LOC_B]);
    expect(wrongLoc.err.join('\n')).toContain('CONFIRM_LOCATION_MISMATCH');
    const off = await run('crm-write', confirm);
    expect(off.code).toBe(3);
    expect(off.err.join('\n')).toContain('NOT_SYNTHETIC_ONLY');
    expect(writes().length).toBe(before);
  });

  it('arm needs the typed location, then sets SYNTHETIC_ONLY without any GHL request', async () => {
    const n = fake.requests.length;
    expect((await run('arm')).err.join('\n')).toContain('NEEDS_CONFIRM_LOCATION');
    const r = await run('arm', ['--confirm-location', LOC_A]);
    expect(r.code).toBe(0);
    expect(r.report).toMatchObject({ write_mode: 'SYNTHETIC_ONLY', changed: true });
    expect(fake.requests.length).toBe(n);
  });

  it('crm-write refuses while GHL lists a published workflow', async () => {
    fake.location(LOC_A).workflows = [
      { id: 'wfSynDraft', name: 'Synthetic draft', status: 'draft' },
      { id: 'wfSynLive', name: 'Synthetic published', status: 'published' },
    ];
    const before = writes().length;
    try {
      const r = await run('crm-write', confirm);
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toContain('WORKFLOWS_PUBLISHED');
      expect(writes().length).toBe(before);
    } finally {
      fake.location(LOC_A).workflows = [{ id: 'wfSynDraft', name: 'Synthetic draft', status: 'draft' }];
    }
  });

  it('refuses a sandbox TESTMARKET link: this tool writes only synthetic subjects on a SYNTHETIC_ONLY link', async () => {
    expect((await run('read', [], { link: linkB, pit: pitB })).code).toBe(0);
    const before = writes().length;
    const r = await run('crm-write', ['--i-confirm-no-workflows', '--confirm-location', LOC_B], { link: linkB, pit: pitB });
    expect(r.code).toBe(3);
    expect(r.err.join('\n')).toContain('TESTMARKET_LINK');
    expect(writes().length).toBe(before);
  });

  it('crm-write creates one Dreidas TEST contact (no phone) and one opportunity; a second run of the same id creates nothing', async () => {
    const r = await run('crm-write', [...confirm, '--run-id', 'lv-run-0001', '--email', 'dreidas-test-lv@example.com']);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    runId = r.report!['run_id'] as string;
    expect(runId).toBe('lv-run-0001');
    const report = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(report.contact).toMatchObject({ name: 'Dreidas TEST lv-run-0001', with_email: true });
    expect(report.opportunity).toMatchObject({ pipeline_id: configOf('A').pipeline_id, pipeline_name: 'Synthetic Marketplace Leads', stage_id: configOf('A').stage_new_lead_id, stage_name: 'New Lead' });
    expect(report.ghl_writes_sent['E-09']).toBe(1);
    expect(report.ghl_writes_sent['E-17']).toBe(1);
    const contact = [...fake.location(LOC_A).contacts.values()].find((c) => c['id'] === report.contact.id)!;
    expect(contact['phone'] ?? null).toBeNull();
    expect(String(contact['email'])).toMatch(/@example\.com$/);

    const again = await run('crm-write', [...confirm, '--run-id', 'lv-run-0001', '--email', 'dreidas-test-lv@example.com']);
    expect(again.code).toBe(0);
    expect((again.report as Record<string, any>).contact.id).toBe(report.contact.id); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(again.report!['ghl_writes_sent']).toEqual({});
  });

  it('booking books the one slot given, verifies it, sends toNotify false, and the repeated request sends nothing', async () => {
    const slot = readReport.free_slots.slots[1].start as string;
    const missing = await run('booking', [...confirm, '--run-id', runId]);
    expect(missing.code).toBe(2);
    const r = await run('booking', [...confirm, '--run-id', runId, '--slot', slot]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const report = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(report.appointment).toMatchObject({ status: 'BOOKED', verified_by_read_back: true, calendar_id: configOf('A').calendar_id, calendar_name: 'Synthetic Test Drive (TEST)', timezone: 'America/Chicago', duration_min: 30 });
    expect(Date.parse(report.appointment.start_iso)).toBe(Date.parse(slot));
    expect(report.appointment.start_iso).toMatch(/-0[56]:00$/);
    expect(report.appointment.start_local).toMatch(/ (CST|CDT)$/);
    expect(report.to_notify_sent).toEqual([false]);
    expect(report.duplicate_request).toEqual({ status: 'BOOKED', same_appointment: true, ghl_writes_sent: 0 });
    expect(report.ghl_writes_sent['E-22']).toBe(1);
    const events = fake.eventsOf(LOC_A);
    expect(events.filter((e) => e['id'] === report.appointment.ghl_event_id)).toHaveLength(1);

    // The whole stage again: the stored booking comes back, nothing is sent.
    const again = await run('booking', [...confirm, '--run-id', runId, '--slot', slot]);
    expect(again.code).toBe(0);
    expect(again.report!['ghl_writes_sent']).toEqual({});
    readReport.booked = report.appointment;
  });

  it('cleanup refuses an appointment this run did not book, then cancels its own by status and reads it back', async () => {
    const before = writes().length;
    const other = await run('cleanup', [...confirm, '--run-id', 'lv-run-other', '--appointment-id', readReport.booked.id]);
    expect(other.code).toBe(3);
    expect(other.err.join('\n')).toContain('NOT_THIS_RUN');
    const foreign = await run('cleanup', [...confirm, '--run-id', runId, '--appointment-id', 'apt_not_ours_0001']);
    expect(foreign.code).toBe(3);
    expect(foreign.err.join('\n')).toContain('NOT_THIS_RUN');
    expect(writes().length).toBe(before);

    const r = await run('cleanup', [...confirm, '--run-id', runId]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const report = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(report.cancelled).toEqual([{ appointment_id: readReport.booked.id, ghl_event_id: readReport.booked.ghl_event_id, status: 'CANCELLED', read_back: { status: 'cancelled', exists: true } }]);
    expect(report.left_in_place.contact_id).toBeTruthy();
    expect(report.left_in_place.opportunity_id).toBeTruthy();
    expect(report.ghl_writes_sent).toEqual({ 'E-24': 1 });
    const event = fake.eventsOf(LOC_A).find((e) => e['id'] === readReport.booked.ghl_event_id)!;
    expect(String(event['appointmentStatus'])).toBe('cancelled');
  });

  it('ghl-8: a booking left UNKNOWN by an unreadable read-back is resolved by re-running booking (reads only), then cleanup cancels it', async () => {
    const slot = readReport.free_slots.slots[2].start as string;
    // A run of its own: the booking stage's request id is one per run (live-verify-<run id>-book).
    const run2 = 'lv-run-ghl8-unknown';
    expect((await run('crm-write', [...confirm, '--run-id', run2])).code).toBe(0);
    // GHL stores the booking but every read-back answers 200 in a shape the parser does not know (the Stage 3 defect).
    fake.inject({ kind: 'status-before-apply', status: 200, body: { traceId: 'trace-unreadable' } }, { endpoint: 'E-23', times: 10_000 });
    const posts = fake.requests.filter((r) => r.endpoint === 'E-22').length;
    const first = await run('booking', [...confirm, '--run-id', run2, '--slot', slot], { settleTimeoutMs: 300 });
    expect(first.code).toBe(1);
    expect(first.err.join('\n')).toContain('BOOKING_UNKNOWN');
    expect(fake.requests.filter((r) => r.endpoint === 'E-22').length).toBe(posts + 1);
    const ours = fake.eventsOf(LOC_A).filter((e) => Date.parse(String(e['startTime'])) === Date.parse(slot));
    expect(ours).toHaveLength(1);
    fake.clearFaults();

    // The same run id and slot again: GHL holds the slot now (it is not listed), the open booking is read, never re-sent.
    const r = await run('booking', [...confirm, '--run-id', run2, '--slot', slot]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const report = r.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(report.appointment).toMatchObject({ status: 'BOOKED', verified_by_read_back: true, ghl_event_id: ours[0]!['id'] });
    expect(report.ghl_writes_sent).toEqual({});
    expect(report.duplicate_request).toEqual({ status: 'BOOKED', same_appointment: true, ghl_writes_sent: 0 });
    expect(fake.requests.filter((r) => r.endpoint === 'E-22').length).toBe(posts + 1);
    expect(fake.eventsOf(LOC_A).filter((e) => Date.parse(String(e['startTime'])) === Date.parse(slot))).toHaveLength(1);

    const c = await run('cleanup', [...confirm, '--run-id', run2]);
    expect(c.err).toEqual([]);
    expect(c.code).toBe(0);
    const cr = c.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(cr.cancelled).toEqual([{ appointment_id: report.appointment.id, ghl_event_id: ours[0]!['id'], status: 'CANCELLED', read_back: { status: 'cancelled', exists: true } }]);
    expect(cr.ghl_writes_sent).toEqual({ 'E-24': 1 });
  });

  it('off sets the write mode back to OFF; writes are refused again', async () => {
    const r = await run('off');
    expect(r.code).toBe(0);
    expect(r.report).toMatchObject({ write_mode: 'OFF', changed: true });
    const after = await run('crm-write', [...confirm, '--run-id', 'lv-run-0002']);
    expect(after.err.join('\n')).toContain('NOT_SYNTHETIC_ONLY');
  });

  it('a stage GHL refuses fails with exit 1 and its report shows HTTP 422 and GHL\'s message array (ghl-7)', async () => {
    expect((await run('arm', ['--confirm-location', LOC_A])).code).toBe(0);
    const message = ['property pipeline_id should not exist', 'property contact_id should not exist'];
    fake.inject({ kind: 'status-before-apply', status: 422, body: { statusCode: 422, message, error: 'Unprocessable Entity' } }, { endpoint: 'E-15', times: 10_000 });
    const reportFile = path.join(dir, 'refused-report.json');
    try {
      const r = await run('crm-write', [...confirm, '--run-id', 'lv-run-0003', '--report', reportFile]);
      expect(r.code).toBe(1);
      expect(r.err.join('\n')).toContain('OPPORTUNITY_FAILED');
      expect(r.err.some((l) => l.startsWith(`GHL refused E-15: REJECTED, HTTP 422`) && l.endsWith(JSON.stringify(message)))).toBe(true);
      expect(r.report).toMatchObject({ label: 'SIMULATED', stage: 'crm-write', outcome: 'FAILED', error_code: 'OPPORTUNITY_FAILED' });
      const refused = (r.report!['ghl_refusals'] as { endpoint: string }[]).filter((x) => x.endpoint === 'E-15');
      expect(refused).toEqual([expect.objectContaining({ endpoint: 'E-15', kind: 'REJECTED', http_status: 422, messages: message })]);
      // The opportunity was never created: no E-17 left the process.
      expect((r.report!['ghl_writes_sent'] as Record<string, number>)['E-17']).toBeUndefined();
      expect(JSON.parse(readFileSync(reportFile, 'utf8'))).toMatchObject({ outcome: 'FAILED', ghl_refusals: refused });
    } finally {
      fake.clearFaults();
      expect((await run('off')).code).toBe(0);
    }
  });
});
