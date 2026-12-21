// GHL salesperson routes (issue #362, migration 0048): per (link, Facebook account), the salesperson's GHL calendar, GHL
// user, appointment length and notification phone. Booking, verification, contact tags and notes read the route; #363
// (the salesperson SMS) reads notify_phone_e164 and notify_consent_at through salespersonRouteFor.
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { audit, iso, notFound } from '../services/util.js';
import { resolveRouteAttention } from './attention.js';
import { loadLinkFor, requireAdmin, type LinkRow } from './links.js';

export interface SalespersonRoute {
  route_id: string;
  tenant_id: string;
  dealership_id: string;
  link_id: string;
  account_id: string;
  salesperson_name: string;
  /** The GHL user an appointment is assigned to; null only on a route moved from an old mapping without one. */
  ghl_user_id: string | null;
  calendar_id: string;
  appointment_minutes: number;
  /** The salesperson's own phone for operational texts (E.164), never a buyer's. */
  notify_phone_e164: string | null;
  /** When staff recorded that the salesperson agreed to operational texts (ISO), or null. */
  notify_consent_at: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface RouteRow extends Omit<SalespersonRoute, 'notify_consent_at' | 'created_at' | 'updated_at' | 'appointment_minutes'> {
  appointment_minutes: number | string;
  notify_consent_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export function routeView(r: RouteRow): SalespersonRoute {
  return {
    route_id: r.route_id,
    tenant_id: r.tenant_id,
    dealership_id: r.dealership_id,
    link_id: r.link_id,
    account_id: r.account_id,
    salesperson_name: r.salesperson_name,
    ghl_user_id: r.ghl_user_id,
    calendar_id: r.calendar_id,
    appointment_minutes: Number(r.appointment_minutes),
    notify_phone_e164: r.notify_phone_e164,
    notify_consent_at: r.notify_consent_at ? iso(r.notify_consent_at) : null,
    enabled: r.enabled,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

/**
 * The enabled salesperson route of one Facebook account on one GHL link, or null when there is none or it is disabled.
 * A cloud-internal read (no staff check): callers already hold the link and the account of one dealership.
 */
export async function salespersonRouteFor(db: Db, key: { linkId: string; accountId: string }): Promise<SalespersonRoute | null> {
  const row = await db.one<RouteRow>(
    'SELECT * FROM ghl_salesperson_routes WHERE link_id = $1 AND account_id = $2 AND enabled',
    [key.linkId, key.accountId],
  );
  return row ? routeView(row) : null;
}

// ---- staff changes (admin API and the GHL dashboard page) ----

/** A route as staff set it. notify_consent true records the consent time now (kept when already recorded); false clears it. */
export interface RouteInput {
  salesperson_name: string;
  calendar_id: string;
  ghl_user_id?: string | null;
  appointment_minutes?: number;
  notify_phone_e164?: string | null;
  notify_consent?: boolean;
  enabled?: boolean;
}

const GHL_ID = /^[A-Za-z0-9_-]{1,100}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
export const DEFAULT_APPOINTMENT_MINUTES = 30;

/** The phone as staff may see it: only the last 4 digits. */
export const maskPhone = (p: string | null): string | null => (p ? `•••${p.slice(-4)}` : null);

function bad(message: string): never {
  throw new HttpError(400, 'INVALID_INPUT', message);
}

/**
 * The input checked and normalized; every refusal names the field, never echoes a phone. enabled stays undefined when
 * omitted: a new route starts on, an edited one keeps its stored value (setSalespersonRoute).
 */
export function checkRouteInput(input: RouteInput): Required<Omit<RouteInput, 'notify_consent' | 'enabled'>> & { notify_consent: boolean | undefined; enabled: boolean | undefined } {
  const name = typeof input.salesperson_name === 'string' ? input.salesperson_name.trim() : '';
  if (name.length < 1 || name.length > 120) bad('salesperson_name must be 1 to 120 characters');
  if (typeof input.calendar_id !== 'string' || !GHL_ID.test(input.calendar_id.trim())) bad('calendar_id is not a GHL id');
  const user = input.ghl_user_id === undefined || input.ghl_user_id === null || input.ghl_user_id === '' ? null : input.ghl_user_id;
  if (user !== null && (typeof user !== 'string' || !GHL_ID.test(user.trim()))) bad('ghl_user_id is not a GHL id');
  const minutes = input.appointment_minutes ?? DEFAULT_APPOINTMENT_MINUTES;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 480) bad('appointment_minutes must be a whole number from 5 to 480');
  const rawPhone = input.notify_phone_e164 === undefined || input.notify_phone_e164 === null ? '' : String(input.notify_phone_e164).replace(/[\s().-]/g, '');
  const phone = rawPhone === '' ? null : rawPhone;
  if (phone !== null && !E164.test(phone)) bad('notify_phone_e164 must be a phone number in E.164 form, such as +15125550100');
  if (input.notify_consent === true && phone === null) bad('consent to texts needs a notification phone');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') bad('enabled must be true or false');
  return {
    salesperson_name: name,
    calendar_id: input.calendar_id.trim(),
    ghl_user_id: user === null ? null : user.trim(),
    appointment_minutes: minutes,
    notify_phone_e164: phone,
    notify_consent: input.notify_consent,
    enabled: input.enabled,
  };
}

/** What an audit row keeps of a route: no phone, only its last 4 digits. */
const auditOf = (r: SalespersonRoute | null) =>
  r && {
    salesperson_name: r.salesperson_name,
    calendar_id: r.calendar_id,
    ghl_user_id: r.ghl_user_id,
    appointment_minutes: r.appointment_minutes,
    notify_phone: maskPhone(r.notify_phone_e164),
    notify_consent: r.notify_consent_at !== null,
    enabled: r.enabled,
  };

async function accountOfLink(db: Db, link: LinkRow, accountId: string): Promise<{ account_id: string; display_name: string }> {
  const account = await db.one<{ account_id: string; display_name: string }>(
    'SELECT account_id, display_name FROM accounts WHERE account_id = $1 AND tenant_id = $2 AND dealership_id = $3',
    [accountId, link.tenant_id, link.dealership_id],
  );
  if (!account) throw notFound();
  return account;
}

/**
 * Sets (creates or replaces) the route of one account of the link's dealership. Without `enabled` a new route starts
 * on and an existing one keeps its on/off state. An admin change, audited
 * GHL_SALESPERSON_ROUTE_SET without the phone; another tenant's link or another dealership's account is 404. It sends
 * nothing to GHL: verifyLink checks the calendar and the user.
 */
export async function setSalespersonRoute(cloud: Cloud, staff: StaffPrincipal, linkId: string, accountId: string, input: RouteInput): Promise<SalespersonRoute> {
  requireAdmin(staff);
  const v = checkRouteInput(input);
  return cloud.db.tx(async (db) => {
    const link = await loadLinkFor(db, staff, linkId, true);
    if (link.state === 'DISABLED') throw new HttpError(409, 'GHL_LINK_DISABLED');
    await accountOfLink(db, link, accountId);
    const prior = await db.one<RouteRow>('SELECT * FROM ghl_salesperson_routes WHERE link_id = $1 AND account_id = $2 FOR UPDATE', [link.link_id, accountId]);
    // Consent: true keeps an earlier time for the same phone, false or a new phone without true clears it.
    // An edit without enabled never turns a turned-off route back on; that is enabled true or the enable button.
    const enabled = v.enabled ?? prior?.enabled ?? true;
    const keepConsent = prior?.notify_consent_at && prior.notify_phone_e164 === v.notify_phone_e164 && v.notify_consent !== false;
    const row = await db.one<RouteRow>(
      `INSERT INTO ghl_salesperson_routes (route_id, tenant_id, dealership_id, link_id, account_id, salesperson_name, ghl_user_id, calendar_id,
              appointment_minutes, notify_phone_e164, notify_consent_at, enabled, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10, $11, CASE WHEN $14::boolean THEN now() ELSE $9::timestamptz END, $12, $13, $13)
       ON CONFLICT (link_id, account_id) DO UPDATE SET salesperson_name = EXCLUDED.salesperson_name, ghl_user_id = EXCLUDED.ghl_user_id,
              calendar_id = EXCLUDED.calendar_id, appointment_minutes = EXCLUDED.appointment_minutes, notify_phone_e164 = EXCLUDED.notify_phone_e164,
              notify_consent_at = EXCLUDED.notify_consent_at, enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [newId('gsr'), link.tenant_id, link.dealership_id, link.link_id, accountId, v.salesperson_name, v.ghl_user_id, v.calendar_id,
        keepConsent ? iso(prior!.notify_consent_at) : null, v.appointment_minutes, v.notify_phone_e164, enabled, staff.userId,
        v.notify_consent === true && !keepConsent],
    );
    const after = routeView(row!);
    if (after.enabled && after.ghl_user_id) {
      await resolveRouteAttention(db, { tenantId: link.tenant_id, dealershipId: link.dealership_id, linkId: link.link_id }, accountId, 'GHL_CONFIG_MISSING', 'salesperson route set', staff.userId);
    }
    await audit(db, {
      tenantId: link.tenant_id,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'GHL_SALESPERSON_ROUTE_SET',
      target: link.link_id,
      data: { account_id: accountId, before: auditOf(prior ? routeView(prior) : null), after: auditOf(after) },
    });
    return after;
  });
}

/** Turns one account's route off (kept for the record, never used) or on again. Audited GHL_SALESPERSON_ROUTE_ENABLED. */
export async function setSalespersonRouteEnabled(cloud: Cloud, staff: StaffPrincipal, linkId: string, accountId: string, enabled: boolean): Promise<SalespersonRoute> {
  requireAdmin(staff);
  return cloud.db.tx(async (db) => {
    const link = await loadLinkFor(db, staff, linkId, true);
    const row = await db.one<RouteRow>(
      'UPDATE ghl_salesperson_routes SET enabled = $3, updated_by = $4, updated_at = now() WHERE link_id = $1 AND account_id = $2 RETURNING *',
      [link.link_id, accountId, enabled, staff.userId],
    );
    if (!row) throw notFound();
    const after = routeView(row);
    // Turned on with a GHL user, the account is bookable again: its open GHL_CONFIG_MISSING item closes, as on a set.
    if (after.enabled && after.ghl_user_id) {
      await resolveRouteAttention(db, { tenantId: link.tenant_id, dealershipId: link.dealership_id, linkId: link.link_id }, accountId, 'GHL_CONFIG_MISSING', 'salesperson route turned on', staff.userId);
    }
    await audit(db, { tenantId: link.tenant_id, actorType: 'staff', actorId: staff.userId, action: 'GHL_SALESPERSON_ROUTE_ENABLED', target: link.link_id, data: { account_id: accountId, enabled } });
    return after;
  });
}

/** Every route of the link (enabled or not), for staff who may see the link. */
export async function listSalespersonRoutes(db: Db, staff: StaffPrincipal, linkId: string): Promise<SalespersonRoute[]> {
  const link = await loadLinkFor(db, staff, linkId);
  const rows = await db.query<RouteRow>('SELECT * FROM ghl_salesperson_routes WHERE link_id = $1 ORDER BY salesperson_name, account_id', [link.link_id]);
  return rows.map(routeView);
}

/** A route as the admin API answers it: the notification phone masked to its last 4 digits, consent as yes or no. */
export function routePublicView(r: SalespersonRoute): Omit<SalespersonRoute, 'notify_phone_e164' | 'notify_consent_at'> & {
  notify_phone: string | null;
  notify_consent: boolean;
  notify_consent_at: string | null;
} {
  const { notify_phone_e164, ...rest } = r;
  return { ...rest, notify_phone: maskPhone(notify_phone_e164), notify_consent: r.notify_consent_at !== null };
}
