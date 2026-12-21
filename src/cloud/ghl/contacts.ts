// The GHL contact gateway (task ghl-2; spec 5 and 6). A lead (or a synthetic verification subject) gets exactly one
// GHL contact per link, found or created in this order, never by display name:
//
//   1. the local map (ghl_contacts for this subject);
//   1a. local identity: another subject on this link already linked to a contact with the same phone or email;
//   2. E-06, the duplicate lookup, only with a phone or email;
//   3. E-07, the marker search: the lead-ref custom field equals our subject ref (eq, then contains with an exact
//      compare), and an absent answer inside the settle window proves nothing;
//   4. a ledgered E-09 create (tags in the body, the id from contact.id) and an E-08 read-back.
//
// A 400 uniqueness answer links the contact GHL names. Linked contacts get our tags (E-11); every contact gets one
// attribution note (E-12): vehicle title, stock number, VIN, listing URL, lead ref and marker, never message text.
// Buyer phones and emails are never stored in a payload: the payload names ghl_lead_sync and the sha256, and build()
// fills the value in when the request is sent. Nothing here invents a phone or an email.
import { sha256Hex } from '../../shared/crypto.js';
import { newId } from '../../shared/ids.js';
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import { listingTitle } from '../services/vehicles.js';
import type { RejectedOutcome } from './handlers.js';
import { isObj, type BuiltWrite, type FindResult, type HandlerCtx, type OpHandler, type VerifyResult } from './handlers.js';
import { markerFor, opKey, OpRearmRefused, payloadHash, prepareOp, type OpKind, type OpRow, type SubjectKind } from './ledger.js';
import type { LinkRow } from './links.js';
import { ensureOpportunity, setSyncStatus } from './opportunities.js';

export const BASE_TAG = 'meta-lister';
export const subjectTag = (kind: SubjectKind): string => (kind === 'LEAD' ? 'ml-testmarket' : 'ml-synthetic');
export const contactTags = (kind: SubjectKind): string[] => [BASE_TAG, subjectTag(kind)];
/** #362: a real-buyer (non-testmarket) lead's contact carries these instead of ml-testmarket. */
export const MARKETPLACE_TAG = 'Dreidas Marketplace';
export const salespersonTag = (name: string): string => `Marketplace - ${name}`;
/** #362: the source a real-buyer lead's contact is created with (on create only; an existing contact is never changed). */
export const CONTACT_SOURCE = 'Facebook Marketplace';
/** GHL compares tags without regard to case and may store them lowercased (UNVERIFIED live): so does every check here. */
const hasAllTags = (have: string[], want: string[]): boolean => {
  const set = new Set(have.map((t) => t.toLowerCase()));
  return want.every((t) => set.has(t.toLowerCase()));
};

export type MatchBasis = 'CREATED' | 'LOCAL_IDENTITY' | 'DUPLICATE_EMAIL' | 'DUPLICATE_PHONE' | 'DUPLICATE_OTHER' | 'MARKER' | 'OPERATOR';

const PHONE_LIKE = /[+]?[0-9][0-9 ().-]{5,}[0-9]/;
const EMAIL_LIKE = /[^@\s]+@[^@\s]+/;
const URL_LIKE = /(https?:\/\/|www\.)/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
export const E164 = /^\+[1-9][0-9]{6,14}$/;
export const EMAIL = /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/;

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/**
 * firstName and lastName from a display name, split at the first space (spec 5.2). A name that looks like a phone,
 * an email or a link is not a name and is not sent.
 */
export function splitName(display: string | null | undefined): { firstName?: string; lastName?: string } {
  const name = (display ?? '').replace(/\s+/g, ' ').trim();
  if (!name || PHONE_LIKE.test(name) || EMAIL_LIKE.test(name) || URL_LIKE.test(name)) return {};
  const at = name.indexOf(' ');
  if (at < 0) return { firstName: name.slice(0, 100) };
  return { firstName: name.slice(0, at).slice(0, 100), lastName: name.slice(at + 1).slice(0, 100) };
}

/** Removes anything that looks like a phone number or an email address from a text we write to GHL or store. */
export function scrubContactLike(text: string): string {
  return text.replace(/[+][1-9][0-9]{6,14}/g, '[removed]').replace(/[^@\s]+@[^@\s]+[.][A-Za-z]{2,}/g, '[removed]');
}

/** The lookup fence scope of spec 6: one contact write in flight per phone (or, without a phone, per email). */
export const contactScope = (locationId: string, phoneSha: string | null, emailSha: string | null): string | null =>
  phoneSha || emailSha ? `contact:${locationId}:${phoneSha ?? emailSha}` : null;

interface FactRef {
  ref: 'ghl_lead_sync' | 'synthetic';
  field: 'buyer_phone_e164' | 'buyer_email';
  sha256: string;
}

interface Facts {
  displayName: string | null;
  phone: string | null;
  email: string | null;
}

/** The buyer facts of a lead on this link (ghl_lead_sync), normalized. */
export async function leadFacts(db: Db, link: Pick<LinkRow, 'link_id'>, leadId: string): Promise<Facts | null> {
  const row = await db.one<{ buyer_display_name: string | null; buyer_phone_e164: string | null; buyer_email: string | null }>(
    'SELECT buyer_display_name, buyer_phone_e164, buyer_email FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2',
    [leadId, link.link_id],
  );
  if (!row) return null;
  return { displayName: row.buyer_display_name, phone: row.buyer_phone_e164, email: row.buyer_email ? normalizeEmail(row.buyer_email) : null };
}

const factRef = (p: Record<string, unknown>, key: 'phone' | 'email'): FactRef | null => {
  const v = p[key];
  return isObj(v) && typeof v['sha256'] === 'string' ? (v as unknown as FactRef) : null;
};

/** The sha256 values a CONTACT_CREATE payload refers to. */
export function payloadShas(op: Pick<OpRow, 'payload'>): { phoneSha: string | null; emailSha: string | null } {
  return { phoneSha: factRef(op.payload, 'phone')?.sha256 ?? null, emailSha: factRef(op.payload, 'email')?.sha256 ?? null };
}

/** The E-09 payload as stored: no phone or email, only references to them. A real-buyer lead brings its own tags and source (#362). */
export function contactCreatePayload(
  link: LinkRow,
  subjectKind: SubjectKind,
  subjectRef: string,
  facts: Facts,
  attribution?: { tags: string[]; source?: string },
): Record<string, unknown> {
  const ref = subjectKind === 'LEAD' ? 'ghl_lead_sync' : 'synthetic';
  return {
    locationId: link.ghl_location_id,
    ...splitName(facts.displayName),
    ...(attribution?.source ? { source: attribution.source } : {}),
    ...(facts.phone ? { phone: { ref, field: 'buyer_phone_e164', sha256: sha256Hex(facts.phone) } } : {}),
    ...(facts.email ? { email: { ref, field: 'buyer_email', sha256: sha256Hex(normalizeEmail(facts.email)) } } : {}),
    customFields: [{ id: link.lead_ref_custom_field_id, fieldValue: subjectRef }],
    tags: attribution?.tags ?? contactTags(subjectKind),
  };
}

/** The lead's account, the account's salesperson route on this link (enabled or not) and the dealership: system rows only. */
interface LeadAccountRow {
  platform: string;
  account_id: string;
  display_name: string;
  salesperson_name: string | null;
}
async function leadAccount(db: Db, link: Pick<LinkRow, 'link_id' | 'dealership_id'>, leadId: string): Promise<LeadAccountRow | null> {
  return (
    (await db.one<LeadAccountRow>(
      `SELECT a.platform, a.account_id, a.display_name, r.salesperson_name
         FROM leads l
         JOIN accounts a ON a.account_id = l.account_id AND a.tenant_id = l.tenant_id AND a.dealership_id = l.dealership_id
         LEFT JOIN ghl_salesperson_routes r ON r.link_id = $2 AND r.account_id = l.account_id AND r.dealership_id = l.dealership_id
        WHERE l.lead_id = $1 AND l.dealership_id = $3`,
      [leadId, link.link_id, link.dealership_id],
    )) ?? null
  );
}

/** A name from a system row as written to GHL: one line, at most 80 characters, nothing that looks like a phone or email. */
const cleanName = (s: string | null | undefined): string | null => scrubContactLike((s ?? '').replace(/\s+/g, ' ').trim()).slice(0, 80) || null;

/**
 * The tags of a lead's contact (#362). A testmarket lead keeps meta-lister and ml-testmarket. A real-buyer lead gets
 * meta-lister, Dreidas Marketplace and Marketplace - <salesperson>: the route's salesperson name, or the account's own
 * display name when the account has no route.
 */
export async function leadContactTags(db: Db, link: Pick<LinkRow, 'link_id' | 'dealership_id'>, leadId: string): Promise<{ real: boolean; tags: string[] }> {
  const a = await leadAccount(db, link, leadId);
  if (!a || a.platform === 'testmarket') return { real: false, tags: contactTags('LEAD') };
  const name = cleanName(a.salesperson_name) ?? cleanName(a.display_name);
  return { real: true, tags: [BASE_TAG, MARKETPLACE_TAG, ...(name ? [salespersonTag(name)] : [])] };
}

// ---- the lead path: prepare the next operation in the cause's transaction ----

export interface ContactRow {
  contact_row_id: string;
  ghl_contact_id: string;
  match_basis: MatchBasis;
  phone_sha256: string | null;
  email_sha256: string | null;
}

export async function contactOf(db: Db, link: Pick<LinkRow, 'link_id'>, subjectKind: SubjectKind, subjectRef: string): Promise<ContactRow | null> {
  return (
    (await db.one<ContactRow>(
      `SELECT contact_row_id, ghl_contact_id, match_basis, phone_sha256, email_sha256 FROM ghl_contacts
        WHERE link_id = $1 AND subject_kind = $2 AND subject_ref = $3 AND state = 'ACTIVE'`,
      [link.link_id, subjectKind, subjectRef],
    )) ?? null
  );
}

/**
 * Moves a queued lead forward inside the caller's transaction: an existing contact goes straight to the opportunity
 * step; otherwise the CONTACT_CREATE operation is prepared (or re-armed after a REJECTED or CANCELLED end). Returns
 * the operation, or null when nothing was prepared.
 */
export async function advanceLead(tx: Db, cloud: Cloud, link: LinkRow, leadId: string): Promise<OpRow | null> {
  const contact = await contactOf(tx, link, 'LEAD', leadId);
  if (contact) {
    await tx.query(`UPDATE ghl_lead_sync SET ghl_contact_id = $3, updated_at = now() WHERE lead_id = $1 AND link_id = $2`, [leadId, link.link_id, contact.ghl_contact_id]);
    await ensureOpportunity(tx, cloud, link, leadId, contact.ghl_contact_id);
    return null;
  }
  const facts = await leadFacts(tx, link, leadId);
  if (!facts || (!facts.phone && !facts.email)) {
    await setSyncStatus(tx, link, [leadId], 'NEEDS_CONTACT_INFO', null, { missing: ['phone_or_email'] });
    return null;
  }
  const attribution = await leadContactTags(tx, link, leadId);
  const payload = contactCreatePayload(link, 'LEAD', leadId, facts, { tags: attribution.tags, ...(attribution.real ? { source: CONTACT_SOURCE } : {}) });
  const { phoneSha, emailSha } = payloadShas({ payload });
  const key = opKey.contact(leadId);
  try {
    let op = await prepareOp(tx, link, {
      subjectKind: 'LEAD',
      subjectRef: leadId,
      kind: 'CONTACT_CREATE',
      key,
      scope: contactScope(link.ghl_location_id, phoneSha, emailSha),
      marker: leadId,
      payload,
      priority: 1,
      rearm: true,
    });
    if (op.state === 'PREPARED' && op.payload_hash !== payloadHash(payload)) {
      // The buyer facts changed before the create was sent: send the new ones (the reconcile-first read runs again).
      op =
        (await tx.one<OpRow>(
          `UPDATE ghl_operations SET payload = $2::jsonb, payload_hash = $3, dedupe_scope = $4, updated_at = now()
            WHERE ghl_op_id = $1 AND state = 'PREPARED' RETURNING *`,
          [op.ghl_op_id, JSON.stringify(payload), payloadHash(payload), contactScope(link.ghl_location_id, phoneSha, emailSha)],
        )) ?? op;
    }
    if (op.state === 'UNKNOWN') await setSyncStatus(tx, link, [leadId], 'UNKNOWN', op.failure_reason ?? 'UNKNOWN');
    return op;
  } catch (err) {
    if (!(err instanceof OpRearmRefused)) throw err;
    await setSyncStatus(tx, link, [leadId], err.state === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED', `CONTACT_${err.state}`);
    return null;
  }
}

// ---- reads ----

interface GhlContact {
  id: string;
  locationId?: unknown;
  tags?: unknown;
  customFields?: unknown;
  dateAdded?: unknown;
}

const asContact = (v: unknown): GhlContact | null => (isObj(v) && typeof v['id'] === 'string' && SAFE_ID.test(v['id']) ? (v as unknown as GhlContact) : null);

/** The value of a custom field on a GHL contact or opportunity (fieldValue, or value in older answers). */
export function customFieldValue(obj: { customFields?: unknown }, fieldId: string | null): unknown {
  if (!fieldId || !Array.isArray(obj.customFields)) return undefined;
  for (const f of obj.customFields) {
    if (isObj(f) && f['id'] === fieldId) return f['fieldValue'] ?? f['value'] ?? f['field_value'];
  }
  return undefined;
}

const hasMarker = (c: GhlContact, link: LinkRow, marker: string): boolean => customFieldValue(c, link.lead_ref_custom_field_id) === marker;

/** E-06 with one fact: the contact GHL considers a duplicate, or null. */
async function duplicateLookup(ctx: HandlerCtx, query: { number?: string; email?: string }): Promise<{ contact: GhlContact; field: string } | null> {
  const body = await ctx.read('E-06', { query: { locationId: ctx.link.ghl_location_id, ...query } }, (b) => isObj(b));
  if (!isObj(body)) return null;
  const contact = asContact(body['contact']);
  if (!contact) return null;
  return { contact, field: typeof body['matchingField'] === 'string' ? body['matchingField'] : query.number ? 'phone' : 'email' };
}

/** E-07: contacts whose lead-ref field is exactly the marker (eq first, then contains with an exact compare). */
async function markerSearch(ctx: HandlerCtx, marker: string): Promise<GhlContact[]> {
  const fieldId = ctx.link.lead_ref_custom_field_id;
  if (!fieldId) return [];
  for (const operator of ['eq', 'contains'] as const) {
    const body = await ctx.read(
      'E-07',
      { body: { locationId: ctx.link.ghl_location_id, pageLimit: 10, filters: [{ field: `customFields.${fieldId}`, operator, value: marker }] } },
      (b) => isObj(b) && Array.isArray(b['contacts']),
    );
    const list = isObj(body) && Array.isArray(body['contacts']) ? body['contacts'].map(asContact).filter((c): c is GhlContact => c !== null) : [];
    const exact = list.filter((c) => (c.locationId === undefined || c.locationId === ctx.link.ghl_location_id) && hasMarker(c, ctx.link, marker));
    if (exact.length > 0) return exact.sort((a, b) => String(a.dateAdded ?? '').localeCompare(String(b.dateAdded ?? '')));
  }
  return [];
}

/** Inside the settle window of a write that may have been applied, an absent search proves nothing. */
export function settleWait(ctx: HandlerCtx): number {
  const since = ctx.op.details?.['maybe_applied_ms'];
  if (typeof since !== 'number') return 0;
  return Math.max(0, since + ctx.timing.settleMs - Date.now());
}

async function facts(ctx: HandlerCtx): Promise<Facts | null> {
  if (ctx.op.subject_kind === 'LEAD') return leadFacts(ctx.cloud.db, ctx.link, ctx.op.subject_ref);
  const p = ctx.op.payload;
  const email = typeof p['synthetic_email'] === 'string' ? p['synthetic_email'] : null;
  return { displayName: null, phone: null, email };
}

// ---- CONTACT_CREATE ----

const contactCreate: OpHandler = {
  endpoint: 'E-09',

  async find(ctx): Promise<FindResult> {
    const { op, link } = ctx;
    const db = ctx.cloud.db;
    const mapped = await contactOf(db, link, op.subject_kind, op.subject_ref);
    if (mapped) return { kind: 'FOUND', externalId: mapped.ghl_contact_id, info: { match_basis: mapped.match_basis, local: true } };
    const { phoneSha, emailSha } = payloadShas(op);
    // A synthetic subject never takes another subject's contact by a shared fact: it is ours only by its marker.
    if (op.subject_kind === 'LEAD' && (phoneSha || emailSha)) {
      const same = await db.one<{ ghl_contact_id: string }>(
        `SELECT ghl_contact_id FROM ghl_contacts
          WHERE link_id = $1 AND state = 'ACTIVE' AND (($2::text IS NOT NULL AND phone_sha256 = $2) OR ($3::text IS NOT NULL AND email_sha256 = $3))
          ORDER BY created_at LIMIT 1`,
        [link.link_id, phoneSha, emailSha],
      );
      if (same) return { kind: 'FOUND', externalId: same.ghl_contact_id, info: { match_basis: 'LOCAL_IDENTITY' } };
    }
    const f = await facts(ctx);
    const marker = op.marker ?? op.subject_ref;
    // An UNKNOWN create is resolved only by our own marker: a contact that merely shares the phone is not proof that
    // our create was applied. A duplicate GHL itself reported (ACKNOWLEDGED) or a send may link it.
    const markerOnly = ctx.mode === 'reconcile' && op.state === 'UNKNOWN';
    const lookups: { number?: string; email?: string }[] = [];
    if (f?.phone && phoneSha && sha256Hex(f.phone) === phoneSha) lookups.push({ number: f.phone });
    if (f?.email && emailSha && sha256Hex(normalizeEmail(f.email)) === emailSha) lookups.push({ email: normalizeEmail(f.email) });
    for (const q of lookups) {
      const dup = await duplicateLookup(ctx, q);
      if (!dup) continue;
      if (hasMarker(dup.contact, link, marker)) return { kind: 'FOUND', externalId: dup.contact.id, info: { match_basis: 'MARKER' } };
      // D33: a synthetic test never links or alters a contact it did not create.
      if (!markerOnly && op.subject_kind === 'SYNTHETIC') return { kind: 'STOP', state: 'REJECTED', reason: 'SYNTHETIC_MATCHES_EXISTING_CONTACT' };
      if (!markerOnly) {
        return { kind: 'FOUND', externalId: dup.contact.id, info: { match_basis: dup.field === 'email' ? 'DUPLICATE_EMAIL' : dup.field === 'phone' ? 'DUPLICATE_PHONE' : 'DUPLICATE_OTHER' } };
      }
    }
    const marked = await markerSearch(ctx, marker);
    if (marked[0]) return { kind: 'FOUND', externalId: marked[0].id, info: { match_basis: 'MARKER', marker_matches: marked.length } };
    if (ctx.mode === 'send') {
      const wait = settleWait(ctx);
      if (wait > 0) return { kind: 'DEFER', reason: 'SETTLE_WAIT', delayMs: wait };
    }
    return { kind: 'ABSENT' };
  },

  async build(ctx): Promise<BuiltWrite | { refuse: string }> {
    const { op } = ctx;
    const f = await facts(ctx);
    const p = op.payload;
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) if (!['phone', 'email', 'synthetic_email'].includes(k)) body[k] = v;
    const phoneRef = factRef(p, 'phone');
    const emailRef = factRef(p, 'email');
    if (phoneRef) {
      if (!f?.phone || sha256Hex(f.phone) !== phoneRef.sha256) return { refuse: 'FACTS_CHANGED' };
      body['phone'] = f.phone;
    }
    if (emailRef) {
      if (!f?.email || sha256Hex(normalizeEmail(f.email)) !== emailRef.sha256) return { refuse: 'FACTS_CHANGED' };
      body['email'] = normalizeEmail(f.email);
    }
    // A synthetic verification subject may have neither (no phone ever; an example.com address at most).
    if (!body['phone'] && !body['email'] && op.subject_kind === 'LEAD') return { refuse: 'NO_CONTACT_FACTS' };
    if (!ctx.link.lead_ref_custom_field_id) return { refuse: 'NO_LEAD_REF_FIELD' };
    body['customFields'] = [{ id: ctx.link.lead_ref_custom_field_id, fieldValue: op.marker ?? op.subject_ref }];
    return { endpoint: 'E-09', input: { body }, expect: (b) => isObj(b) };
  },

  extractId(body): string | null {
    return isObj(body) ? (asContact(body['contact'])?.id ?? null) : null;
  },

  duplicateOf(outcome: RejectedOutcome, op: OpRow) {
    // A synthetic create GHL calls a duplicate stays rejected: the existing contact is not ours to link (D33).
    if (op.subject_kind === 'SYNTHETIC') return null;
    if (!outcome.code?.startsWith('CONTACT_DUPLICATE')) return null;
    const basis: MatchBasis = outcome.code === 'CONTACT_DUPLICATE_EMAIL' ? 'DUPLICATE_EMAIL' : outcome.code === 'CONTACT_DUPLICATE_PHONE' ? 'DUPLICATE_PHONE' : 'DUPLICATE_OTHER';
    return { ...(outcome.duplicateOf ? { externalId: outcome.duplicateOf } : {}), info: { match_basis: basis } };
  },

  async verify(ctx, externalId): Promise<VerifyResult> {
    const body = await ctx.read('E-08', { path: { contactId: externalId } }, (b) => isObj(b) && isObj(b['contact']));
    if (body === null) return { kind: 'ABSENT' };
    const contact = asContact((body as Record<string, unknown>)['contact']);
    if (!contact) return { kind: 'RETRY', reason: 'UNEXPECTED_SHAPE' };
    if (contact.locationId !== undefined && contact.locationId !== ctx.link.ghl_location_id) return { kind: 'DIVERGED', reason: 'WRONG_LOCATION' };
    const basis = (ctx.op.result?.['match_basis'] as MatchBasis | undefined) ?? 'CREATED';
    if (basis === 'CREATED') {
      if (!hasMarker(contact, ctx.link, ctx.op.marker ?? ctx.op.subject_ref)) return { kind: 'DIVERGED', reason: 'MARKER_MISSING' };
      const tags = Array.isArray(contact.tags) ? contact.tags.filter((t): t is string => typeof t === 'string') : [];
      const p = ctx.op.payload['tags'];
      const want = Array.isArray(p) ? p.filter((t): t is string => typeof t === 'string') : contactTags(ctx.op.subject_kind);
      if (!hasAllTags(tags, want)) return { kind: 'DIVERGED', reason: 'TAGS_MISSING' };
    }
    return { kind: 'CONFIRMED', info: { match_basis: basis, read_back: true } };
  },

  async onConfirmed(tx, ctx, externalId, info): Promise<void> {
    const { op, link } = ctx;
    const basis = (typeof info['match_basis'] === 'string' ? info['match_basis'] : 'CREATED') as MatchBasis;
    const { phoneSha, emailSha } = payloadShas(op);
    await tx.query(
      `INSERT INTO ghl_contacts (contact_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind,
                                 subject_ref, lead_id, ghl_contact_id, match_basis, phone_sha256, email_sha256, ghl_op_id,
                                 verified_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now(), $15::jsonb)
       ON CONFLICT (link_id, subject_kind, subject_ref) DO NOTHING`,
      [
        newContactRowId(),
        op.tenant_id,
        op.dealership_id,
        link.link_id,
        link.ghl_location_id,
        link.environment,
        op.subject_kind,
        op.subject_ref,
        op.lead_id,
        externalId,
        basis,
        phoneSha,
        emailSha,
        op.ghl_op_id,
        JSON.stringify({ confirmed_by: info['confirmed_by'] ?? 'read_back' }),
      ],
    );
    const row = await contactOf(tx, link, op.subject_kind, op.subject_ref);
    const contactId = row?.ghl_contact_id ?? externalId;
    if (op.lead_id) {
      await tx.query(
        `UPDATE ghl_lead_sync SET ghl_contact_id = $3, status = CASE WHEN status IN ('SYNCED', 'STAFF_OWNED') THEN status ELSE 'IN_PROGRESS' END,
                last_error_code = NULL, updated_at = now()
          WHERE lead_id = $1 AND link_id = $2`,
        [op.lead_id, link.link_id, contactId],
      );
    }
    await prepareContactFollowUps(tx, link, op.subject_kind, op.subject_ref, contactId, basis);
    if (op.lead_id) await ensureOpportunity(tx, ctx.cloud, link, op.lead_id, contactId);
  },
};

const newContactRowId = (): string => newId('gct');

/**
 * The tag operation (linked contacts only) and the attribution note, prepared in the confirming transaction. Our own
 * create already carries the tags. A contact an earlier lead of ours created needs this lead's tags only when the lead
 * is a real buyer's (#362: another account means another salesperson tag, added by E-11; nothing else on the contact is
 * changed). A contact GHL already had gets them all.
 */
async function prepareContactFollowUps(tx: Db, link: LinkRow, subjectKind: SubjectKind, subjectRef: string, contactId: string, basis: MatchBasis): Promise<void> {
  const lead = subjectKind === 'LEAD' ? await leadContactTags(tx, link, subjectRef) : null;
  const needsTags = basis === 'CREATED' || basis === 'MARKER' ? false : basis === 'LOCAL_IDENTITY' ? lead?.real === true : true;
  if (needsTags) {
    const tags = lead?.tags ?? contactTags(subjectKind);
    await prepareOp(tx, link, {
      subjectKind,
      subjectRef,
      kind: 'CONTACT_TAG',
      key: opKey.tag(subjectRef, `${contactId}:${tags.join('+')}`),
      payload: { path: { contactId }, body: { tags } },
      priority: 2,
    });
  }
  const key = opKey.note(subjectRef, 'attribution', contactId);
  const marker = markerFor(key);
  const text = subjectKind === 'LEAD' ? await attributionNote(tx, link, subjectRef, marker) : `Dreidas TEST synthetic verification subject ${subjectRef}. Marker ${marker}. Not a real customer.`;
  await prepareOp(tx, link, {
    subjectKind,
    subjectRef,
    kind: 'CONTACT_NOTE',
    key,
    marker,
    payload: { path: { contactId }, body: { body: text } },
    priority: 2,
  });
}

/**
 * The attribution note: vehicle and listing facts, the lead ref and the marker. Never message text or buyer facts. A
 * real-buyer lead's note (#362) also names the dealership, the Facebook account, the salesperson, the conversation and
 * the listing ids, all from system rows; a testmarket lead's keeps its old wording.
 */
export async function attributionNote(db: Db, link: Pick<LinkRow, 'dealership_id' | 'link_id'>, leadId: string, marker: string): Promise<string> {
  const row = await db.one<Record<string, unknown>>(
    `SELECT v.year, v.make, v.model, v.trim, v.stock_number, v.vin, li.external_url, l.external_thread_id, l.external_listing_id, l.listing_id,
            d.name AS dealership_name
       FROM leads l
       JOIN dealerships d ON d.dealership_id = l.dealership_id AND d.tenant_id = l.tenant_id
       LEFT JOIN vehicles v ON v.vehicle_id = l.vehicle_id AND v.dealership_id = l.dealership_id
       LEFT JOIN listings li ON li.listing_id = l.listing_id AND li.dealership_id = l.dealership_id
      WHERE l.lead_id = $1 AND l.dealership_id = $2`,
    [leadId, link.dealership_id],
  );
  const account = await leadAccount(db, link, leadId);
  if (account && account.platform !== 'testmarket') return realLeadNote(row ?? null, account, leadId, marker);
  const lines = ['Meta Lister lead (testmarket).'];
  if (row && row['make']) {
    lines.push(`Vehicle: ${listingTitle(row)}`);
    lines.push(`Stock number: ${String(row['stock_number'])}`);
    lines.push(`VIN: ${String(row['vin'])}`);
  }
  if (row && typeof row['external_url'] === 'string' && row['external_url']) lines.push(`Listing: ${row['external_url']}`);
  lines.push(`Lead ref: ${leadId}`);
  lines.push(`Marker: ${marker}`);
  return scrubContactLike(lines.join('\n')).slice(0, 5000);
}

function realLeadNote(row: Record<string, unknown> | null, account: LeadAccountRow, leadId: string, marker: string): string {
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const lines = ['Meta Lister lead from Facebook Marketplace.'];
  const dealership = text(row?.['dealership_name']);
  if (dealership) lines.push(`Dealership: ${dealership}`);
  lines.push(`Facebook account: ${cleanName(account.display_name) ?? 'unnamed'} (${account.account_id})`);
  const salesperson = cleanName(account.salesperson_name) ?? cleanName(account.display_name);
  if (salesperson) lines.push(`Salesperson: ${salesperson}`);
  lines.push(`Dreidas lead: ${leadId}`);
  const thread = text(row?.['external_thread_id']);
  if (thread) lines.push(`Conversation: ${thread}`);
  const external = text(row?.['external_listing_id']);
  if (external) lines.push(`Marketplace listing: ${external}`);
  const listing = text(row?.['listing_id']);
  if (listing) lines.push(`Meta Lister listing: ${listing}`);
  if (row && row['make']) {
    lines.push(`Vehicle: ${listingTitle(row)}`);
    if (text(row['stock_number'])) lines.push(`Stock number: ${String(row['stock_number'])}`);
    if (text(row['vin'])) lines.push(`VIN: ${String(row['vin'])}`);
  }
  const url = text(row?.['external_url']);
  if (url) lines.push(`Listing: ${url}`);
  lines.push(`Marker: ${marker}`);
  return scrubContactLike(lines.join('\n')).slice(0, 5000);
}

// ---- CONTACT_TAG ----

const pathContact = (op: Pick<OpRow, 'payload'>): string | null => {
  const path = op.payload['path'];
  return isObj(path) && typeof path['contactId'] === 'string' ? path['contactId'] : null;
};
const payloadTags = (op: Pick<OpRow, 'payload'>): string[] => {
  const body = op.payload['body'];
  return isObj(body) && Array.isArray(body['tags']) ? body['tags'].filter((t): t is string => typeof t === 'string') : [];
};

async function readTags(ctx: HandlerCtx, contactId: string): Promise<string[] | null> {
  const body = await ctx.read('E-08', { path: { contactId } }, (b) => isObj(b) && isObj(b['contact']));
  if (body === null) return null;
  const c = (body as Record<string, unknown>)['contact'] as Record<string, unknown>;
  return Array.isArray(c['tags']) ? c['tags'].filter((t): t is string => typeof t === 'string') : [];
}

const contactTag: OpHandler = {
  endpoint: 'E-11',
  async find(ctx) {
    const id = pathContact(ctx.op);
    if (!id) return { kind: 'STOP', state: 'REJECTED', reason: 'BAD_PAYLOAD' };
    const tags = await readTags(ctx, id);
    if (tags === null) return { kind: 'STOP', state: 'REJECTED', reason: 'CONTACT_GONE' };
    return hasAllTags(tags, payloadTags(ctx.op)) ? { kind: 'FOUND', externalId: id } : { kind: 'ABSENT' };
  },
  async build(ctx) {
    const id = pathContact(ctx.op);
    if (!id) return { refuse: 'BAD_PAYLOAD' };
    return { endpoint: 'E-11', input: { path: { contactId: id }, body: { tags: payloadTags(ctx.op) } }, expect: (b) => isObj(b) };
  },
  extractId: (_body, op) => pathContact(op),
  async verify(ctx, id) {
    const tags = await readTags(ctx, id);
    if (tags === null) return { kind: 'ABSENT' };
    return hasAllTags(tags, payloadTags(ctx.op)) ? { kind: 'CONFIRMED' } : { kind: 'DIVERGED', reason: 'TAGS_MISSING' };
  },
  async onConfirmed() {},
};

// ---- CONTACT_NOTE ----

async function findNote(ctx: HandlerCtx, contactId: string, noteId?: string): Promise<string | null | false> {
  const body = await ctx.read('E-13', { path: { contactId } }, (b) => isObj(b) && Array.isArray(b['notes']));
  if (body === null) return false;
  const notes = (body as Record<string, unknown>)['notes'] as unknown[];
  for (const n of notes) {
    if (!isObj(n) || typeof n['id'] !== 'string') continue;
    if (noteId && n['id'] === noteId) return n['id'];
    if (ctx.op.marker && typeof n['body'] === 'string' && n['body'].includes(ctx.op.marker)) return n['id'];
  }
  return null;
}

const contactNote: OpHandler = {
  endpoint: 'E-12',
  async find(ctx) {
    const id = pathContact(ctx.op);
    if (!id) return { kind: 'STOP', state: 'REJECTED', reason: 'BAD_PAYLOAD' };
    const note = await findNote(ctx, id);
    if (note === false) return { kind: 'STOP', state: 'REJECTED', reason: 'CONTACT_GONE' };
    if (note) return { kind: 'FOUND', externalId: note };
    if (ctx.mode === 'send') {
      const wait = settleWait(ctx);
      if (wait > 0) return { kind: 'DEFER', reason: 'SETTLE_WAIT', delayMs: wait };
    }
    return { kind: 'ABSENT' };
  },
  async build(ctx) {
    const id = pathContact(ctx.op);
    const body = ctx.op.payload['body'];
    if (!id || !isObj(body) || typeof body['body'] !== 'string') return { refuse: 'BAD_PAYLOAD' };
    return { endpoint: 'E-12', input: { path: { contactId: id }, body: { body: body['body'] } }, expect: (b) => isObj(b) };
  },
  extractId(body) {
    if (!isObj(body) || !isObj(body['note'])) return null;
    const id = body['note']['id'];
    return typeof id === 'string' && SAFE_ID.test(id) ? id : null;
  },
  async verify(ctx, noteId) {
    const contactId = pathContact(ctx.op);
    if (!contactId) return { kind: 'DIVERGED', reason: 'BAD_PAYLOAD' };
    const note = await findNote(ctx, contactId, noteId);
    if (note === false || note === null) return { kind: 'ABSENT' };
    return { kind: 'CONFIRMED' };
  },
  async onConfirmed() {},
};

export const contactHandlers: Partial<Record<OpKind, OpHandler>> = {
  CONTACT_CREATE: contactCreate,
  CONTACT_TAG: contactTag,
  CONTACT_NOTE: contactNote,
};
