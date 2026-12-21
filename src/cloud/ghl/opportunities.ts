// The GHL opportunity gateway (task ghl-2; spec 7). One opportunity per contact per mapped pipeline (GD17 option A):
//
//   - E-15 search before the E-17 create (the mapped pipeline, stage "new lead", status open), the answer filtered
//     exactly in code; a 400 OPPORTUNITY_NO_DUPLICATE links the opportunity GHL names (or the one E-15 finds);
//   - forward-only E-18 stage moves on explicit events (ENGAGED from the lead boundary; APPOINTMENT_BOOKED and
//     APPOINTMENT_COMPLETED are recorded by ghl-3 through recordStageEvent). A shared opportunity moves to the furthest
//     stage any of its leads reached, never back;
//   - an E-16 read before each move: when its stage, pipeline or status differ from what we last wrote (or read), staff
//     own it: managed = false, GHL_STAFF_CHANGED, and nothing is written to it again.
//
// Never the status endpoint, never won or lost, never a delete.
import { newId } from '../../shared/ids.js';
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import { listingTitle } from '../services/vehicles.js';
import { openOpAttention } from './attention.js';
import { customFieldValue, scrubContactLike, settleWait, splitName } from './contacts.js';
import { isObj, leadsOf, type FindResult, type HandlerCtx, type OpHandler, type VerifyResult } from './handlers.js';
import { FINISHED_STATES, opKey, OpRearmRefused, prepareOp, type OpKind, type OpRow } from './ledger.js';
import type { LinkRow } from './links.js';

export type StageKey = 'NEW_LEAD' | 'ENGAGED' | 'APPOINTMENT_BOOKED' | 'APPOINTMENT_COMPLETED';
export const STAGE_RANK: Record<StageKey, number> = { NEW_LEAD: 0, ENGAGED: 1, APPOINTMENT_BOOKED: 2, APPOINTMENT_COMPLETED: 3 };
const STAGE_KEYS = Object.keys(STAGE_RANK) as StageKey[];
const isStageKey = (v: unknown): v is StageKey => typeof v === 'string' && v in STAGE_RANK;

export const stageIdFor = (link: LinkRow, key: StageKey): string | null =>
  ({
    NEW_LEAD: link.stage_new_lead_id,
    ENGAGED: link.stage_engaged_id,
    APPOINTMENT_BOOKED: link.stage_appointment_booked_id,
    APPOINTMENT_COMPLETED: link.stage_appointment_completed_id,
  })[key];

/** The stage key of a GHL stage id on this link, or null for a stage we do not map. */
export const stageKeyOf = (link: LinkRow, stageId: string | null | undefined): StageKey | null =>
  stageId ? (STAGE_KEYS.find((k) => stageIdFor(link, k) === stageId) ?? null) : null;

const rankOf = (key: StageKey | null): number => (key ? STAGE_RANK[key] : -1);

export type LeadSyncStatus = 'QUEUED' | 'IN_PROGRESS' | 'SYNCED' | 'NEEDS_CONTACT_INFO' | 'NEEDS_CONFIGURATION' | 'UNKNOWN' | 'FAILED' | 'STAFF_OWNED';

/**
 * Sets the sync status of these leads on this link. A lead already SYNCED or STAFF_OWNED keeps that status unless
 * the new one is SYNCED or STAFF_OWNED itself.
 */
export async function setSyncStatus(db: Db, link: Pick<LinkRow, 'link_id'>, leadIds: string[], status: LeadSyncStatus, code: string | null, details: Record<string, unknown> = {}): Promise<void> {
  if (leadIds.length === 0) return;
  const final = status === 'SYNCED' || status === 'STAFF_OWNED';
  await db.query(
    `UPDATE ghl_lead_sync SET status = $2, last_error_code = $3, details = details || $4::jsonb, updated_at = now()
      WHERE link_id = $1 ${final ? '' : "AND status NOT IN ('SYNCED', 'STAFF_OWNED')"}
        AND lead_id IN (${leadIds.map((_, i) => `$${i + 5}`).join(', ')})`,
    [link.link_id, status, code ? code.slice(0, 100) : null, JSON.stringify(details), ...leadIds],
  );
}

export interface OppRow {
  opp_row_id: string;
  link_id: string;
  ghl_opportunity_id: string;
  ghl_contact_id: string;
  pipeline_id: string;
  origin: 'CREATED' | 'EXISTING_OURS' | 'EXISTING_FOREIGN' | 'OPERATOR';
  first_lead_id: string | null;
  last_read_stage_id: string | null;
  last_read_status: string | null;
  last_read_pipeline_id: string | null;
  last_written_stage_key: StageKey | null;
  last_written_stage_id: string | null;
  managed: boolean;
  staff_changed: boolean;
}

async function oppRow(db: Db, oppRowId: string, lock = false): Promise<OppRow | null> {
  return (await db.one<OppRow>(`SELECT * FROM ghl_opportunities WHERE opp_row_id = $1${lock ? ' FOR UPDATE' : ''}`, [oppRowId])) ?? null;
}

// ---- the lead path ----

/**
 * The opportunity step of a lead whose contact is known, inside the caller's transaction: link an opportunity we
 * already hold for this contact and pipeline, or prepare the E-17 create (with the E-15 search before it).
 */
export async function ensureOpportunity(tx: Db, cloud: Cloud, link: LinkRow, leadId: string, contactId: string): Promise<void> {
  void cloud;
  const linked = await tx.one<{ opp_row_id: string }>('SELECT opp_row_id FROM ghl_lead_opportunities WHERE link_id = $1 AND lead_id = $2', [link.link_id, leadId]);
  if (linked) {
    const row = await oppRow(tx, linked.opp_row_id);
    if (row) await markLeadsSynced(tx, link, row, [leadId]);
    await evaluateStage(tx, link, linked.opp_row_id);
    return;
  }
  if (!link.pipeline_id || !link.stage_new_lead_id) {
    await setSyncStatus(tx, link, [leadId], 'NEEDS_CONFIGURATION', 'PIPELINE_NOT_MAPPED', { missing: [...(!link.pipeline_id ? ['pipeline_id'] : []), ...(!link.stage_new_lead_id ? ['stage_new_lead_id'] : [])] });
    return;
  }
  const existing = await tx.one<OppRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 AND ghl_contact_id = $2 AND pipeline_id = $3', [link.link_id, contactId, link.pipeline_id]);
  if (existing) {
    await linkLeads(tx, link, existing, [leadId]);
    await evaluateStage(tx, link, existing.opp_row_id);
    return;
  }
  const key = opKey.opportunity(link.ghl_location_id, contactId, link.pipeline_id);
  const payload = await opportunityPayload(tx, link, leadId, contactId);
  let op: OpRow;
  try {
    op = await prepareOp(tx, link, {
      subjectKind: 'LEAD',
      subjectRef: leadId,
      kind: 'OPPORTUNITY_CREATE',
      key,
      scope: `opp-create:${link.ghl_location_id}:${contactId}:${link.pipeline_id}`,
      payload,
      priority: 1,
      details: { member_leads: [leadId], contact_id: contactId },
      rearm: true,
    });
  } catch (err) {
    if (!(err instanceof OpRearmRefused)) throw err;
    await addMember(tx, err.opId, leadId);
    await setSyncStatus(tx, link, [leadId], err.state === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED', `OPPORTUNITY_${err.state}`);
    return;
  }
  if (!leadsOf(op).includes(leadId)) await addMember(tx, op.ghl_op_id, leadId);
}

async function addMember(tx: Db, opId: string, leadId: string): Promise<void> {
  await tx.query(
    `UPDATE ghl_operations SET details = jsonb_set(details, '{member_leads}', COALESCE(details->'member_leads', '[]'::jsonb) || to_jsonb($2::text)), updated_at = now()
      WHERE ghl_op_id = $1 AND NOT (COALESCE(details->'member_leads', '[]'::jsonb) ? $2)`,
    [opId, leadId],
  );
}

interface LeadVehicle {
  vehicle_id: string | null;
  listing_id: string | null;
  version: number | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  vin: string | null;
  stock_number: string | null;
  price_cents: number | null;
  buyer_display_name: string | null;
}

async function leadVehicle(db: Db, link: LinkRow, leadId: string): Promise<LeadVehicle | null> {
  return (
    (await db.one<LeadVehicle>(
      `SELECT l.vehicle_id, l.listing_id, v.version, v.year, v.make, v.model, v.trim, v.vin, v.stock_number, v.price_cents, s.buyer_display_name
         FROM leads l
         LEFT JOIN vehicles v ON v.vehicle_id = l.vehicle_id AND v.dealership_id = l.dealership_id
         LEFT JOIN ghl_lead_sync s ON s.lead_id = l.lead_id AND s.link_id = $3
        WHERE l.lead_id = $1 AND l.dealership_id = $2`,
      [leadId, link.dealership_id, link.link_id],
    )) ?? null
  );
}

/** The E-17 body: the mapped pipeline, stage "new lead", status open. No phone or email in the name. */
export async function opportunityPayload(db: Db, link: LinkRow, leadId: string, contactId: string): Promise<Record<string, unknown>> {
  const v = await leadVehicle(db, link, leadId);
  const title = v?.make ? listingTitle(v as unknown as Record<string, unknown>) : 'Marketplace lead';
  const first = splitName(v?.buyer_display_name).firstName;
  const name = scrubContactLike(first ? `${title} · ${first}` : title).slice(0, 100);
  const customFields: { id: string; fieldValue: string }[] = [];
  const ids = link.opportunity_custom_field_ids ?? {};
  if (ids['lead_id']) customFields.push({ id: ids['lead_id'], fieldValue: leadId });
  if (ids['vehicle'] && v?.make) customFields.push({ id: ids['vehicle'], fieldValue: scrubContactLike(`${title}${v.vin ? ` VIN ${v.vin}` : ''}`).slice(0, 200) });
  if (ids['stock_number'] && v?.stock_number) customFields.push({ id: ids['stock_number'], fieldValue: v.stock_number });
  if (ids['vin'] && v?.vin) customFields.push({ id: ids['vin'], fieldValue: v.vin });
  return {
    pipelineId: link.pipeline_id,
    locationId: link.ghl_location_id,
    name,
    status: 'open',
    pipelineStageId: link.stage_new_lead_id,
    contactId,
    ...(v?.price_cents ? { monetaryValue: Math.round(v.price_cents) / 100 } : {}),
    ...(customFields.length > 0 ? { customFields } : {}),
  };
}

/** Links leads to an opportunity row and marks them SYNCED (STAFF_OWNED when staff took the opportunity over). */
async function linkLeads(tx: Db, link: LinkRow, row: OppRow, leadIds: string[]): Promise<void> {
  for (const leadId of leadIds) {
    await tx.query(
      `INSERT INTO ghl_lead_opportunities (link_id, lead_id, tenant_id, dealership_id, environment, opp_row_id)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (link_id, lead_id) DO NOTHING`,
      [link.link_id, leadId, link.tenant_id, link.dealership_id, link.environment, row.opp_row_id],
    );
  }
  await markLeadsSynced(tx, link, row, leadIds);
}

async function markLeadsSynced(tx: Db, link: LinkRow, row: OppRow, leadIds: string[]): Promise<void> {
  if (leadIds.length === 0) return;
  await tx.query(
    `UPDATE ghl_lead_sync SET status = $2, ghl_contact_id = $3, ghl_opportunity_id = $4, synced_at = COALESCE(synced_at, now()),
            last_error_code = NULL, updated_at = now()
      WHERE link_id = $1 AND lead_id IN (${leadIds.map((_, i) => `$${i + 5}`).join(', ')})`,
    [link.link_id, row.staff_changed ? 'STAFF_OWNED' : 'SYNCED', row.ghl_contact_id, row.ghl_opportunity_id, ...leadIds],
  );
}

// ---- stage events ----

/**
 * Records that a lead reached a stage (an explicit event: ENGAGED from the lead boundary, the appointment stages from
 * ghl-3) and, when the lead's opportunity is known, prepares the move. Forward only: an earlier stage changes nothing.
 */
export async function recordStageEvent(tx: Db, link: LinkRow, leadId: string, stageKey: StageKey, causeEventId: string): Promise<void> {
  const row = await tx.one<{ details: Record<string, unknown> }>('SELECT details FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2 FOR UPDATE', [leadId, link.link_id]);
  if (!row) return;
  const details = row.details ?? {};
  const reached = isStageKey(details['reached_stage']) ? details['reached_stage'] : 'NEW_LEAD';
  const causes = isObj(details['stage_causes']) ? { ...details['stage_causes'] } : {};
  if (!causes[stageKey]) causes[stageKey] = causeEventId.slice(0, 120);
  const next = STAGE_RANK[stageKey] > STAGE_RANK[reached] ? stageKey : reached;
  await tx.query(`UPDATE ghl_lead_sync SET details = details || $3::jsonb, updated_at = now() WHERE lead_id = $1 AND link_id = $2`, [
    leadId,
    link.link_id,
    JSON.stringify({ reached_stage: next, stage_causes: causes }),
  ]);
  const linked = await tx.one<{ opp_row_id: string }>('SELECT opp_row_id FROM ghl_lead_opportunities WHERE link_id = $1 AND lead_id = $2', [link.link_id, leadId]);
  if (linked) await evaluateStage(tx, link, linked.opp_row_id);
}

/**
 * Prepares the next forward move of a managed opportunity: the furthest stage any of its leads reached, when that is
 * beyond what we last wrote and what we last read, its stage id is mapped, and no other move of it is unfinished.
 */
export async function evaluateStage(tx: Db, link: LinkRow, oppRowId: string): Promise<OpRow | null> {
  const opp = await oppRow(tx, oppRowId, true);
  if (!opp || !opp.managed || opp.staff_changed) return null;
  const leads = await tx.query<{ lead_id: string; details: Record<string, unknown> }>(
    `SELECT s.lead_id, s.details FROM ghl_lead_opportunities lo
       JOIN ghl_lead_sync s ON s.lead_id = lo.lead_id AND s.link_id = lo.link_id
      WHERE lo.link_id = $1 AND lo.opp_row_id = $2 ORDER BY lo.linked_at, s.lead_id`,
    [link.link_id, oppRowId],
  );
  let target: StageKey | null = null;
  let cause: { leadId: string; event: string } | null = null;
  for (const l of leads) {
    const reached = l.details?.['reached_stage'];
    if (!isStageKey(reached) || (target && STAGE_RANK[reached] <= STAGE_RANK[target])) continue;
    const causes = isObj(l.details['stage_causes']) ? l.details['stage_causes'] : {};
    target = reached;
    cause = { leadId: l.lead_id, event: typeof causes[reached] === 'string' ? (causes[reached] as string) : reached };
  }
  if (!target || !cause) return null;
  const current = Math.max(rankOf(opp.last_written_stage_key), rankOf(stageKeyOf(link, opp.last_read_stage_id)));
  if (STAGE_RANK[target] <= current) return null;
  const stageId = stageIdFor(link, target);
  if (!stageId) return null;
  const open = await tx.one<{ ghl_op_id: string }>(
    `SELECT ghl_op_id FROM ghl_operations WHERE link_id = $1 AND kind = 'OPPORTUNITY_STAGE' AND details->>'opp_row_id' = $2
        AND state NOT IN (${FINISHED_STATES.map((_, i) => `$${i + 3}`).join(', ')}) LIMIT 1`,
    [link.link_id, oppRowId, ...FINISHED_STATES],
  );
  if (open) return null;
  return prepareOp(tx, link, {
    subjectKind: 'LEAD',
    subjectRef: cause.leadId,
    kind: 'OPPORTUNITY_STAGE',
    key: opKey.stage(oppRowId, target, cause.event),
    scope: `opp:${oppRowId}`,
    payload: { path: { opportunityId: opp.ghl_opportunity_id }, body: { pipelineStageId: stageId } },
    priority: 2,
    details: {
      stage_key: target,
      opp_row_id: oppRowId,
      expected_stage_id: opp.last_written_stage_id ?? opp.last_read_stage_id,
      expected_pipeline_id: opp.last_read_pipeline_id ?? opp.pipeline_id,
    },
  });
}

// ---- reads ----

interface GhlOpp {
  id: string;
  locationId?: unknown;
  contactId?: unknown;
  pipelineId?: unknown;
  pipelineStageId?: unknown;
  status?: unknown;
  name?: unknown;
  customFields?: unknown;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const asOpp = (v: unknown): GhlOpp | null => (isObj(v) && typeof v['id'] === 'string' && SAFE_ID.test(v['id']) ? (v as unknown as GhlOpp) : null);

async function readOpp(ctx: HandlerCtx, id: string): Promise<GhlOpp | null> {
  const body = await ctx.read('E-16', { path: { opportunityId: id } }, (b) => isObj(b) && isObj(b['opportunity']));
  if (body === null) return null;
  const opp = asOpp((body as Record<string, unknown>)['opportunity']);
  if (!opp) throw new Error('E-16 answered without an opportunity id');
  return opp;
}

const createPayload = (op: Pick<OpRow, 'payload'>) => ({
  contactId: typeof op.payload['contactId'] === 'string' ? op.payload['contactId'] : null,
  pipelineId: typeof op.payload['pipelineId'] === 'string' ? op.payload['pipelineId'] : null,
  name: typeof op.payload['name'] === 'string' ? op.payload['name'] : null,
});

/** Ours: the lead-id field names one of this operation's leads, or (no such field) it carries our exact name. */
function isOurs(link: LinkRow, op: OpRow, o: GhlOpp): boolean {
  const fieldId = link.opportunity_custom_field_ids?.['lead_id'] ?? null;
  const v = customFieldValue(o, fieldId);
  if (fieldId && typeof v === 'string') return leadsOf(op).includes(v);
  return createPayload(op).name !== null && o.name === createPayload(op).name;
}

/** What we learned about an existing or created opportunity, stored on the operation and used by onConfirmed. */
function describe(link: LinkRow, op: OpRow, o: GhlOpp, mode: 'send' | 'reconcile'): Record<string, unknown> {
  const ours = isOurs(link, op, o);
  const createdByUs = ours && mode === 'reconcile' && !op.result?.['dup'];
  const origin = createdByUs ? 'CREATED' : ours ? 'EXISTING_OURS' : 'EXISTING_FOREIGN';
  return {
    origin,
    managed: origin !== 'EXISTING_FOREIGN' && o.status === 'open',
    read_stage_id: typeof o.pipelineStageId === 'string' ? o.pipelineStageId : null,
    read_status: typeof o.status === 'string' ? o.status.slice(0, 40) : null,
    read_pipeline_id: typeof o.pipelineId === 'string' ? o.pipelineId : null,
  };
}

// ---- OPPORTUNITY_CREATE ----

const opportunityCreate: OpHandler = {
  endpoint: 'E-17',

  async find(ctx): Promise<FindResult> {
    const { op, link } = ctx;
    const { contactId, pipelineId } = createPayload(op);
    if (!contactId || !pipelineId) return { kind: 'STOP', state: 'REJECTED', reason: 'BAD_PAYLOAD' };
    const body = await ctx.read(
      'E-15',
      // v3 camelCase names: LIVE GHL answered 422 to location_id, pipeline_id and contact_id on 2026-11-13 (ghl-7).
      { query: { locationId: link.ghl_location_id, pipelineId, contactId, limit: '20' } },
      (b) => isObj(b) && Array.isArray(b['opportunities']),
    );
    const list = isObj(body) && Array.isArray(body['opportunities']) ? body['opportunities'].map(asOpp).filter((o): o is GhlOpp => o !== null) : [];
    const exact = list.filter((o) => o.contactId === contactId && o.pipelineId === pipelineId && (o.locationId === undefined || o.locationId === link.ghl_location_id));
    const pick = exact.find((o) => isOurs(link, op, o)) ?? exact[0];
    if (pick) return { kind: 'FOUND', externalId: pick.id, info: describe(link, op, pick, ctx.mode) };
    if (ctx.mode === 'send') {
      const wait = settleWait(ctx);
      if (wait > 0) return { kind: 'DEFER', reason: 'SETTLE_WAIT', delayMs: wait };
    }
    return { kind: 'ABSENT' };
  },

  async build(ctx) {
    const { contactId, pipelineId } = createPayload(ctx.op);
    if (!contactId || !pipelineId) return { refuse: 'BAD_PAYLOAD' };
    if (pipelineId !== ctx.link.pipeline_id) return { refuse: 'PIPELINE_CHANGED' };
    return { endpoint: 'E-17', input: { body: { ...ctx.op.payload } }, expect: (b) => isObj(b) };
  },

  extractId(body) {
    return isObj(body) ? (asOpp(body['opportunity'])?.id ?? null) : null;
  },

  duplicateOf(outcome) {
    if (outcome.code !== 'OPPORTUNITY_NO_DUPLICATE') return null;
    return { ...(outcome.duplicateOf ? { externalId: outcome.duplicateOf } : {}), info: { dup: true } };
  },

  async verify(ctx, externalId): Promise<VerifyResult> {
    const o = await readOpp(ctx, externalId);
    if (!o) return { kind: 'ABSENT' };
    const { contactId, pipelineId } = createPayload(ctx.op);
    if (o.locationId !== undefined && o.locationId !== ctx.link.ghl_location_id) return { kind: 'DIVERGED', reason: 'WRONG_LOCATION' };
    if (o.contactId !== contactId) return { kind: 'DIVERGED', reason: 'WRONG_CONTACT' };
    if (o.pipelineId !== pipelineId) return { kind: 'DIVERGED', reason: 'WRONG_PIPELINE' };
    const info = describe(ctx.link, ctx.op, o, 'reconcile');
    // A plain 2xx read back: we created it, whatever its fields say now.
    if (!ctx.op.result?.['dup'] && !ctx.op.result?.['origin']) info['origin'] = 'CREATED';
    if (info['origin'] === 'CREATED') info['managed'] = o.status === 'open';
    return { kind: 'CONFIRMED', info };
  },

  async onConfirmed(tx, ctx, externalId, info) {
    const { op, link } = ctx;
    const { contactId, pipelineId } = createPayload(op);
    if (!contactId || !pipelineId) return;
    const origin = (['CREATED', 'EXISTING_OURS', 'EXISTING_FOREIGN', 'OPERATOR'].includes(String(info['origin'])) ? info['origin'] : 'CREATED') as OppRow['origin'];
    const managed = origin !== 'EXISTING_FOREIGN' && info['managed'] !== false;
    const readStage = typeof info['read_stage_id'] === 'string' ? info['read_stage_id'] : origin === 'CREATED' ? link.stage_new_lead_id : null;
    const firstLead = op.lead_id;
    const v = firstLead ? await leadVehicle(tx, link, firstLead) : null;
    await tx.query(
      `INSERT INTO ghl_opportunities (opp_row_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, ghl_opportunity_id,
                                      ghl_contact_id, pipeline_id, origin, first_subject_kind, first_subject_ref, first_lead_id,
                                      last_read_stage_id, last_read_status, last_read_pipeline_id, last_read_at,
                                      last_written_stage_key, last_written_stage_id, last_written_at, managed, vehicle_id,
                                      listing_id, vehicle_version, verified_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), $17, $18, $19, $20, $21, $22, $23, now(), $24::jsonb)
       ON CONFLICT DO NOTHING`,
      [
        newId('gor'),
        op.tenant_id,
        op.dealership_id,
        link.link_id,
        link.ghl_location_id,
        link.environment,
        externalId,
        contactId,
        pipelineId,
        origin,
        op.subject_kind,
        op.subject_ref,
        firstLead,
        readStage,
        typeof info['read_status'] === 'string' ? info['read_status'] : 'open',
        typeof info['read_pipeline_id'] === 'string' ? info['read_pipeline_id'] : pipelineId,
        origin === 'CREATED' ? 'NEW_LEAD' : null,
        origin === 'CREATED' ? link.stage_new_lead_id : null,
        origin === 'CREATED' ? new Date().toISOString() : null,
        managed,
        v?.vehicle_id ?? null,
        v?.listing_id ?? null,
        v?.version ?? null,
        JSON.stringify({ ghl_op_id: op.ghl_op_id, confirmed_by: info['confirmed_by'] ?? 'read_back' }),
      ],
    );
    const row =
      (await tx.one<OppRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 AND ghl_opportunity_id = $2', [link.link_id, externalId])) ??
      (await tx.one<OppRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 AND ghl_contact_id = $2 AND pipeline_id = $3', [link.link_id, contactId, pipelineId]));
    if (!row) return;
    await linkLeads(tx, link, row, leadsOf(op));
    await evaluateStage(tx, link, row.opp_row_id);
  },
};

// ---- OPPORTUNITY_STAGE ----

const stageDetails = (op: OpRow) => ({
  stageKey: isStageKey(op.details['stage_key']) ? op.details['stage_key'] : null,
  oppRowId: typeof op.details['opp_row_id'] === 'string' ? op.details['opp_row_id'] : null,
  expectedStage: typeof op.details['expected_stage_id'] === 'string' ? op.details['expected_stage_id'] : null,
  expectedPipeline: typeof op.details['expected_pipeline_id'] === 'string' ? op.details['expected_pipeline_id'] : null,
  opportunityId: isObj(op.payload['path']) && typeof op.payload['path']['opportunityId'] === 'string' ? op.payload['path']['opportunityId'] : null,
  targetStage: isObj(op.payload['body']) && typeof op.payload['body']['pipelineStageId'] === 'string' ? op.payload['body']['pipelineStageId'] : null,
});

const opportunityStage: OpHandler = {
  endpoint: 'E-18',

  async find(ctx): Promise<FindResult> {
    const d = stageDetails(ctx.op);
    if (!d.stageKey || !d.oppRowId || !d.opportunityId || !d.targetStage) return { kind: 'STOP', state: 'REJECTED', reason: 'BAD_PAYLOAD' };
    const row = await oppRow(ctx.cloud.db, d.oppRowId);
    if (!row || row.ghl_opportunity_id !== d.opportunityId) return { kind: 'STOP', state: 'REJECTED', reason: 'OPPORTUNITY_NOT_MAPPED' };
    if (!row.managed || row.staff_changed) return { kind: 'STOP', state: 'CANCELLED', reason: 'UNMANAGED' };
    if (rankOf(row.last_written_stage_key) >= STAGE_RANK[d.stageKey]) return { kind: 'STOP', state: 'CANCELLED', reason: 'SUPERSEDED' };
    const o = await readOpp(ctx, d.opportunityId);
    if (!o) return { kind: 'STOP', state: 'REJECTED', reason: 'OPPORTUNITY_GONE' };
    if (o.pipelineStageId === d.targetStage && o.pipelineId === d.expectedPipeline && o.status === 'open') return { kind: 'FOUND', externalId: d.opportunityId };
    // The E-16 read before the move: anything other than what we last wrote (or read) means staff own it now.
    if (o.pipelineId !== d.expectedPipeline || o.status !== 'open' || o.pipelineStageId !== d.expectedStage) {
      return { kind: 'STOP', state: 'CANCELLED', reason: 'STAFF_CHANGED' };
    }
    return { kind: 'ABSENT' };
  },

  async build(ctx) {
    const d = stageDetails(ctx.op);
    if (!d.opportunityId || !d.targetStage) return { refuse: 'BAD_PAYLOAD' };
    // Only the stage: never status, never won or lost.
    return { endpoint: 'E-18', input: { path: { opportunityId: d.opportunityId }, body: { pipelineStageId: d.targetStage } }, expect: (b) => isObj(b) };
  },

  extractId(_body, op) {
    return stageDetails(op).opportunityId;
  },

  async verify(ctx, id): Promise<VerifyResult> {
    const d = stageDetails(ctx.op);
    const o = await readOpp(ctx, id);
    if (!o) return { kind: 'ABSENT' };
    return o.pipelineStageId === d.targetStage ? { kind: 'CONFIRMED', info: { read_status: o.status } } : { kind: 'DIVERGED', reason: 'STAGE_NOT_SET' };
  },

  async onConfirmed(tx, ctx) {
    const d = stageDetails(ctx.op);
    if (!d.oppRowId || !d.stageKey) return;
    await tx.query(
      `UPDATE ghl_opportunities SET last_written_stage_key = $2, last_written_stage_id = $3, last_written_at = now(),
              last_read_stage_id = $3, last_read_status = 'open', last_read_at = now(), updated_at = now()
        WHERE opp_row_id = $1 AND link_id = $4 AND managed`,
      [d.oppRowId, d.stageKey, d.targetStage, ctx.link.link_id],
    );
    await evaluateStage(tx, ctx.link, d.oppRowId);
  },

  async onStopped(tx, ctx, _state, reason) {
    if (reason !== 'STAFF_CHANGED') return;
    const d = stageDetails(ctx.op);
    if (!d.oppRowId) return;
    await markStaffOwned(tx, ctx.link, d.oppRowId, ctx.op.ghl_op_id, ctx.op.lead_id);
  },
};

/** Staff took the opportunity over: never written again; its leads show STAFF_OWNED; an operator item opens. */
export async function markStaffOwned(tx: Db, link: LinkRow, oppRowId: string, opId: string, leadId: string | null): Promise<void> {
  const row = await tx.one<OppRow>(
    `UPDATE ghl_opportunities SET managed = false, staff_changed = true, updated_at = now() WHERE opp_row_id = $1 AND link_id = $2 RETURNING *`,
    [oppRowId, link.link_id],
  );
  if (!row) return;
  await openOpAttention(
    tx,
    { tenantId: link.tenant_id, dealershipId: link.dealership_id, linkId: link.link_id },
    'GHL_STAFF_CHANGED',
    opId,
    leadId,
    'Staff changed this opportunity in GHL; Meta Lister no longer moves it.',
    { opp_row_id: oppRowId },
    'info',
  );
  const leads = await tx.query<{ lead_id: string }>('SELECT lead_id FROM ghl_lead_opportunities WHERE link_id = $1 AND opp_row_id = $2', [link.link_id, oppRowId]);
  await setSyncStatus(tx, link, leads.map((l) => l.lead_id), 'STAFF_OWNED', null);
}

export const opportunityHandlers: Partial<Record<OpKind, OpHandler>> = {
  OPPORTUNITY_CREATE: opportunityCreate,
  OPPORTUNITY_STAGE: opportunityStage,
};
