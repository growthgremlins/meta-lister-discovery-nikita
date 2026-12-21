// SIMULATED, pure: the deterministic keys, markers, tags, name handling, scrubbing, stage ranks, timing and the
// lead-sync result mapping of the GHL CRM sync (task ghl-2). No database and no network.
import { describe, expect, it } from 'vitest';
import { contactScope, contactTags, normalizeEmail, scrubContactLike, splitName } from '../src/cloud/ghl/contacts.js';
import { GHL_CONTRACT_VERSION, LeadSyncRequestSchema, missingLeadConfig, resultOf } from '../src/cloud/ghl/contracts.js';
import { leadsOf } from '../src/cloud/ghl/handlers.js';
import { DEFAULT_TIMING, FINISHED_STATES, markerFor, opKey, reconcileDelay } from '../src/cloud/ghl/ledger.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { STAGE_RANK } from '../src/cloud/ghl/opportunities.js';

type ResultRow = Parameters<typeof resultOf>[0];
const row = (r: Record<string, unknown>): ResultRow => ({ ghl_contact_id: null, ghl_opportunity_id: null, last_error_code: null, details: {}, ...r }) as unknown as ResultRow;

describe('deterministic keys and markers (spec 17.2)', () => {
  it('builds the same key from the same cause, and different keys from different causes', () => {
    expect(opKey.contact('lead_1')).toBe('ghl_contact:lead_1');
    expect(opKey.opportunity('locA', 'ct1', 'pipe1')).toBe('ghl_opp:locA:ct1:pipe1');
    expect(opKey.stage('gor_1', 'ENGAGED', 'engaged:r1')).toBe('ghl_opp_stage:gor_1:ENGAGED:engaged:r1');
    expect(opKey.note('lead_1', 'attribution', 'x')).not.toBe(opKey.note('lead_1', 'attribution', 'y'));
  });

  it('derives a stable ML- marker of six base32 letters from the key, distinct per key', () => {
    const m = markerFor(opKey.contact('lead_1'));
    expect(m).toMatch(/^ML-[A-Z2-7]{6}$/);
    expect(markerFor(opKey.contact('lead_1'))).toBe(m);
    const many = new Set(Array.from({ length: 200 }, (_, i) => markerFor(opKey.contact(`lead_${i}`))));
    expect(many.size).toBeGreaterThan(195);
  });
});

describe('contact rules', () => {
  it('tags every contact meta-lister plus ml-testmarket (a lead) or ml-synthetic (an operator subject)', () => {
    expect(contactTags('LEAD')).toEqual(['meta-lister', 'ml-testmarket']);
    expect(contactTags('SYNTHETIC')).toEqual(['meta-lister', 'ml-synthetic']);
  });

  it('splits a display name at the first space and never sends a phone, email or link as a name', () => {
    expect(splitName('Jamie  Lee Buyer')).toEqual({ firstName: 'Jamie', lastName: 'Lee Buyer' });
    expect(splitName('Jamie')).toEqual({ firstName: 'Jamie' });
    expect(splitName('  ')).toEqual({});
    expect(splitName(null)).toEqual({});
    expect(splitName('+15551234567')).toEqual({});
    expect(splitName('jamie@example.com')).toEqual({});
    expect(splitName('https://example.com/x')).toEqual({});
  });

  it('scrubs phone- and email-like text, and normalizes emails', () => {
    expect(scrubContactLike('call +15551234567 or mail a.b@example.com today')).toBe('call [removed] or mail [removed] today');
    expect(scrubContactLike('2021 Toyota Camry SE')).toBe('2021 Toyota Camry SE');
    expect(normalizeEmail('  Jamie@Example.COM ')).toBe('jamie@example.com');
  });

  it('fences one contact write per phone (else per email), and none without either', () => {
    expect(contactScope('locA', 'p1', 'e1')).toBe('contact:locA:p1');
    expect(contactScope('locA', null, 'e1')).toBe('contact:locA:e1');
    expect(contactScope('locA', null, null)).toBeNull();
  });

  it('lists the lead of an operation and its member leads once each', () => {
    expect(leadsOf({ lead_id: 'l1', details: { member_leads: ['l2', 'l1', 7] } } as never)).toEqual(['l1', 'l2']);
    expect(leadsOf({ lead_id: null, details: {} } as never)).toEqual([]);
  });
});

describe('ledger timing and states (spec 16.2 and 16.4)', () => {
  it('backs off a not-sent write 1 s, 5 s, 30 s, 2 min, 10 min, with at most five retries', () => {
    expect(DEFAULT_TIMING.notSentBackoffMs).toEqual([1000, 5000, 30_000, 120_000, 600_000]);
    expect(DEFAULT_TIMING.maxNotSentRetries).toBe(5);
    expect(DEFAULT_TIMING.leaseMs).toBe(90_000);
  });

  it('reconciles at +30 s, 2 m, 10 m, 30 m, 2 h, 6 h, then daily, the last delay repeating', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => reconcileDelay(DEFAULT_TIMING, n))).toEqual([30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000]);
    expect(reconcileDelay(DEFAULT_TIMING, 99)).toBe(86_400_000);
  });

  it('finishes only CONFIRMED, REJECTED, DIVERGED and CANCELLED; UNKNOWN is never finished', () => {
    expect([...FINISHED_STATES].sort()).toEqual(['CANCELLED', 'CONFIRMED', 'DIVERGED', 'REJECTED']);
    expect(FINISHED_STATES).not.toContain('UNKNOWN');
  });
});

describe('opportunity stages', () => {
  it('ranks stages forward-only: new lead, engaged, booked, completed', () => {
    expect(STAGE_RANK.NEW_LEAD).toBeLessThan(STAGE_RANK.ENGAGED);
    expect(STAGE_RANK.ENGAGED).toBeLessThan(STAGE_RANK.APPOINTMENT_BOOKED);
    expect(STAGE_RANK.APPOINTMENT_BOOKED).toBeLessThan(STAGE_RANK.APPOINTMENT_COMPLETED);
    expect(Object.keys(STAGE_RANK)).not.toContain('WON');
  });
});

describe('the lead boundary contract (version 1)', () => {
  it('names the link fields a lead sync needs', () => {
    const link = { lead_ref_custom_field_id: null, pipeline_id: 'p', stage_new_lead_id: null } as unknown as LinkRow;
    expect(missingLeadConfig(link)).toEqual(['lead_ref_custom_field_id', 'stage_new_lead_id']);
    expect(missingLeadConfig({ lead_ref_custom_field_id: 'cf', pipeline_id: 'p', stage_new_lead_id: 's' } as unknown as LinkRow)).toEqual([]);
  });

  it('maps each sync row status to its result', () => {
    expect(GHL_CONTRACT_VERSION).toBe(1);
    expect(resultOf(null, 'l1')).toEqual({ contractVersion: 1, leadId: 'l1', status: 'NOT_REQUESTED' });
    expect(resultOf(row({ status: 'SYNCED', ghl_contact_id: 'c', ghl_opportunity_id: 'o' }), 'l1')).toEqual({ contractVersion: 1, leadId: 'l1', status: 'SYNCED', contactId: 'c', opportunityId: 'o' });
    expect(resultOf(row({ status: 'STAFF_OWNED', ghl_contact_id: 'c', ghl_opportunity_id: 'o' }), 'l1')).toMatchObject({ status: 'SYNCED', staffOwned: true });
    expect(resultOf(row({ status: 'SYNCED', ghl_contact_id: 'c' }), 'l1')).toMatchObject({ status: 'QUEUED' });
    expect(resultOf(row({ status: 'IN_PROGRESS', last_error_code: 'FENCE_WAIT' }), 'l1')).toMatchObject({ status: 'QUEUED', waiting: 'FENCE_WAIT' });
    expect(resultOf(row({ status: 'NEEDS_CONTACT_INFO' }), 'l1')).toMatchObject({ status: 'NEEDS_CONTACT_INFO', missing: ['phone_or_email'] });
    expect(resultOf(row({ status: 'NEEDS_CONFIGURATION', details: { missing: ['pipeline_id'] } }), 'l1')).toMatchObject({ status: 'NEEDS_CONFIGURATION', missing: ['pipeline_id'] });
    expect(resultOf(row({ status: 'UNKNOWN', last_error_code: 'CONTACT_CREATE_UNKNOWN' }), 'l1')).toMatchObject({ status: 'UNKNOWN', reason: 'CONTACT_CREATE_UNKNOWN' });
    expect(resultOf(row({ status: 'FAILED', last_error_code: 'OPERATOR_ABANDONED' }), 'l1')).toMatchObject({ status: 'FAILED', reason: 'OPERATOR_ABANDONED' });
  });

  it('accepts a request by request id and lead ref, and refuses unknown fields and contract versions', () => {
    const ok = { tenantId: 't1', dealershipId: 'd1', leadId: 'l1', trigger: 'MANUAL', requestId: 'r1' };
    expect(LeadSyncRequestSchema.safeParse(ok).success).toBe(true);
    expect(LeadSyncRequestSchema.safeParse({ ...ok, contact: { phoneE164: '+15551234567', provenance: { kind: 'staff' } } }).success).toBe(true);
    expect(LeadSyncRequestSchema.safeParse({ ...ok, platform: 'facebook_marketplace' }).success).toBe(false);
    expect(LeadSyncRequestSchema.safeParse({ ...ok, contractVersion: 2 }).success).toBe(false);
    expect(LeadSyncRequestSchema.safeParse({ ...ok, requestId: undefined }).success).toBe(false);
  });
});
