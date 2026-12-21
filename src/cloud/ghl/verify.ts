// Verification and discovery of a link (task ghl-1): read-only calls with the link's own token.
//
// - E-04: the location's name and timezone; a timezone other than the dealership's opens GHL_TIMEZONE_MISMATCH.
// - E-14: pipelines and their stages; E-19: calendars; E-05: contact custom fields.
// - Salesperson routes (#362): for each enabled route, E-19 and E-28 (the location's users) show whether its calendar
//   exists and is active, whether its GHL user exists and is a team member of the calendar, and whether the calendar's
//   timezone (when GHL reports one; the field is UNVERIFIED live) is the location's. A failing route opens one
//   GHL_ROUTE_INVALID item per account; a clean one resolves it. Users are kept by id and name only.
// - The result is a typed GhlConfigReport with a list of what is missing before the link can sync. A *_NOT_FOUND item
//   appears only when the read that would have found it succeeded.
// - All GHL calls happen first, outside any transaction (G1); one transaction then stores a redacted summary in
//   last_verification, opens or resolves the attention items, and writes the audit row.
import type { Cloud, StaffPrincipal } from '../context.js';
import { HttpError } from '../../shared/http.js';
import { audit } from '../services/util.js';
import { openAttention, openRouteAttention, resolveAttention, resolveRouteAttention } from './attention.js';
import type { CallOutcome } from './client.js';
import { linkScope, requireGhl } from './credentials.js';
import { GhlRefusedError, type EndpointId, type RequestInput } from './endpoints.js';
import { callForLink } from './gateway.js';
import { loadLinkFor, STAGE_FIELDS, type LinkRow } from './links.js';
import { scrubContactLike } from './contacts.js';
import { routeView, type RouteRow } from './routes.js';
import { SCOPE_PROBE_MESSAGE_ID } from './staff-contacts.js';
import type { GhlTarget } from './runtime.js';

/** The contact custom field key the integration stores its lead reference in (ghl-2 uses it). */
export const LEAD_REF_FIELD_KEY = 'contact.meta_lister_lead_ref';

export type ConnectionState =
  | 'OK'
  | 'NO_CREDENTIAL'
  | 'CREDENTIAL_INVALID'
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'WRONG_LOCATION'
  | 'RATE_LIMITED'
  | 'UNREACHABLE'
  | 'ERROR';

export type MissingCode =
  | 'NO_CREDENTIAL'
  | 'CREDENTIAL_INVALID'
  | 'NOT_CONNECTED'
  | 'NO_PIPELINE_MAPPED'
  | 'PIPELINE_NOT_FOUND'
  | 'NO_STAGE_MAPPED'
  | 'STAGE_NOT_FOUND'
  | 'NO_CALENDAR'
  | 'CALENDAR_NOT_FOUND'
  | 'NO_LEAD_REF_FIELD'
  | 'LEAD_REF_FIELD_NOT_FOUND'
  | 'TIMEZONE_MISMATCH'
  | 'READ_FAILED';

/** Why a salesperson route cannot be used (#362). */
export type RouteProblem =
  | 'NO_GHL_USER'
  | 'CALENDAR_NOT_FOUND'
  | 'CALENDAR_INACTIVE'
  | 'CALENDAR_TIMEZONE_MISMATCH'
  | 'USER_NOT_IN_LOCATION'
  | 'USER_NOT_TEAM_MEMBER'
  | 'NOT_CHECKED';

export interface RouteCheck {
  account_id: string;
  salesperson_name: string;
  calendar_id: string;
  ghl_user_id: string | null;
  problems: RouteProblem[];
}

export interface MissingItem {
  code: MissingCode;
  detail?: string;
}

export interface GhlConfigReport {
  /** SIMULATED (a loopback fake or simulator) or LIVE_GHL: how to label the result. */
  target: GhlTarget;
  link_id: string;
  ghl_location_id: string;
  environment: LinkRow['environment'];
  checked_at: string;
  connection: ConnectionState;
  location: { id: string; name: string | null; timezone: string | null } | null;
  dealership_timezone: string | null;
  pipelines: { id: string; name: string; stages: { id: string; name: string }[] }[] | null;
  calendars: { id: string; name: string; is_active: boolean; team_member_user_ids: string[]; timezone: string | null }[] | null;
  /** The location's GHL users (E-28), id and name only; null when the read failed or was not made. */
  users: { id: string; name: string }[] | null;
  /** Every enabled salesperson route of the link and what is wrong with it (#362). */
  routes: RouteCheck[];
  custom_fields: { id: string; name: string; field_key: string; data_type: string }[] | null;
  /** A contact custom field with the lead reference key, when one exists but is not mapped yet. */
  suggested_lead_ref_field_id: string | null;
  missing: MissingItem[];
  /**
   * Issue #363: the scopes the salesperson text needs, null until connected. message.readonly is probed with E-27 on an
   * id no message has (GHL answering that the message is not there means the scope is granted; 403 means missing).
   * message.write is never probed, since a probe would send an SMS: it is GRANTED or MISSING from the last text sent
   * through this link, otherwise NOT_CHECKED. UNVERIFIED against the live API. Not part of `missing`: a link that
   * sends no texts does not need them.
   */
  messaging_scopes: Record<'conversations/message.readonly' | 'conversations/message.write', ScopeState> | null;
}

export type ScopeState = 'GRANTED' | 'MISSING' | 'NOT_CHECKED';

type Read = { ok: true; body: Record<string, unknown> } | { ok: false; kind: CallOutcome['kind'] | 'REFUSED'; code?: string };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as Record<string, unknown>[]) : []);

function connectionOf(r: Exclude<Read, { ok: true }>): ConnectionState {
  if (r.kind === 'REFUSED') return r.code === 'NO_CREDENTIAL' ? 'NO_CREDENTIAL' : 'CREDENTIAL_INVALID';
  if (r.kind === 'AUTH') return 'AUTH_FAILED';
  if (r.kind === 'FORBIDDEN' || r.kind === 'NOT_FOUND') return 'FORBIDDEN';
  if (r.kind === 'RATE_LIMITED') return 'RATE_LIMITED';
  if (r.kind === 'NOT_SENT' || r.kind === 'AMBIGUOUS') return 'UNREACHABLE';
  return 'ERROR';
}

export async function verifyLink(cloud: Cloud, staff: StaffPrincipal, linkId: string): Promise<GhlConfigReport> {
  const link = await loadLinkFor(cloud.db, staff, linkId);
  const rt = requireGhl(cloud);
  if (link.state !== 'ACTIVE') throw new HttpError(409, 'GHL_LINK_NOT_ACTIVE', 'resume the link before verifying it');
  const dealership = await cloud.db.one<{ timezone: string }>('SELECT timezone FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [
    link.dealership_id,
    link.tenant_id,
  ]);
  const loc = link.ghl_location_id;

  const read = async (endpoint: EndpointId, input: RequestInput): Promise<Read> => {
    try {
      const out = await callForLink(cloud, link, endpoint, input, { priority: 1 });
      if (out.kind === 'OK') return { ok: true, body: out.body && typeof out.body === 'object' ? (out.body as Record<string, unknown>) : {} };
      return { ok: false, kind: out.kind };
    } catch (err) {
      if (err instanceof GhlRefusedError) return { ok: false, kind: 'REFUSED', code: err.code };
      throw err;
    }
  };

  const report: GhlConfigReport = {
    target: rt.target,
    link_id: link.link_id,
    ghl_location_id: loc,
    environment: link.environment,
    checked_at: new Date().toISOString(),
    connection: 'OK',
    location: null,
    dealership_timezone: dealership?.timezone ?? null,
    pipelines: null,
    calendars: null,
    users: null,
    routes: [],
    custom_fields: null,
    suggested_lead_ref_field_id: null,
    missing: [],
    messaging_scopes: null,
  };
  const missing = report.missing;

  const first = await read('E-04', { path: { locationId: loc } });
  if (!first.ok) {
    report.connection = connectionOf(first);
  } else {
    const l = (first.body['location'] ?? {}) as Record<string, unknown>;
    if (l['id'] !== loc) report.connection = 'WRONG_LOCATION';
    else report.location = { id: loc, name: str(l['name']) || null, timezone: str(l['timezone']) || null };
  }
  if (report.connection === 'NO_CREDENTIAL') missing.push({ code: 'NO_CREDENTIAL' });
  else if (report.connection === 'CREDENTIAL_INVALID' || report.connection === 'AUTH_FAILED') missing.push({ code: 'CREDENTIAL_INVALID' });
  else if (report.connection !== 'OK') missing.push({ code: 'NOT_CONNECTED', detail: report.connection });

  const connected = report.connection === 'OK';
  if (connected) {
    const [pipes, cals, fields] = [
      await read('E-14', { query: { locationId: loc } }),
      await read('E-19', { query: { locationId: loc } }),
      await read('E-05', { path: { locationId: loc }, query: { model: 'contact' } }),
    ];
    const probe = await read('E-27', { path: { messageId: SCOPE_PROBE_MESSAGE_ID } });
    const lastText = await cloud.db.one<{ state: string; failure_reason: string | null }>(
      `SELECT state, failure_reason FROM ghl_operations WHERE link_id = $1 AND kind = 'SALESPERSON_NOTIFY'
          AND (state IN ('ACKNOWLEDGED', 'CONFIRMED') OR failure_reason = 'SMS_FORBIDDEN') ORDER BY updated_at DESC LIMIT 1`,
      [link.link_id],
    );
    report.messaging_scopes = {
      'conversations/message.readonly': probe.ok || probe.kind === 'NOT_FOUND' ? 'GRANTED' : probe.kind === 'FORBIDDEN' ? 'MISSING' : 'NOT_CHECKED',
      'conversations/message.write': !lastText ? 'NOT_CHECKED' : lastText.failure_reason === 'SMS_FORBIDDEN' ? 'MISSING' : 'GRANTED',
    };
    if (pipes.ok) {
      report.pipelines = arr(pipes.body['pipelines']).map((p) => ({
        id: str(p['id']),
        name: str(p['name']),
        stages: arr(p['stages']).map((s) => ({ id: str(s['id']), name: str(s['name']) })),
      }));
    } else missing.push({ code: 'READ_FAILED', detail: `E-14 ${pipes.kind}` });
    if (cals.ok) {
      report.calendars = arr(cals.body['calendars']).map((c) => ({
        id: str(c['id']),
        name: str(c['name']),
        is_active: c['isActive'] !== false,
        team_member_user_ids: arr(c['teamMembers']).map((m) => str(m['userId'])).filter(Boolean),
        timezone: str(c['timezone']) || null,
      }));
    } else missing.push({ code: 'READ_FAILED', detail: `E-19 ${cals.kind}` });
    if (fields.ok) {
      report.custom_fields = arr(fields.body['customFields']).map((f) => ({
        id: str(f['id']),
        name: str(f['name']),
        field_key: str(f['fieldKey']),
        data_type: str(f['dataType']),
      }));
      report.suggested_lead_ref_field_id = report.custom_fields.find((f) => f.field_key === LEAD_REF_FIELD_KEY)?.id ?? null;
    } else missing.push({ code: 'READ_FAILED', detail: `E-05 ${fields.kind}` });
  }

  // What the link's configuration lacks, and what GHL does not have.
  if (!link.pipeline_id) missing.push({ code: 'NO_PIPELINE_MAPPED' });
  const pipeline = link.pipeline_id && report.pipelines ? report.pipelines.find((p) => p.id === link.pipeline_id) : undefined;
  if (link.pipeline_id && report.pipelines && !pipeline) missing.push({ code: 'PIPELINE_NOT_FOUND', detail: link.pipeline_id });
  for (const f of STAGE_FIELDS) {
    const id = link[f];
    if (!id) missing.push({ code: 'NO_STAGE_MAPPED', detail: f });
    else if (pipeline && !pipeline.stages.some((s) => s.id === id)) missing.push({ code: 'STAGE_NOT_FOUND', detail: f });
  }
  if (!link.calendar_id) missing.push({ code: 'NO_CALENDAR' });
  else if (report.calendars && !report.calendars.some((c) => c.id === link.calendar_id)) missing.push({ code: 'CALENDAR_NOT_FOUND', detail: link.calendar_id });
  if (!link.lead_ref_custom_field_id) missing.push({ code: 'NO_LEAD_REF_FIELD', detail: LEAD_REF_FIELD_KEY });
  else if (report.custom_fields && !report.custom_fields.some((c) => c.id === link.lead_ref_custom_field_id)) {
    missing.push({ code: 'LEAD_REF_FIELD_NOT_FOUND', detail: link.lead_ref_custom_field_id });
  }
  // The salesperson routes (#362): only enabled ones are used, so only they are checked.
  const routes = (await cloud.db.query<RouteRow>('SELECT * FROM ghl_salesperson_routes WHERE link_id = $1 AND enabled ORDER BY salesperson_name, account_id', [link.link_id])).map(routeView);
  if (connected && routes.length > 0) {
    const users = await read('E-28', { query: { locationId: loc } });
    if (users.ok) report.users = arr(users.body['users']).map((u) => ({ id: str(u['id']), name: str(u['name']) || [str(u['firstName']), str(u['lastName'])].join(' ').trim() }));
  }
  const locationTz = report.location?.timezone ?? link.location_timezone;
  report.routes = routes.map((r) => {
    const problems: RouteProblem[] = [];
    if (!r.ghl_user_id) problems.push('NO_GHL_USER');
    const cal = report.calendars?.find((c) => c.id === r.calendar_id);
    if (!report.calendars) problems.push('NOT_CHECKED');
    else if (!cal) problems.push('CALENDAR_NOT_FOUND');
    else {
      if (!cal.is_active) problems.push('CALENDAR_INACTIVE');
      if (cal.timezone && locationTz && cal.timezone !== locationTz) problems.push('CALENDAR_TIMEZONE_MISMATCH');
    }
    if (r.ghl_user_id) {
      if (report.users === null) {
        if (!problems.includes('NOT_CHECKED')) problems.push('NOT_CHECKED');
      } else if (!report.users.some((u) => u.id === r.ghl_user_id)) problems.push('USER_NOT_IN_LOCATION');
      if (cal && !cal.team_member_user_ids.includes(r.ghl_user_id)) problems.push('USER_NOT_TEAM_MEMBER');
    }
    return { account_id: r.account_id, salesperson_name: r.salesperson_name, calendar_id: r.calendar_id, ghl_user_id: r.ghl_user_id, problems };
  });

  const tzMismatch = Boolean(report.location?.timezone && report.dealership_timezone && report.location.timezone !== report.dealership_timezone);
  if (tzMismatch) missing.push({ code: 'TIMEZONE_MISMATCH', detail: `GHL ${report.location!.timezone}, dealership ${report.dealership_timezone}` });

  await cloud.db.tx(async (db) => {
    const scope = linkScope(link);
    await db.query(
      `UPDATE ghl_location_links SET last_verification = $2::jsonb,
              location_name = COALESCE($3, location_name), location_timezone = COALESCE($4, location_timezone),
              verified_at = CASE WHEN $5 THEN now() ELSE verified_at END, updated_at = now()
        WHERE link_id = $1 AND tenant_id = $6 AND dealership_id = $7`,
      [link.link_id, JSON.stringify(storedSummary(report)), report.location?.name ?? null, report.location?.timezone ?? null, connected, link.tenant_id, link.dealership_id],
    );
    if (tzMismatch) {
      await openAttention(db, scope, 'GHL_TIMEZONE_MISMATCH', 'The GHL location and the dealership use different timezones.', {
        ghl_timezone: report.location!.timezone,
        dealership_timezone: report.dealership_timezone,
      });
    } else if (report.location?.timezone) {
      await resolveAttention(db, scope, 'GHL_TIMEZONE_MISMATCH', 'timezones match', staff.userId);
    }
    if (connected && missing.length > 0) {
      await openAttention(db, scope, 'GHL_CONFIG_MISSING', `The GHL link lacks ${missing.length} configuration item(s).`, {
        missing: missing.map((m) => m.code),
      });
    } else if (connected) {
      await resolveAttention(db, scope, 'GHL_CONFIG_MISSING', 'verification found nothing missing', staff.userId);
    }
    // One item per failing route; a route that passed (or is no longer enabled) has its item resolved.
    if (connected) {
      for (const r of report.routes) {
        const real = r.problems.filter((x) => x !== 'NOT_CHECKED');
        if (real.length > 0) {
          await openRouteAttention(db, scope, r.account_id, 'GHL_ROUTE_INVALID', `The GHL calendar of salesperson ${scrubContactLike(r.salesperson_name)} (Facebook account ${r.account_id}) cannot be used: ${real.join(', ')}.`, { problems: real, calendar_id: r.calendar_id });
        } else if (r.problems.length === 0) {
          await resolveRouteAttention(db, scope, r.account_id, 'GHL_ROUTE_INVALID', 'verification passed', staff.userId);
        }
      }
      const checked = new Set(report.routes.map((r) => r.account_id));
      const open = await db.query<{ open_key: string }>("SELECT open_key FROM ghl_attention WHERE link_id = $1 AND dealership_id = $2 AND kind = 'GHL_ROUTE_INVALID' AND resolved_at IS NULL", [link.link_id, link.dealership_id]);
      for (const o of open) {
        const accountId = o.open_key.split(':').slice(2).join(':');
        if (!checked.has(accountId)) await resolveRouteAttention(db, scope, accountId, 'GHL_ROUTE_INVALID', 'route no longer enabled', staff.userId);
      }
    }
    await audit(db, {
      tenantId: link.tenant_id,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'GHL_LINK_VERIFIED',
      target: link.link_id,
      data: { target: report.target, connection: report.connection, missing: missing.map((m) => m.code), routes: report.routes.map((r) => ({ account_id: r.account_id, problems: r.problems })) },
    });
  });
  return report;
}

/** What last_verification keeps: the verdict and counts, no lists of GHL objects and nothing secret. */
function storedSummary(r: GhlConfigReport): Record<string, unknown> {
  return {
    target: r.target,
    checked_at: r.checked_at,
    connection: r.connection,
    location: r.location,
    dealership_timezone: r.dealership_timezone,
    counts: { pipelines: r.pipelines?.length ?? null, calendars: r.calendars?.length ?? null, custom_fields: r.custom_fields?.length ?? null, users: r.users?.length ?? null },
    routes: r.routes.map((x) => ({ account_id: x.account_id, problems: x.problems })),
    missing: r.missing,
  };
}

/** What the dashboard's salesperson form offers (#362): the location's calendars (E-19) and users (E-28), id and name only. */
export interface RouteChoices {
  calendars: { id: string; name: string; is_active: boolean }[] | null;
  users: { id: string; name: string }[] | null;
}

/**
 * The calendars and users GHL lists for the link's location, read with its own token when someone opens the form.
 * A read that fails (no token, a missing scope, GHL unreachable) gives null for that list, and the form falls back to
 * plain id fields. Reads only; never inside a transaction.
 */
export async function ghlRouteChoices(cloud: Cloud, link: LinkRow): Promise<RouteChoices> {
  if (!cloud.ghl || link.state !== 'ACTIVE') return { calendars: null, users: null };
  const loc = link.ghl_location_id;
  const read = async (endpoint: EndpointId): Promise<Record<string, unknown> | null> => {
    try {
      const out = await callForLink(cloud, link, endpoint, { query: { locationId: loc } }, { priority: 1 });
      return out.kind === 'OK' && out.body && typeof out.body === 'object' ? (out.body as Record<string, unknown>) : null;
    } catch (err) {
      if (err instanceof GhlRefusedError) return null;
      throw err;
    }
  };
  const cals = await read('E-19');
  const users = await read('E-28');
  return {
    calendars: cals ? arr(cals['calendars']).map((c) => ({ id: str(c['id']), name: str(c['name']) || str(c['id']), is_active: c['isActive'] !== false })).filter((c) => c.id) : null,
    users: users
      ? arr(users['users'])
          .map((u) => ({ id: str(u['id']), name: str(u['name']) || [str(u['firstName']), str(u['lastName'])].join(' ').trim() || str(u['id']) }))
          .filter((u) => u.id)
      : null,
  };
}
