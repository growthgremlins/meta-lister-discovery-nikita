// SIMULATED: the durable operation ledger (task ghl-2, spec 6 and 16.2) against the localhost fake GHL. T-G30 (one
// test per transition, the stale-attempt fence, re-arm rules), the crash after the HTTP call (a reset after apply, an
// afterSend hook that throws) and no duplicates under duplicate delivery, racing runners, 429, 401, timeouts and 5xx,
// counted from the fake's log.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../src/shared/http.js';
import type { CallOutcome } from '../src/cloud/ghl/client.js';
import { setCredential } from '../src/cloud/ghl/credentials.js';
import { AccessToken } from '../src/cloud/ghl/crypto.js';
import type { EndpointId } from '../src/cloud/ghl/endpoints.js';
import { DEFAULT_TIMING, moveOp, OpRearmRefused, prepareOp, resolveUnknownOp, type OpRow } from '../src/cloud/ghl/ledger.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { callForLink } from '../src/cloud/ghl/gateway.js';
import { ALPHA, ALPHA_TOKEN, AMBIGUOUS, HARNESS_LEASE_MS, NOT_SENT, openCrmHarness, outcomeText, SETUP_RESPONSE_TIMEOUT_MS, STRICT_LEASE_MS, type CrmHarness, type Lead } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  h.fake.searchLagMs = 0;
  h.fake.duplicateLagMs = 0;
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  await h?.close();
});

const contactsWith = (phone: string) => [...h.fake.location(ALPHA).contacts.values()].filter((c) => c['phone'] === phone);
const createsFor = (phone: string) => {
  const ids = new Set(contactsWith(phone).map((c) => String(c['id'])));
  return h.fake.writes({ endpoint: 'E-09' }).filter((w) => w.objectId && ids.has(w.objectId));
};
const e09Since = (from: number) => h.fake.requests.slice(from).filter((r) => r.endpoint === 'E-09');
const contactOp = async (linkId: string) => (await h.ops(linkId, 'CONTACT_CREATE'))[0]!;
const syncStatus = async (linkId: string, leadId: string) =>
  (await h.db.one<{ status: string }>('SELECT status FROM ghl_lead_sync WHERE link_id = $1 AND lead_id = $2', [linkId, leadId]))?.status;
const audits = (target: string) => h.db.query<{ action: string; data: Record<string, unknown> }>('SELECT action, data FROM audit_events WHERE target = $1 ORDER BY at', [target]);
const onlyE09 = (e: EndpointId) => e === 'E-09';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** After a 429 the local limiter pauses the link's bucket for the whole window (10 s on the fake); tests skip the wait. */
const endRatePause = (linkId: string) => h.db.query('UPDATE ghl_rate_buckets SET paused_until = NULL, used = 0 WHERE link_id = $1', [linkId]);

async function setup(): Promise<{ link: LinkRow; lead: Lead; phone: string }> {
  const d = await h.dealer();
  const link = await h.link(d);
  const lead = await h.lead(d);
  return { link, lead, phone: h.phone() };
}

describe('T-G30 the 16.2 transitions', () => {
  it('PREPARED -> SENT (attempt 1, executor, lease) -> ACKNOWLEDGED -> CONFIRMED by the read-back', async () => {
    const s = await setup();
    const seen: OpRow[] = [];
    await h.sync(s.lead, { phoneE164: s.phone });
    expect((await contactOp(s.link.link_id)).state).toBe('PREPARED');
    const r = h.runner({
      executorId: 'exec-test-1',
      hooks: {
        afterSend: async (op) => {
          if (op.kind === 'CONTACT_CREATE') seen.push((await h.db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [op.ghl_op_id]))!);
        },
      },
    });
    await h.drain(r);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ state: 'SENT', attempt_no: 1, executor_id: 'exec-test-1' });
    expect(seen[0]!.sent_lease_until).not.toBeNull();
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'CONFIRMED', attempt_no: 1, not_sent_retries: 0, http_status: 201 });
    expect(op.sent_lease_until).toBeNull();
    expect(op.finished_at).not.toBeNull();
    expect(createsFor(s.phone)).toHaveLength(1);
  });

  it('SENT -> PREPARED on NOT_SENT with backoff 1 s, 5 s, 30 s, 2 min, 10 min; the 6th attempt is REJECTED (GHL_NOT_SENT_EXHAUSTED)', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.stub(onlyE09, NOT_SENT, 6);
    const r = h.runner({ timing: { notSentBackoffMs: DEFAULT_TIMING.notSentBackoffMs, maxNotSentRetries: DEFAULT_TIMING.maxNotSentRetries } });
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      await r.tick();
      const op = await contactOp(s.link.link_id);
      expect(op).toMatchObject({ state: 'PREPARED', attempt_no: attempt, not_sent_retries: attempt, failure_reason: 'NOT_SENT:ECONNREFUSED' });
      const d = await h.db.one<{ ms: number }>('SELECT EXTRACT(EPOCH FROM (available_at - updated_at)) * 1000 AS ms FROM ghl_operations WHERE ghl_op_id = $1', [op.ghl_op_id]);
      delays.push(Math.round(Number(d!.ms) / 100) * 100);
      await h.db.query('UPDATE ghl_operations SET available_at = now() WHERE ghl_op_id = $1', [op.ghl_op_id]);
    }
    expect(delays).toEqual([1000, 5000, 30000, 120000, 600000]);
    await r.tick();
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'REJECTED', attempt_no: 6, failure_reason: 'NOT_SENT_EXHAUSTED' });
    expect(await h.attention(s.link.link_id, 'GHL_NOT_SENT_EXHAUSTED')).toHaveLength(1);
    expect(await syncStatus(s.link.link_id, s.lead.leadId)).toBe('FAILED');
    expect(contactsWith(s.phone)).toEqual([]);
  });

  it('SENT -> PREPARED on 429, not counted against the not-sent budget; the next attempt creates once', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-09', times: 1 });
    const r = h.runner();
    await r.tick();
    let op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'PREPARED', attempt_no: 1, not_sent_retries: 0, failure_reason: 'RATE_LIMITED', http_status: 429 });
    // While the limiter's pause lasts, nothing is sent (the claim is refused locally, uncounted).
    await h.db.query('UPDATE ghl_operations SET available_at = now() WHERE ghl_op_id = $1', [op.ghl_op_id]);
    const before = h.fake.requests.length;
    await r.tick();
    expect(e09Since(before)).toEqual([]);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'PREPARED', attempt_no: 1, not_sent_retries: 0 });
    await endRatePause(s.link.link_id);
    await h.db.query('UPDATE ghl_operations SET available_at = now() WHERE ghl_op_id = $1', [op.ghl_op_id]);
    await h.drain(r);
    op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'CONFIRMED', attempt_no: 2, not_sent_retries: 0 });
    expect(createsFor(s.phone)).toHaveLength(1);
  });

  it('SENT -> PREPARED on 401 (AUTH_FAILED, credential INVALID, GHL_AUTH_REQUIRED); nothing is sent until a new token, then one create', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'status-before-apply', status: 401, body: { statusCode: 401, message: 'Invalid JWT' } }, { endpoint: 'E-09', times: 1 });
    const r = h.runner();
    await r.tick();
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'PREPARED', failure_reason: 'AUTH_FAILED', http_status: 401, not_sent_retries: 0 });
    expect(await h.attention(s.link.link_id, 'GHL_AUTH_REQUIRED')).toHaveLength(1);
    const before = h.fake.requests.length;
    for (let i = 0; i < 4; i++) {
      await pause(3);
      await r.tick();
    }
    expect(e09Since(before)).toEqual([]);
    expect((await contactOp(s.link.link_id)).state).toBe('PREPARED');
    await setCredential(h.t.cloud, h.t.admin, s.link.link_id, new AccessToken(ALPHA_TOKEN));
    await h.drain(r);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'CONFIRMED' });
    expect(createsFor(s.phone)).toHaveLength(1);
  });

  it('SENT -> REJECTED on 403 (GHL_OP_REJECTED), on 404 (GHL_CONFIG_DRIFT) and on any other 4xx', async () => {
    const cases: { status: number; reason: string; attention: string }[] = [
      { status: 403, reason: 'FORBIDDEN', attention: 'GHL_OP_REJECTED' },
      { status: 404, reason: 'NOT_FOUND', attention: 'GHL_CONFIG_DRIFT' },
      { status: 422, reason: 'HTTP_422', attention: 'GHL_OP_REJECTED' },
    ];
    for (const c of cases) {
      const s = await setup();
      await h.sync(s.lead, { phoneE164: s.phone });
      h.fake.inject({ kind: 'status-before-apply', status: c.status, body: { statusCode: c.status, message: 'refused' } }, { endpoint: 'E-09', times: 1 });
      await h.drain(h.runner());
      const op = await contactOp(s.link.link_id);
      expect(op, String(c.status)).toMatchObject({ state: 'REJECTED', failure_reason: c.reason, attempt_no: 1 });
      expect(await h.attention(s.link.link_id, c.attention), String(c.status)).toHaveLength(1);
      expect(await syncStatus(s.link.link_id, s.lead.leadId)).toBe('FAILED');
      expect(contactsWith(s.phone)).toEqual([]);
    }
  });

  it('SENT -> UNKNOWN on a timeout (never re-sent; reads only); an operator confirms it absent -> PREPARED -> read first, then one create', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'hang' }, { endpoint: 'E-09', times: 1 });
    const r = h.runner();
    await r.tick();
    let op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    expect(await syncStatus(s.link.link_id, s.lead.leadId)).toBe('UNKNOWN');
    const before = h.fake.requests.length;
    for (let i = 0; i < 5; i++) {
      await pause(3);
      await r.tick();
    }
    expect(e09Since(before)).toEqual([]);
    op = await contactOp(s.link.link_id);
    expect(op.state).toBe('UNKNOWN');
    expect(op.reconcile_attempts).toBeGreaterThan(0);
    expect(await h.attention(s.link.link_id, 'GHL_OP_UNKNOWN')).toHaveLength(1);

    const opView = await resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'confirm_absent', 'checked GHL by hand');
    expect(opView.state).toBe('PREPARED');
    expect((await audits(op.ghl_op_id)).map((a) => a.action)).toContain('GHL_OP_CONFIRMED_ABSENT');
    const items = await h.attention(s.link.link_id, 'GHL_OP_UNKNOWN');
    expect(items[0]!.resolved_at).not.toBeNull();
    const reSend = h.fake.requests.length;
    await h.drain(r);
    const after = h.fake.requests.slice(reSend);
    const firstCreate = after.findIndex((x) => x.endpoint === 'E-09');
    expect(firstCreate).toBeGreaterThan(0);
    expect(after.slice(0, firstCreate).some((x) => x.endpoint === 'E-06' || x.endpoint === 'E-07')).toBe(true);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'CONFIRMED', attempt_no: 2 });
    expect(createsFor(s.phone)).toHaveLength(1);
    // Resolving anything but UNKNOWN is refused.
    await expect(resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'abandon')).rejects.toMatchObject({ status: 409, code: 'NOT_UNKNOWN' });
  });

  it('UNKNOWN -> CANCELLED when an operator abandons it (audited; the lead FAILED OPERATOR_ABANDONED)', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'hang' }, { endpoint: 'E-09', times: 1 });
    await h.runner().tick();
    const op = await contactOp(s.link.link_id);
    expect(op.state).toBe('UNKNOWN');
    const view = await resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'abandon', 'staff will add it');
    expect(view.state).toBe('CANCELLED');
    const a = (await audits(op.ghl_op_id)).find((x) => x.action === 'GHL_OP_ABANDONED');
    expect(a?.data).toMatchObject({ kind: 'CONTACT_CREATE', note: 'staff will add it' });
    expect(await h.db.one('SELECT status, last_error_code FROM ghl_lead_sync WHERE lead_id = $1', [s.lead.leadId])).toMatchObject({ status: 'FAILED', last_error_code: 'OPERATOR_ABANDONED' });
    // An operator of another dealership's link cannot see it.
    const other = await h.dealer();
    const otherLink = await h.link(other);
    await expect(resolveUnknownOp(h.db, h.t.admin, otherLink, op.ghl_op_id, 'abandon')).rejects.toMatchObject({ status: 404 });
  });

  it('ACKNOWLEDGED -> DIVERGED when the read-back is not what we wrote (GHL_DIVERGED); DIVERGED refuses a re-arm', async () => {
    const s = await setup();
    // GHL answers 201 with an id whose contact has no marker and none of our tags.
    h.fake.location(ALPHA).contacts.set('ctNoMarker0001', { id: 'ctNoMarker0001', locationId: ALPHA, firstName: 'Other', tags: [], dateAdded: '2026-01-01T00:00:00.000Z', visibleAt: 0, createdMs: 0 });
    h.stub(onlyE09, (endpoint): CallOutcome => ({ kind: 'OK', endpoint, attempts: 1, status: 201, body: { contact: { id: 'ctNoMarker0001' } }, rate: null }));
    await h.sync(s.lead, { phoneE164: s.phone });
    await h.drain(h.runner());
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'DIVERGED', failure_reason: 'MARKER_MISSING', external_id: 'ctNoMarker0001' });
    expect(await h.attention(s.link.link_id, 'GHL_DIVERGED')).toHaveLength(1);
    await expect(h.db.tx((tx) => prepareOp(tx, s.link, { subjectKind: 'LEAD', subjectRef: s.lead.leadId, kind: op.kind, key: op.operation_key, payload: op.payload, rearm: true }))).rejects.toBeInstanceOf(OpRearmRefused);
    expect((await contactOp(s.link.link_id)).state).toBe('DIVERGED');
  });

  it('UNKNOWN refuses a re-arm (only a read or an operator resolves it)', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'hang' }, { endpoint: 'E-09', times: 1 });
    await h.runner().tick();
    const op = await contactOp(s.link.link_id);
    expect(op.state).toBe('UNKNOWN');
    const err = await h.db
      .tx((tx) => prepareOp(tx, s.link, { subjectKind: 'LEAD', subjectRef: s.lead.leadId, kind: op.kind, key: op.operation_key, payload: op.payload, rearm: true }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpRearmRefused);
    expect(err).toMatchObject({ opId: op.ghl_op_id, state: 'UNKNOWN' });
    // A new sync request of the same lead does not re-arm it either.
    await h.sync(s.lead, { phoneE164: s.phone });
    expect((await contactOp(s.link.link_id)).state).toBe('UNKNOWN');
    await resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'abandon');
  });

  it('a re-armed REJECTED key runs its reconcile-first read before any send: a contact staff added meanwhile is linked, no create', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'status-before-apply', status: 422, body: { statusCode: 422, message: 'refused' } }, { endpoint: 'E-09', times: 1 });
    await h.drain(h.runner());
    const rejected = await contactOp(s.link.link_id);
    expect(rejected.state).toBe('REJECTED');
    // Staff add the contact in GHL by hand; then the lead is synced again (re-arm).
    h.fake.location(ALPHA).contacts.set('ctStaffAdded01', { id: 'ctStaffAdded01', locationId: ALPHA, firstName: 'Jamie', phone: s.phone, tags: [], dateAdded: '2026-01-01T00:00:00.000Z', visibleAt: 0, createdMs: 0 });
    const before = h.fake.requests.length;
    await h.sync(s.lead, { phoneE164: s.phone });
    const rearmed = await contactOp(s.link.link_id);
    expect(rearmed).toMatchObject({ ghl_op_id: rejected.ghl_op_id, state: 'PREPARED', rearm_count: 1 });
    expect((await audits(rejected.ghl_op_id)).map((a) => a.action)).toContain('GHL_OP_REARMED');
    await h.drain(h.runner());
    expect(e09Since(before)).toEqual([]);
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'CONFIRMED', external_id: 'ctStaffAdded01' });
    expect(op.result).toMatchObject({ confirmed_by: 'reconcile_first_read' });
    expect(contactsWith(s.phone)).toHaveLength(1);
  });

  it('the stale-attempt fence: a late answer of attempt 1 changes nothing once attempt 2 is in flight or done', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.stub(onlyE09, NOT_SENT, 1);
    const sentRows: OpRow[] = [];
    const lateResults: (OpRow | null)[] = [];
    const r = h.runner({
      hooks: {
        afterSend: async (op) => {
          if (op.kind !== 'CONTACT_CREATE') return;
          const row = (await h.db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [op.ghl_op_id]))!;
          sentRows.push(row);
          // While attempt 2 is SENT, attempt 1's late answer tries to land.
          if (row.attempt_no === 2) lateResults.push(await moveOp(h.db, sentRows[0]!, { state: 'REJECTED', failure_reason: 'LATE_ANSWER' }));
        },
      },
    });
    await r.tick();
    await h.db.query("UPDATE ghl_operations SET available_at = now() WHERE kind = 'CONTACT_CREATE' AND link_id = $1", [s.link.link_id]);
    await h.drain(r);
    expect(sentRows.map((x) => [x.state, x.attempt_no])).toEqual([
      ['SENT', 1],
      ['SENT', 2],
    ]);
    expect(lateResults).toEqual([null]);
    const op = await contactOp(s.link.link_id);
    expect(op).toMatchObject({ state: 'CONFIRMED', attempt_no: 2 });
    // After the end, the old attempt is still fenced out.
    expect(await moveOp(h.db, sentRows[0]!, { state: 'PREPARED' })).toBeNull();
    expect(await moveOp(h.db, { ...op, state: 'SENT' }, { state: 'REJECTED' })).toBeNull();
    expect((await contactOp(s.link.link_id)).state).toBe('CONFIRMED');
    expect(createsFor(s.phone)).toHaveLength(1);
  });
});

describe('a crash after the HTTP call: UNKNOWN, never re-sent, reconciled by reads', () => {
  it('the runner dies after the send (afterSend throws): the reaper makes it UNKNOWN, the read confirms it; one contact, one opportunity', async () => {
    const s = await setup();
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    // The runner dies right after the send of the contact create, and again after that of the opportunity create.
    const crashed: string[] = [];
    const r = h.runner({
      timing: { leaseMs: 80 },
      hooks: {
        afterSend: (op) => {
          if ((op.kind === 'CONTACT_CREATE' || op.kind === 'OPPORTUNITY_CREATE') && !crashed.includes(op.kind)) {
            crashed.push(op.kind);
            throw new Error('runner died after the send');
          }
        },
      },
    });
    await r.tick();
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'SENT', attempt_no: 1 });
    await pause(120);
    await r.tick();
    const reaped = await contactOp(s.link.link_id);
    expect(['UNKNOWN', 'CONFIRMED']).toContain(reaped.state);
    for (let i = 0; i < 100 && (await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]?.state !== 'CONFIRMED'; i++) {
      await pause(10);
      await r.tick();
    }
    const contact = await contactOp(s.link.link_id);
    const opp = (await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]!;
    for (const op of [contact, opp]) {
      expect(op, op.kind).toMatchObject({ state: 'CONFIRMED', attempt_no: 1 });
      expect(op.result, op.kind).toMatchObject({ confirmed_by: 'reconciliation' });
      expect((await audits(op.ghl_op_id)).find((a) => a.action === 'GHL_OP_UNKNOWN')?.data, op.kind).toMatchObject({ reason: 'LEASE_EXPIRED_DURING_SEND' });
    }
    expect(crashed).toEqual(['CONTACT_CREATE', 'OPPORTUNITY_CREATE']);
    expect(createsFor(s.phone)).toHaveLength(1);
    const contactId = String(contactsWith(s.phone)[0]!['id']);
    const opps = [...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === contactId);
    expect(opps).toHaveLength(1);
    expect(h.fake.writes({ endpoint: 'E-17', objectId: String(opps[0]!['id']) })).toHaveLength(1);
    expect(await syncStatus(s.link.link_id, s.lead.leadId)).toBe('SYNCED');
  });

  it('a reset after GHL applied the opportunity create: UNKNOWN, never re-sent, confirmed by the E-15 read', async () => {
    const s = await setup();
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-17', times: 1 });
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    await h.drain(h.runner());
    const opp = (await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]!;
    expect(opp).toMatchObject({ state: 'CONFIRMED', attempt_no: 1 });
    expect(opp.result).toMatchObject({ confirmed_by: 'reconciliation' });
    const contactId = String(contactsWith(s.phone)[0]!['id']);
    expect([...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === contactId)).toHaveLength(1);
    expect(h.fake.requests.filter((r) => r.endpoint === 'E-17' && r.objectId === opp.external_id)).toHaveLength(1);
  });
});

describe('no duplicates under faults (counted from the fake log)', () => {
  it('duplicate delivery of the same request id, and the same lead under a new id, prepare one operation of each key', async () => {
    const s = await setup();
    const a = await h.sync(s.lead, { phoneE164: s.phone }, { requestId: 'dup-req-1' });
    const b = await h.sync(s.lead, { phoneE164: s.phone }, { requestId: 'dup-req-1' });
    const c = await h.sync(s.lead, { phoneE164: s.phone }, { requestId: 'dup-req-2' });
    expect(b.status).toBe(a.status);
    expect(c.status).toBe(a.status);
    expect(await h.ops(s.link.link_id, 'CONTACT_CREATE')).toHaveLength(1);
    await h.drain(h.runner());
    await h.sync(s.lead, { phoneE164: s.phone }, { requestId: 'dup-req-1' });
    await h.drain(h.runner());
    expect(createsFor(s.phone)).toHaveLength(1);
    expect(h.fake.requests.filter((r) => r.endpoint === 'E-17' && r.applied)).toSatisfy((rs: unknown[]) => rs.length >= 1);
    const contactId = String(contactsWith(s.phone)[0]!['id']);
    expect([...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === contactId)).toHaveLength(1);
  });

  it('two racing runners over many leads give one contact and one opportunity per buyer', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phones = [h.phone(), h.phone(), h.phone()];
    for (const phone of phones) {
      for (let i = 0; i < 2; i++) {
        const lead = await h.lead(d);
        await h.sync(lead, { phoneE164: phone });
      }
    }
    const r1 = h.runner({ concurrency: 4 });
    const r2 = h.runner({ concurrency: 4 });
    for (let i = 0; i < 40; i++) {
      await Promise.all([r1.tick(), r2.tick()]);
      const busy = await h.db.one<{ n: number }>("SELECT count(*)::int AS n FROM ghl_operations WHERE link_id = $1 AND state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED', 'UNKNOWN')", [link.link_id]);
      if (busy!.n === 0) break;
      await pause(5);
    }
    for (const phone of phones) {
      expect(contactsWith(phone), phone).toHaveLength(1);
      expect(createsFor(phone), phone).toHaveLength(1);
      const contactId = String(contactsWith(phone)[0]!['id']);
      expect([...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === contactId), phone).toHaveLength(1);
    }
    const rows = await h.db.query<{ status: string }>('SELECT status FROM ghl_lead_sync WHERE link_id = $1', [link.link_id]);
    expect(rows.map((x) => x.status)).toEqual(Array(6).fill('SYNCED'));
  });

  it('timeouts, 5xx after apply, 429 and a dropped connection before apply: still one contact and one opportunity', async () => {
    const s = await setup();
    h.fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-09', times: 1 });
    h.fake.inject({ kind: 'reset-before-apply' }, { endpoint: 'E-09', times: 1 });
    h.fake.inject({ kind: 'status-after-apply', status: 502, body: { message: 'Bad gateway' } }, { endpoint: 'E-09', times: 1 });
    h.fake.inject({ kind: 'hang' }, { endpoint: 'E-17', times: 1 });
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    const r = h.runner();
    const operatorChecked: string[] = [];
    for (let i = 0; i < 12; i++) {
      await h.drain(r, 10);
      await endRatePause(s.link.link_id);
      await h.db.query("UPDATE ghl_operations SET available_at = now() WHERE link_id = $1 AND state = 'PREPARED'", [s.link.link_id]);
      // An UNKNOWN that reads keep missing was never applied (the reset before apply, the hang); an operator who checked
      // GHL confirms it absent. One that was applied (the 502 after apply) is confirmed by the reads on their own.
      for (const op of await h.ops(s.link.link_id)) {
        if (op.state === 'UNKNOWN' && op.reconcile_attempts >= 3) {
          operatorChecked.push(op.kind);
          await resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'confirm_absent');
        }
      }
      if ((await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]?.state === 'CONFIRMED') break;
    }
    expect(operatorChecked).toEqual(['CONTACT_CREATE', 'OPPORTUNITY_CREATE']);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'CONFIRMED' });
    expect((await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]).toMatchObject({ state: 'CONFIRMED' });
    expect(contactsWith(s.phone)).toHaveLength(1);
    expect(createsFor(s.phone)).toHaveLength(1);
    const contactId = String(contactsWith(s.phone)[0]!['id']);
    expect([...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === contactId)).toHaveLength(1);
  });

  it('an AMBIGUOUS answer is never retried blindly (stub): UNKNOWN, then only reads', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.stub(onlyE09, AMBIGUOUS, 1);
    const r = h.runner();
    await r.tick();
    expect((await contactOp(s.link.link_id)).state).toBe('UNKNOWN');
    const before = h.fake.requests.length;
    for (let i = 0; i < 5; i++) {
      await pause(3);
      await r.tick();
    }
    expect(e09Since(before)).toEqual([]);
    expect(h.fake.requests.slice(before).every((x) => x.method === 'GET' || x.endpoint === 'E-06' || x.endpoint === 'E-07')).toBe(true);
    await resolveUnknownOp(h.db, h.t.admin, s.link, (await contactOp(s.link.link_id)).ghl_op_id, 'abandon');
  });
});

// ---- ghl-11: the harness lease under load (a slow but successful call while a background runner sweeps leases) ----

describe('ghl-11 harness: a slow successful call outlives no lease while a background runner sweeps', () => {
  it('a create the fake answers after an event-loop stall of twice the strict lease, with a runner ticking meanwhile, is confirmed by its own answer', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    const stallMs = 2 * STRICT_LEASE_MS;
    // A second runner ticking in the background, as the e2e stack's runner does: its tick sweeps expired leases first.
    const sweeper = h.runner({ tickMs: 5, executorId: 'sweeper' });
    let stalled = 0;
    h.fake.onRequest = (e) => {
      if (stalled > 0 || e.endpoint !== 'E-09') return;
      sweeper.start();
      const until = performance.now() + stallMs;
      while (performance.now() < until) stalled += 1; // a synchronous stall, as a starved process sees it
    };
    const worker = h.runner({ executorId: 'worker' });
    const mark = h.callMark();
    try {
      await worker.tick();
    } finally {
      h.fake.onRequest = undefined;
      await sweeper.stop();
    }
    expect(stalled).toBeGreaterThan(0);
    const create = h.calls.filter((c) => c.seq > mark && c.endpoint === 'E-09');
    expect(create.map((c) => c.outcome)).toEqual(['OK 201']);
    expect(create[0]!.elapsedMs).toBeGreaterThanOrEqual(stallMs - 5);
    const op = await contactOp(s.link.link_id);
    const actions = (await audits(op.ghl_op_id)).map((a) => a.action);
    expect(actions, `the op ${op.state} ${op.failure_reason ?? ''}`).not.toContain('GHL_OP_UNKNOWN');
    expect(op).toMatchObject({ state: 'CONFIRMED', attempt_no: 1, executor_id: 'worker', http_status: 201 });
    expect(op.result).not.toMatchObject({ confirmed_by: 'reconciliation' });
    expect(createsFor(s.phone)).toHaveLength(1);
  });
});

describe('ghl-11 harness: the lease a runner claims with', () => {
  /** sent_lease_until - updated_at of the SENT row: the lease the claiming runner set, in ms. */
  const leaseOf = async (opId: string) =>
    Math.round(Number((await h.db.one<{ ms: number }>('SELECT EXTRACT(EPOCH FROM (sent_lease_until - updated_at)) * 1000 AS ms FROM ghl_operations WHERE ghl_op_id = $1', [opId]))!.ms));

  it('an ordinary harness runner claims with HARNESS_LEASE_MS, longer than the setup response timeout', async () => {
    expect(HARNESS_LEASE_MS).toBeGreaterThan(SETUP_RESPONSE_TIMEOUT_MS);
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    // The claim is committed before the request leaves, so the row read when the fake receives the create is the claim.
    let lease: Promise<number> | undefined;
    h.fake.onRequest = (e) => {
      if (e.endpoint !== 'E-09' || lease) return;
      lease = contactOp(s.link.link_id).then((op) => (op.state === 'SENT' ? leaseOf(op.ghl_op_id) : -1));
    };
    try {
      await h.drain(h.runner());
    } finally {
      h.fake.onRequest = undefined;
    }
    expect(await lease).toBe(HARNESS_LEASE_MS);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'CONFIRMED', attempt_no: 1 });
  });

  it('a runner that dies after the send (an afterSend hook) claims with the strict lease, and the reaper turns it UNKNOWN once it passes', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    let lease = -1;
    const dying = h.runner({
      hooks: {
        afterSend: async (op) => {
          if (op.kind === 'CONTACT_CREATE') lease = await leaseOf(op.ghl_op_id);
          throw new Error('runner died after the send');
        },
      },
    });
    await dying.tick().catch(() => undefined);
    expect(lease).toBe(STRICT_LEASE_MS);
    expect(await contactOp(s.link.link_id)).toMatchObject({ state: 'SENT', attempt_no: 1 });
    await pause(STRICT_LEASE_MS + 100);
    const sends = h.fake.requests.length;
    await h.runner().tick();
    const op = await contactOp(s.link.link_id);
    expect(op.state).not.toBe('SENT');
    expect((await audits(op.ghl_op_id)).find((a) => a.action === 'GHL_OP_UNKNOWN')?.data).toMatchObject({ reason: 'LEASE_EXPIRED_DURING_SEND' });
    expect(e09Since(sends)).toEqual([]); // reaped, never re-sent
    await h.drain(h.runner());
    expect(createsFor(s.phone)).toHaveLength(1);
  });
});

describe('ghl-11 harness: setup helpers other than h.link explain their failures', () => {
  const failureOf = (p: Promise<unknown>): Promise<Error & { status?: number; code?: string }> =>
    p.then(
      () => {
        throw new Error('expected the setup step to fail');
      },
      (e: unknown) => e as Error,
    );

  it('h.drain whose runner step gets a GHL 503 names the code, the operations it changed and each client call with elapsed ms', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    // A sweep that does not expect GHL to refuse: it reads the location and throws on anything but OK.
    const r = h.runner({
      sweeps: [
        async (cloud) => {
          const out = await callForLink(cloud, s.link, 'E-04', { path: { locationId: ALPHA } });
          if (out.kind !== 'OK') throw new HttpError(503, 'GHL_UNAVAILABLE', `the location read answered ${outcomeText(out)}`);
          return 0;
        },
      ],
    });
    h.fake.inject({ kind: 'status-before-apply', status: 503 }, { endpoint: 'E-04', times: 1 });
    await h.drain(h.runner()); // the contact and opportunity first, so the drain below has operations to name
    const err = await failureOf(h.drain(r));
    expect(err.message).toContain(`harness setup step h.drain(${r.executorId}) failed: HttpError 503 GHL_UNAVAILABLE`);
    expect(err.message).toContain('operation outcome: operations changed in the step');
    expect(err.message).toMatch(/E-04 -> AMBIGUOUS SERVER_ERROR \(HTTP 503\) after \d+ ms \(response timeout \d+ ms; the fake received it/);
    expect(err).toMatchObject({ status: 503, code: 'GHL_UNAVAILABLE' });
    expect(err.cause).toBeInstanceOf(HttpError);
  });

  it('h.sync refused after GHL refused the lead\'s create names the code, the lead\'s operation outcome and the step\'s client calls, and keeps the status', async () => {
    const s = await setup();
    await h.sync(s.lead, { phoneE164: s.phone });
    h.fake.inject({ kind: 'status-before-apply', status: 403, body: { statusCode: 403, message: 'refused' } }, { endpoint: 'E-09', times: 1 });
    await h.drain(h.runner());
    const foreign = await h.tenant();
    const err = await failureOf(h.sync(s.lead, { phoneE164: s.phone }, { staff: foreign.admin }));
    expect(err.message).toContain(`harness setup step h.sync(${s.lead.leadId}) failed: HttpError 404`);
    expect(err.message).toContain('operation outcome: lead sync FAILED');
    expect(err.message).toMatch(/operations CONTACT_CREATE REJECTED attempt 1 FORBIDDEN HTTP 403/);
    expect(err.message).toContain('GHL calls of the step: none'); // requestLeadSync makes no GHL call itself (G1)
    expect(err).toMatchObject({ status: 404 });
  });

  it('a helper that makes no GHL call (h.lead on an unknown dealership) still names the error, its code and the calls of the step', async () => {
    const d = await h.dealer();
    const err = await failureOf(h.lead({ ...d, dealershipId: 'dlr_does_not_exist' }));
    expect(err.message).toContain('harness setup step h.lead(dlr_does_not_exist) failed:');
    expect(err.message).toContain('GHL calls of the step: none');
  });
});
