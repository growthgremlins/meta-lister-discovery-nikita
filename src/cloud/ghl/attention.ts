// Open items for an operator (ghl_attention): one open row per problem, keyed by open_key such as
// GHL_AUTH_REQUIRED:<link_id>. Texts are short and plain: never a token and never a buyer phone or email (the table
// checks the latter).
import type { Db } from '../db/db.js';
import { newId } from '../../shared/ids.js';

export type AttentionKind =
  | 'GHL_AUTH_REQUIRED'
  | 'GHL_SCOPE_MISSING'
  | 'GHL_TIMEZONE_MISMATCH'
  | 'GHL_CONFIG_MISSING'
  | 'GHL_RATE_DAILY_EXHAUSTED'
  // Operation items (ghl-2), one per operation: open_key <kind>:<ghl_op_id>.
  | 'GHL_OP_UNKNOWN'
  | 'GHL_OP_REJECTED'
  | 'GHL_NOT_SENT_EXHAUSTED'
  | 'GHL_DIVERGED'
  | 'GHL_STAFF_CHANGED'
  | 'GHL_CONFIG_DRIFT'
  // Appointment items (ghl-3), one per appointment: open_key <kind>:<appointment_id>.
  | 'GHL_BOOKING_UNKNOWN'
  | 'GHL_APPOINTMENT_CHANGED'
  // Salesperson route items (#362), one per account of a link: open_key <kind>:<link_id>:<account_id>.
  | 'GHL_ROUTE_INVALID'
  // After a verified booking (issue #363), one per appointment: no salesperson phone or consent, the text failed (critical,
  // so the alert webhook carries it), or the late buyer confirmation was held for a person.
  | 'GHL_NOTIFY_NOT_CONFIGURED'
  | 'GHL_NOTIFY_FAILED'
  | 'GHL_LATE_CONFIRMATION_HELD';

export interface AttentionScope {
  tenantId: string;
  dealershipId: string;
  linkId: string;
}

export const attentionKey = (kind: AttentionKind, linkId: string): string => `${kind}:${linkId}`;

/** The key of an item about one account's salesperson route on a link (#362). */
export const routeAttentionKey = (kind: AttentionKind, linkId: string, accountId: string): string => `${kind}:${linkId}:${accountId}`;

/** Opens (or refreshes) the item about one account's route: GHL_CONFIG_MISSING (no usable route) or GHL_ROUTE_INVALID (verify failed). */
export async function openRouteAttention(
  db: Db,
  scope: AttentionScope,
  accountId: string,
  kind: 'GHL_CONFIG_MISSING' | 'GHL_ROUTE_INVALID',
  summary: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, severity, open_key, summary, details)
     VALUES ($1, $2, $3, $4, $5, 'warning', $6, $7, $8::jsonb)
     ON CONFLICT (dealership_id, open_key) WHERE resolved_at IS NULL AND open_key IS NOT NULL
     DO UPDATE SET summary = EXCLUDED.summary, details = EXCLUDED.details`,
    [newId('gat'), scope.tenantId, scope.dealershipId, scope.linkId, kind, routeAttentionKey(kind, scope.linkId, accountId), summary, JSON.stringify({ ...details, account_id: accountId })],
  );
}

/** Resolves the open route item of this kind for one account, if there is one. */
export async function resolveRouteAttention(db: Db, scope: AttentionScope, accountId: string, kind: 'GHL_CONFIG_MISSING' | 'GHL_ROUTE_INVALID', resolution: string, resolvedBy: string | null = null): Promise<void> {
  await db.query(
    `UPDATE ghl_attention SET resolved_at = now(), resolved_by = $4, resolution = $5
      WHERE dealership_id = $1 AND tenant_id = $2 AND open_key = $3 AND resolved_at IS NULL`,
    [scope.dealershipId, scope.tenantId, routeAttentionKey(kind, scope.linkId, accountId), resolvedBy, resolution],
  );
}

/** Opens the item unless the same one is already open; refreshes its summary and details when it is. */
export async function openAttention(
  db: Db,
  scope: AttentionScope,
  kind: AttentionKind,
  summary: string,
  details: Record<string, unknown> = {},
  severity: 'info' | 'warning' | 'critical' = 'warning',
): Promise<void> {
  await db.query(
    `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, kind, severity, open_key, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (dealership_id, open_key) WHERE resolved_at IS NULL AND open_key IS NOT NULL
     DO UPDATE SET summary = EXCLUDED.summary, details = EXCLUDED.details, severity = EXCLUDED.severity`,
    [newId('gat'), scope.tenantId, scope.dealershipId, scope.linkId, kind, severity, attentionKey(kind, scope.linkId), summary, JSON.stringify(details)],
  );
}

/** Resolves the open item of this kind on this link, if there is one. */
export async function resolveAttention(db: Db, scope: AttentionScope, kind: AttentionKind, resolution: string, resolvedBy: string | null = null): Promise<void> {
  await db.query(
    `UPDATE ghl_attention SET resolved_at = now(), resolved_by = $4, resolution = $5
      WHERE dealership_id = $1 AND tenant_id = $2 AND open_key = $3 AND resolved_at IS NULL`,
    [scope.dealershipId, scope.tenantId, attentionKey(kind, scope.linkId), resolvedBy, resolution],
  );
}

/** Opens (or refreshes) the item of this kind for one ledger operation; open_key is <kind>:<ghl_op_id>. */
export async function openOpAttention(
  db: Db,
  scope: AttentionScope,
  kind: AttentionKind,
  opId: string,
  leadId: string | null,
  summary: string,
  details: Record<string, unknown> = {},
  severity: 'info' | 'warning' | 'critical' = 'warning',
): Promise<void> {
  await db.query(
    `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, ghl_op_id, lead_id, kind, severity, open_key, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (dealership_id, open_key) WHERE resolved_at IS NULL AND open_key IS NOT NULL
     DO UPDATE SET summary = EXCLUDED.summary, details = EXCLUDED.details, severity = EXCLUDED.severity`,
    [newId('gat'), scope.tenantId, scope.dealershipId, scope.linkId, opId, leadId, kind, severity, `${kind}:${opId}`, summary, JSON.stringify(details)],
  );
}

/** Resolves the open item of this kind for this operation, if there is one. */
export async function resolveOpAttention(db: Db, scope: AttentionScope, kind: AttentionKind, opId: string, resolution: string, resolvedBy: string | null = null): Promise<void> {
  await db.query(
    `UPDATE ghl_attention SET resolved_at = now(), resolved_by = $4, resolution = $5
      WHERE dealership_id = $1 AND tenant_id = $2 AND open_key = $3 AND resolved_at IS NULL`,
    [scope.dealershipId, scope.tenantId, `${kind}:${opId}`, resolvedBy, resolution],
  );
}

/** Opens (or refreshes) the item of this kind for one appointment; open_key is <kind>:<appointment_id>. */
export async function openAppointmentAttention(
  db: Db,
  scope: AttentionScope,
  kind: AttentionKind,
  appointmentId: string,
  leadId: string | null,
  summary: string,
  details: Record<string, unknown> = {},
  severity: 'info' | 'warning' | 'critical' = 'warning',
): Promise<void> {
  await db.query(
    `INSERT INTO ghl_attention (attention_id, tenant_id, dealership_id, link_id, appointment_id, lead_id, kind, severity, open_key, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (dealership_id, open_key) WHERE resolved_at IS NULL AND open_key IS NOT NULL
     DO UPDATE SET summary = EXCLUDED.summary, details = EXCLUDED.details, severity = EXCLUDED.severity`,
    [newId('gat'), scope.tenantId, scope.dealershipId, scope.linkId, appointmentId, leadId, kind, severity, `${kind}:${appointmentId}`, summary, JSON.stringify(details)],
  );
}

/** Resolves the open item of this kind for this appointment, if there is one. */
export async function resolveAppointmentAttention(
  db: Db,
  scope: AttentionScope,
  kind: AttentionKind,
  appointmentId: string,
  resolution: string,
  resolvedBy: string | null = null,
): Promise<void> {
  await db.query(
    `UPDATE ghl_attention SET resolved_at = now(), resolved_by = $4, resolution = $5
      WHERE dealership_id = $1 AND tenant_id = $2 AND open_key = $3 AND resolved_at IS NULL`,
    [scope.dealershipId, scope.tenantId, `${kind}:${appointmentId}`, resolvedBy, resolution],
  );
}

export interface AttentionView {
  attention_id: string;
  kind: string;
  severity: string;
  summary: string;
  opened_at: string;
  details: Record<string, unknown>;
}

export async function openAttentionFor(db: Db, scope: AttentionScope): Promise<AttentionView[]> {
  const rows = await db.query<Omit<AttentionView, 'opened_at'> & { opened_at: unknown }>(
    `SELECT attention_id, kind, severity, summary, opened_at, details FROM ghl_attention
      WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND resolved_at IS NULL ORDER BY opened_at, attention_id`,
    [scope.tenantId, scope.dealershipId, scope.linkId],
  );
  return rows.map((r) => ({ ...r, opened_at: (r.opened_at instanceof Date ? r.opened_at : new Date(String(r.opened_at))).toISOString() }));
}
