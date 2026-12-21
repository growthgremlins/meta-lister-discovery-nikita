import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import type { LinkRow } from '../ghl/links.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { facebookPostingOnSql } from '../services/facebook-posting.js';
import { tenantScope } from './queries.js';

/*
 * Read-only queries the GHL status pages need beyond getGhlStatus (task ghl-4-dashboard). The list is scoped with the
 * tenant filter; everything else is read for one link that was already loaded for the signed-in staff member, and is
 * filtered by that link's tenant, dealership and id.
 */

/** Every dealership the staff member may see, each with its current GHL link (the newest that is not disabled). */
export async function ghlOverview(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT d.dealership_id, d.tenant_id, d.name, l.link_id, l.ghl_location_id, l.state, l.write_mode, l.environment,
            l.last_verification, l.verified_at,
            (SELECT count(*)::int FROM ghl_attention a
              WHERE a.tenant_id = d.tenant_id AND a.dealership_id = d.dealership_id AND a.link_id = l.link_id AND a.resolved_at IS NULL) AS open_attention
       FROM dealerships d
       LEFT JOIN LATERAL (
         SELECT * FROM ghl_location_links k
          WHERE k.tenant_id = d.tenant_id AND k.dealership_id = d.dealership_id AND k.state <> 'DISABLED'
          ORDER BY k.created_at DESC LIMIT 1
       ) l ON true
      WHERE ($1::text IS NULL OR d.tenant_id = $1)
      ORDER BY d.name, d.dealership_id
      LIMIT 500`,
    [tenantScope(staff)],
  );
}

/** One dealership, or 404 when it does not exist or belongs to another tenant. */
export async function ghlDealership(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const row = await cloud.db.one('SELECT dealership_id, tenant_id, name, timezone FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!row) throw notFound();
  assertTenantAccess(staff, row['tenant_id'] as string);
  return row;
}

/** The link's most recent appointments, newest slot first. */
export async function appointmentsOf(db: Db, link: LinkRow): Promise<Row[]> {
  return db.query(
    `SELECT appointment_id, subject_kind, lead_id, state, slot_start, verified_status, changed_externally, failure_code, closed_at
       FROM ghl_appointments WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3
      ORDER BY slot_start DESC, appointment_id LIMIT 20`,
    [link.tenant_id, link.dealership_id, link.link_id],
  );
}

/** Operations whose outcome staff need to look at: unknown, diverged from GHL, or refused by GHL. */
export async function opsNeedingAttention(db: Db, link: LinkRow): Promise<Row[]> {
  return db.query(
    `SELECT ghl_op_id, kind, state, failure_reason, lead_id, appointment_id, external_id, updated_at
       FROM ghl_operations WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND state IN ('UNKNOWN', 'DIVERGED', 'REJECTED')
      ORDER BY updated_at DESC, ghl_op_id LIMIT 50`,
    [link.tenant_id, link.dealership_id, link.link_id],
  );
}

/** Lead syncs that did not go through, with the stored error code. */
export async function leadSyncProblems(db: Db, link: LinkRow): Promise<Row[]> {
  return db.query(
    `SELECT lead_id, status, last_error_code, updated_at
       FROM ghl_lead_sync WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND status IN ('FAILED', 'UNKNOWN', 'NEEDS_CONFIGURATION')
      ORDER BY updated_at DESC, lead_id LIMIT 50`,
    [link.tenant_id, link.dealership_id, link.link_id],
  );
}

/** One row per account of the link's dealership, with the account's salesperson route on this link, if any (#362). */
export interface SalespersonRow {
  account_id: string;
  display_name: string;
  platform: string;
  status: string;
  facebook_posting: boolean;
  salesperson_name: string | null;
  ghl_user_id: string | null;
  calendar_id: string | null;
  appointment_minutes: number | null;
  notify_phone_e164: string | null;
  notify_consent_at: unknown;
  route_enabled: boolean | null;
}

export async function salespersonRows(db: Db, link: LinkRow): Promise<SalespersonRow[]> {
  return db.query<SalespersonRow>(
    `SELECT a.account_id, a.display_name, a.platform, a.status, ${facebookPostingOnSql('a')} AS facebook_posting,
            r.salesperson_name, r.ghl_user_id, r.calendar_id, r.appointment_minutes, r.notify_phone_e164, r.notify_consent_at,
            r.enabled AS route_enabled
       FROM accounts a
       LEFT JOIN ghl_salesperson_routes r ON r.link_id = $3 AND r.account_id = a.account_id AND r.dealership_id = a.dealership_id
      WHERE a.tenant_id = $1 AND a.dealership_id = $2
      ORDER BY (a.platform = 'testmarket'), a.display_name, a.account_id`,
    [link.tenant_id, link.dealership_id, link.link_id],
  );
}

/** One account of the link's dealership, or 404. */
export async function salespersonRow(db: Db, link: LinkRow, accountId: string): Promise<SalespersonRow> {
  const row = (await salespersonRows(db, link)).find((r) => r.account_id === accountId);
  if (!row) throw notFound();
  return row;
}
