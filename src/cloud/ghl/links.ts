// GHL location links (task ghl-1): one link binds one dealership to one GHL location. Staff configure it here; every
// read and change is checked against the link's tenant, and another tenant's link simply does not exist (404).
//
// - Creating a link: platform_admin, or the tenant_admin of that dealership's tenant. A new link starts with write
//   mode OFF and auto trigger NONE (rule 1).
// - Any write mode other than OFF is set by a platform_admin only, and audited.
// - Disabling a link revokes its credentials in the same transaction.
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { isUniqueViolation } from '../db/db.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { assertTenantAccess, audit, iso, notFound } from '../services/util.js';

export type LinkEnvironment = 'sandbox' | 'production';
export type LinkState = 'ACTIVE' | 'PAUSED' | 'DISABLED';
export type WriteMode = 'OFF' | 'SYNTHETIC_ONLY' | 'TESTMARKET';
export type AutoTrigger = 'NONE' | 'ENGAGED';

export interface LinkRow {
  link_id: string;
  tenant_id: string;
  dealership_id: string;
  ghl_location_id: string;
  environment: LinkEnvironment;
  state: LinkState;
  paused_reason: string | null;
  write_mode: WriteMode;
  auto_sync_trigger: AutoTrigger;
  location_name: string | null;
  location_timezone: string | null;
  verified_at: unknown;
  last_verification: Record<string, unknown> | null;
  pipeline_id: string | null;
  stage_new_lead_id: string | null;
  stage_engaged_id: string | null;
  stage_appointment_booked_id: string | null;
  stage_appointment_completed_id: string | null;
  calendar_id: string | null;
  lead_ref_custom_field_id: string | null;
  opportunity_custom_field_ids: Record<string, string>;
  appointment_status_on_create: 'new' | 'confirmed';
  /** Free-form settings without a column; ghl-3 reads details.booking (lead time, horizon, duration, address). */
  details: Record<string, unknown>;
  created_at: unknown;
  updated_at: unknown;
  disabled_at: unknown;
}

export const STAGE_FIELDS = ['stage_new_lead_id', 'stage_engaged_id', 'stage_appointment_booked_id', 'stage_appointment_completed_id'] as const;

/** The fields staff may change with updateLink (ids GHL gave us, and the modes). */
export interface LinkPatch {
  environment?: LinkEnvironment;
  write_mode?: WriteMode;
  auto_sync_trigger?: AutoTrigger;
  pipeline_id?: string | null;
  stage_new_lead_id?: string | null;
  stage_engaged_id?: string | null;
  stage_appointment_booked_id?: string | null;
  stage_appointment_completed_id?: string | null;
  calendar_id?: string | null;
  lead_ref_custom_field_id?: string | null;
  opportunity_custom_field_ids?: Record<string, string>;
  appointment_status_on_create?: 'new' | 'confirmed';
}

const PATCH_COLUMNS: (keyof LinkPatch)[] = [
  'environment',
  'write_mode',
  'auto_sync_trigger',
  'pipeline_id',
  ...STAGE_FIELDS,
  'calendar_id',
  'lead_ref_custom_field_id',
  'opportunity_custom_field_ids',
  'appointment_status_on_create',
];

export function requireAdmin(staff: StaffPrincipal): void {
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
}

function requirePlatformAdmin(staff: StaffPrincipal): void {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
}

const tenantScope = (staff: StaffPrincipal): string | null => (staff.role === 'platform_admin' ? null : staff.tenantId);

/** The link, if the staff member may see it; otherwise 404, the same answer as for a link that does not exist. */
export async function loadLinkFor(db: Db, staff: StaffPrincipal, linkId: string, lock = false): Promise<LinkRow> {
  const row = await db.one<LinkRow>(
    `SELECT * FROM ghl_location_links WHERE link_id = $1 AND ($2::text IS NULL OR tenant_id = $2)${lock ? ' FOR UPDATE' : ''}`,
    [linkId, tenantScope(staff)],
  );
  if (!row) throw notFound();
  assertTenantAccess(staff, row.tenant_id);
  return row;
}

export interface LinkView {
  link_id: string;
  tenant_id: string;
  dealership_id: string;
  ghl_location_id: string;
  environment: LinkEnvironment;
  state: LinkState;
  paused_reason: string | null;
  write_mode: WriteMode;
  auto_sync_trigger: AutoTrigger;
  location_name: string | null;
  location_timezone: string | null;
  verified_at: string | null;
  pipeline_id: string | null;
  stage_new_lead_id: string | null;
  stage_engaged_id: string | null;
  stage_appointment_booked_id: string | null;
  stage_appointment_completed_id: string | null;
  calendar_id: string | null;
  lead_ref_custom_field_id: string | null;
  opportunity_custom_field_ids: Record<string, string>;
  appointment_status_on_create: 'new' | 'confirmed';
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
}

export function linkView(r: LinkRow): LinkView {
  return {
    link_id: r.link_id,
    tenant_id: r.tenant_id,
    dealership_id: r.dealership_id,
    ghl_location_id: r.ghl_location_id,
    environment: r.environment,
    state: r.state,
    paused_reason: r.paused_reason,
    write_mode: r.write_mode,
    auto_sync_trigger: r.auto_sync_trigger,
    location_name: r.location_name,
    location_timezone: r.location_timezone,
    verified_at: r.verified_at ? iso(r.verified_at) : null,
    pipeline_id: r.pipeline_id,
    stage_new_lead_id: r.stage_new_lead_id,
    stage_engaged_id: r.stage_engaged_id,
    stage_appointment_booked_id: r.stage_appointment_booked_id,
    stage_appointment_completed_id: r.stage_appointment_completed_id,
    calendar_id: r.calendar_id,
    lead_ref_custom_field_id: r.lead_ref_custom_field_id,
    opportunity_custom_field_ids: r.opportunity_custom_field_ids ?? {},
    appointment_status_on_create: r.appointment_status_on_create,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    disabled_at: r.disabled_at ? iso(r.disabled_at) : null,
  };
}

export async function createLink(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { dealership_id: string; ghl_location_id: string; environment: LinkEnvironment },
): Promise<LinkView> {
  const dealership = await cloud.db.one<{ dealership_id: string; tenant_id: string }>(
    'SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1 AND ($2::text IS NULL OR tenant_id = $2)',
    [input.dealership_id, tenantScope(staff)],
  );
  if (!dealership) throw notFound();
  assertTenantAccess(staff, dealership.tenant_id);
  requireAdmin(staff);
  const linkId = newId('gll');
  try {
    const row = await cloud.db.tx(async (db) => {
      const created = await db.one<LinkRow>(
        `INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, write_mode, auto_sync_trigger, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, 'OFF', 'NONE', $6, $6) RETURNING *`,
        [linkId, dealership.tenant_id, dealership.dealership_id, input.ghl_location_id, input.environment, staff.userId],
      );
      await audit(db, {
        tenantId: dealership.tenant_id,
        actorType: 'staff',
        actorId: staff.userId,
        action: 'GHL_LINK_CREATED',
        target: linkId,
        data: { dealership_id: dealership.dealership_id, ghl_location_id: input.ghl_location_id, environment: input.environment },
      });
      return created!;
    });
    return linkView(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'GHL_LINK_EXISTS', 'this dealership or this GHL location already has a link that is not disabled');
    throw err;
  }
}

export async function listLinks(cloud: Cloud, staff: StaffPrincipal, filter: { dealershipId?: string } = {}): Promise<LinkView[]> {
  const rows = await cloud.db.query<LinkRow>(
    `SELECT * FROM ghl_location_links WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR dealership_id = $2)
      ORDER BY created_at, link_id LIMIT 500`,
    [tenantScope(staff), filter.dealershipId ?? null],
  );
  return rows.map(linkView);
}

export async function updateLink(cloud: Cloud, staff: StaffPrincipal, linkId: string, patch: LinkPatch): Promise<LinkView> {
  requireAdmin(staff);
  const changed = PATCH_COLUMNS.filter((c) => patch[c] !== undefined);
  if (changed.length === 0) throw new HttpError(400, 'INVALID_INPUT', 'nothing to change');
  return cloud.db.tx(async (db) => {
    const link = await loadLinkFor(db, staff, linkId, true);
    if (link.state === 'DISABLED') throw new HttpError(409, 'GHL_LINK_DISABLED');
    const next = { ...link, ...patch } as LinkRow;
    // Writing into GHL, or changing where writes go while they are on, is a platform_admin decision (rule 1).
    const writeModeChanges = patch.write_mode !== undefined && patch.write_mode !== link.write_mode;
    if ((writeModeChanges && patch.write_mode !== 'OFF') || (next.write_mode !== 'OFF' && patch.environment !== undefined && patch.environment !== link.environment)) {
      requirePlatformAdmin(staff);
    }
    if (next.write_mode === 'TESTMARKET' && next.environment !== 'sandbox') {
      throw new HttpError(400, 'GHL_TESTMARKET_ONLY_SANDBOX', 'testmarket writes go only to a sandbox location');
    }
    if (!next.pipeline_id && STAGE_FIELDS.some((f) => next[f])) {
      throw new HttpError(400, 'GHL_STAGES_NEED_PIPELINE', 'stage ids need a pipeline id');
    }
    const sets = changed.map((c, i) => `${c} = $${i + 3}${c === 'opportunity_custom_field_ids' ? '::jsonb' : ''}`);
    const values = changed.map((c) => (c === 'opportunity_custom_field_ids' ? JSON.stringify(patch[c]) : patch[c]));
    const row = await db.one<LinkRow>(
      `UPDATE ghl_location_links SET ${sets.join(', ')}, updated_by = $2, updated_at = now() WHERE link_id = $1 RETURNING *`,
      [link.link_id, staff.userId, ...values],
    );
    const before = Object.fromEntries(changed.map((c) => [c, link[c]]));
    const after = Object.fromEntries(changed.map((c) => [c, patch[c]]));
    await audit(db, { tenantId: link.tenant_id, actorType: 'staff', actorId: staff.userId, action: 'GHL_LINK_UPDATED', target: link.link_id, data: { before, after } });
    if (writeModeChanges) {
      await audit(db, {
        tenantId: link.tenant_id,
        actorType: 'staff',
        actorId: staff.userId,
        action: 'GHL_WRITE_MODE_CHANGED',
        target: link.link_id,
        data: { from: link.write_mode, to: patch.write_mode, environment: next.environment },
      });
    }
    return linkView(row!);
  });
}

/** Stops all GHL work on the link. Any staff member of the tenant may pause (a safety stop). */
export async function pauseLink(cloud: Cloud, staff: StaffPrincipal, linkId: string, reason: string): Promise<LinkView> {
  return setState(cloud, staff, linkId, 'GHL_LINK_PAUSED', async (db, link) => {
    if (link.state === 'DISABLED') throw new HttpError(409, 'GHL_LINK_DISABLED');
    return db.one<LinkRow>(
      "UPDATE ghl_location_links SET state = 'PAUSED', paused_reason = $2, updated_by = $3, updated_at = now() WHERE link_id = $1 RETURNING *",
      [link.link_id, reason, staff.userId],
    );
  }, { reason });
}

export async function resumeLink(cloud: Cloud, staff: StaffPrincipal, linkId: string): Promise<LinkView> {
  requireAdmin(staff);
  return setState(cloud, staff, linkId, 'GHL_LINK_RESUMED', async (db, link) => {
    if (link.state === 'DISABLED') throw new HttpError(409, 'GHL_LINK_DISABLED');
    return db.one<LinkRow>(
      "UPDATE ghl_location_links SET state = 'ACTIVE', paused_reason = NULL, updated_by = $2, updated_at = now() WHERE link_id = $1 RETURNING *",
      [link.link_id, staff.userId],
    );
  });
}

/** Ends the link for good: its tokens are revoked (ciphertext erased) in the same transaction. */
export async function disableLink(cloud: Cloud, staff: StaffPrincipal, linkId: string): Promise<LinkView> {
  requireAdmin(staff);
  return setState(cloud, staff, linkId, 'GHL_LINK_DISABLED', async (db, link) => {
    if (link.state === 'DISABLED') return link;
    const revoked = await db.query<{ token_fingerprint: string }>(
      `UPDATE ghl_credentials SET state = 'REVOKED', token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL,
              revoked_at = now(), updated_at = now(), last_auth_error = COALESCE(last_auth_error, 'link disabled')
        WHERE link_id = $1 AND dealership_id = $2 AND state <> 'REVOKED' RETURNING token_fingerprint`,
      [link.link_id, link.dealership_id],
    );
    await db.query(
      "UPDATE ghl_attention SET resolved_at = now(), resolved_by = $3, resolution = 'link disabled' WHERE link_id = $1 AND dealership_id = $2 AND resolved_at IS NULL",
      [link.link_id, link.dealership_id, staff.userId],
    );
    const row = await db.one<LinkRow>(
      "UPDATE ghl_location_links SET state = 'DISABLED', disabled_at = now(), write_mode = 'OFF', auto_sync_trigger = 'NONE', updated_by = $2, updated_at = now() WHERE link_id = $1 RETURNING *",
      [link.link_id, staff.userId],
    );
    if (revoked.length > 0) {
      await audit(db, {
        tenantId: link.tenant_id,
        actorType: 'staff',
        actorId: staff.userId,
        action: 'GHL_CREDENTIAL_REVOKED',
        target: link.link_id,
        data: { fingerprints: revoked.map((r) => r.token_fingerprint), reason: 'link disabled' },
      });
    }
    return row;
  });
}

async function setState(
  cloud: Cloud,
  staff: StaffPrincipal,
  linkId: string,
  action: string,
  change: (db: Db, link: LinkRow) => Promise<LinkRow | undefined>,
  data: Record<string, unknown> = {},
): Promise<LinkView> {
  return cloud.db.tx(async (db) => {
    const link = await loadLinkFor(db, staff, linkId, true);
    const row = (await change(db, link))!;
    if (row !== link) {
      await audit(db, { tenantId: link.tenant_id, actorType: 'staff', actorId: staff.userId, action, target: link.link_id, data: { from: link.state, to: row.state, ...data } });
    }
    return linkView(row);
  });
}

// The per-salesperson calendar (ghl-13 kept it in details.calendars_by_account) moved to the ghl_salesperson_routes
// table (#362, migration 0048): see routes.ts.
